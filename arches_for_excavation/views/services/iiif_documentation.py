"""Save one documentation resource per context, reusing the uploaded file entries."""
import copy
import json
import uuid
from pathlib import Path

from django.db import transaction
from arches.app.models.models import Node, TileModel
from arches.app.models.resource import Resource
from arches.app.models.tile import Tile, TileValidationError
from arches.app.utils import permission_backend
from rest_framework.exceptions import PermissionDenied, ValidationError
from arches_for_excavation.utils.resource_model_compat import node_id
from .iiif_metadata import metadata_tile_data
from ..permissions import require_iiif_create, require_iiif_edit


def _check_write(user, groups):
    if user.is_superuser:
        return
    writable = {str(value) for value in permission_backend.get_nodegroups_by_perm(user, ['models.write_nodegroup'])}
    if {str(value) for value in groups} - writable:
        raise PermissionDenied('You cannot write the documentation metadata or file cards.')


def _relation(target_id):
    return [{'resourceId': str(target_id), 'ontologyProperty': '', 'inverseOntologyProperty': '', 'resourceXresourceId': str(uuid.uuid4())}]


def _manifest_for_resource(manifest, resource_id, url):
    old_url = manifest['id']
    def rebase(value):
        if isinstance(value, dict):
            return {key: rebase(item) for key, item in value.items()}
        if isinstance(value, list):
            return [rebase(item) for item in value]
        if isinstance(value, str) and (value == old_url or value.startswith(old_url + '/')):
            return url + value[len(old_url):]
        return value
    result = rebase(manifest)
    if str(resource_id) != old_url.rstrip('/').split('/')[-1]:
        for canvas in result.get('items', []):
            canvas.pop('annotations', None)
    return result


def _save_tiles(resource, values, request, new=False):
    tiles = []
    for group_id, data in values.items():
        tile = None if new else Tile.objects.filter(resourceinstance=resource, nodegroup_id=group_id).first()
        if tile is None:
            tile = Tile(nodegroup_id=group_id, resourceinstance=resource, data={})
        tile.data = copy.deepcopy(data)
        try:
            tile.validate(request=request)
        except TileValidationError as error:
            raise ValidationError({'documentation': str(error)})
        tiles.append(tile)
    if new:
        resource.tiles = tiles
        resource.save(request=request, index=False)
    else:
        for tile in tiles:
            tile.save(request=request, index=False)
    transaction.on_commit(lambda: resource.index())


@transaction.atomic
def save_documentation(request, source, manifest, resource_name, path_for, url_for):
    """Finalize an upload atomically. Deterministic sibling IDs make retries idempotent."""
    source = Resource.objects.select_for_update().get(pk=source.pk)
    metadata = request.data.get('metadata')
    requested_targets = request.data.get('target_resource_ids')
    nodes = {key: node_id('iiif', key, source.graph_id) for key in ('label', 'manifest', 'related_resource', 'used_files', 'crs', 'geospatial')}
    source_tiles = list(Tile.objects.filter(resourceinstance=source))
    for tile in source_tiles:
        tile.data = tile.get_tile_data(request.user.pk)
    originals = {str(group.nodegroup_id): copy.deepcopy(group.data) for group in source_tiles}
    by_node = {key: tile for tile in source_tiles for key in tile.data}
    relation_node = nodes['related_resource']
    relations = (by_node[relation_node].data.get(relation_node) or []) if relation_node in by_node else []
    linked_ids = [str(item.get('resourceId')) for item in relations if item.get('resourceId')]
    if requested_targets is None:
        requested_targets = linked_ids
    if not isinstance(requested_targets, list) or not requested_targets:
        raise ValidationError({'target_resource_ids': 'Select at least one resource.'})
    try:
        targets = list(dict.fromkeys(str(uuid.UUID(str(value))) for value in requested_targets))
    except (ValueError, TypeError, AttributeError):
        raise ValidationError({'target_resource_ids': 'Expected resource UUIDs.'})
    for target in set(targets) - set(linked_ids):
        sibling = uuid.uuid5(source.pk, 'iiif-context:' + target)
        if not TileModel.objects.filter(resourceinstance_id=sibling, data__contains={relation_node: [{'resourceId': target}]}).exists():
            raise ValidationError({'target_resource_ids': 'Targets must match the resources selected for this upload.'})
    target_resources = {str(r.pk): r for r in Resource.objects.filter(pk__in=targets)}
    if len(target_resources) != len(targets):
        raise ValidationError({'target_resource_ids': 'One of the selected resources no longer exists.'})
    if any(not permission_backend.user_can_read_resource(request.user, resource=target_resources[rid]) for rid in targets):
        raise PermissionDenied('You cannot read one of the selected resources.')
    if len(targets) > 1:
        require_iiif_create(request.user)
        allowed_graphs = {str(graph) for graph in permission_backend.get_createable_resource_types(request.user)}
        if str(source.graph_id) not in allowed_graphs:
            raise PermissionDenied('You cannot create resources of this IIIF model.')
    values = {group: data for group, data in originals.items() if any(key in data for key in nodes.values() if key)}
    if metadata is not None:
        group, data = metadata_tile_data(source.graph_id, metadata)
        values[str(group)] = data
    required_nodes = Node.objects.filter(nodeid__in=[value for value in nodes.values() if value])
    node_groups = {str(n.pk): str(n.nodegroup_id) for n in required_nodes}
    _check_write(request.user, set(values) | {node_groups[relation_node], node_groups[nodes['manifest']]})
    if not nodes['used_files'] or not by_node.get(nodes['used_files']):
        raise ValidationError('The upload has no file card.')

    saved = []
    written = []
    try:
        with transaction.atomic():
            for i, target_id in enumerate(targets):
                rid = source.pk if i == 0 else uuid.uuid5(source.pk, 'iiif-context:' + target_id)
                resource = source if i == 0 else Resource.objects.filter(pk=rid).first()
                new = resource is None
                if new:
                    resource = Resource(resourceinstanceid=rid, graph_id=source.graph_id)
                elif i:
                    require_iiif_edit(request.user, rid)
                url = url_for(rid)
                data = copy.deepcopy(values)
                data.setdefault(node_groups[relation_node], {})[relation_node] = _relation(target_id)
                data.setdefault(node_groups[nodes['manifest']], {})[nodes['manifest']] = url
                # The selected targets are retained on the source until all siblings have saved.
                _save_tiles(resource, data, request, new=new)
                document = _manifest_for_resource(manifest, rid, url)
                path = Path(path_for(resource_name, rid))
                previous = path.read_bytes() if path.exists() else None
                if previous:
                    existing = json.loads(previous)
                    annotations = {canvas.get('id'): canvas.get('annotations') for canvas in existing.get('items', [])}
                    for canvas in document.get('items', []):
                        if annotations.get(canvas['id']):
                            canvas['annotations'] = annotations[canvas['id']]
                written.append((path, previous))
                temp = path.with_suffix('.json.tmp')
                temp.write_text(json.dumps(document, ensure_ascii=False, indent=2), encoding='utf-8')
                temp.replace(path)
                saved.append({'resource_id': str(rid), 'target_resource_id': target_id, 'target_name': str(target_resources[target_id].displayname()), 'manifest_url': url})
    except Exception:
        # Filesystem writes cannot participate in the database transaction.
        for path, previous in reversed(written):
            if previous is None:
                path.unlink(missing_ok=True)
            else:
                path.write_bytes(previous)
        raise
    return {'manifest_url': saved[0]['manifest_url'], 'resource_ids': [item['resource_id'] for item in saved], 'resources': saved}
