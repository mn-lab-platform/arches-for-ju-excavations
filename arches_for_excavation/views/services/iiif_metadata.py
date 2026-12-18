"""Resolve the metadata branch attached in Designer and prepare native tile values."""
from django.utils.translation import get_language
from arches.app.models.models import Node
from arches.app.models.concept import Concept
from rest_framework.exceptions import ValidationError

FIELDS = ('type', 'author', 'date', 'license', 'description', 'comment', 'source', 'additional_metadata')


def metadata_nodes(graph_id):
    nodes = Node.objects.filter(graph_id=graph_id, alias__in=[f'iiif_metadata_{key}' for key in FIELDS])
    return {node.alias.removeprefix('iiif_metadata_'): node for node in nodes}


def metadata_config(graph_id):
    nodes = metadata_nodes(graph_id)
    type_node = nodes.get('type')
    options = []
    collection_id = (type_node.config or {}).get('rdmCollection') if type_node else None
    if collection_id:
        collection = Concept().get(id=collection_id, include_subconcepts=True, include=['label'], semantic=False)
        for concept in collection.subconcepts:
            label = concept.get_preflabel(lang=get_language() or 'en')
            options.append({'id': str(label.id), 'text': label.value})
    return {'available': all(key in nodes for key in FIELDS), 'types': options}


def metadata_tile_data(graph_id, payload):
    if not isinstance(payload, dict):
        raise ValidationError({'metadata': 'Expected an object.'})
    nodes = metadata_nodes(graph_id)
    if not all(key in nodes for key in FIELDS):
        raise ValidationError({'metadata': 'Attach and publish the iiif_metadata branch before uploading.'})
    lang = get_language() or 'en'
    data = {}
    for key in FIELDS:
        node = nodes[key]
        value = payload.get(key)
        if key == 'type':
            if value is None:
                value = []
            if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
                raise ValidationError({'metadata': 'Type must be a list of vocabulary values.'})
            allowed = {item['id'] for item in metadata_config(graph_id)['types']}
            if set(value) - allowed:
                raise ValidationError({'metadata': 'Choose types from the documentation vocabulary.'})
            value = list(dict.fromkeys(value))
        else:
            if value is not None and not isinstance(value, str):
                raise ValidationError({'metadata': f'{key} must be text.'})
            # Preserve free text and JSON exactly, including whitespace and line breaks.
            value = value if value else None
            if node.datatype == 'string' and value is not None:
                value = {lang: {'value': value, 'direction': 'ltr'}}
            elif node.datatype == 'url' and value is not None:
                value = {'url': value, 'url_label': ''}
        data[str(node.pk)] = value
    groups = {node.nodegroup_id for node in nodes.values()}
    if len(groups) != 1:
        raise ValidationError({'metadata': 'The metadata fields must belong to one card.'})
    return groups.pop(), data
