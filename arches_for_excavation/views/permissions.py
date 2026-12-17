from uuid import UUID

from arches.app.models.models import Node
from arches.app.models.resource import Resource
from arches.app.utils import permission_backend
from rest_framework.exceptions import NotFound, PermissionDenied, ValidationError
from rest_framework.permissions import BasePermission

from arches_for_excavation.utils.resource_model_compat import graph_ids, node_id


def require_iiif_edit(user, resource_id):
    """Apply Arches instance, lifecycle and manifest nodegroup write permissions."""
    try:
        resource_id = UUID(str(resource_id))
    except (TypeError, ValueError, AttributeError):
        raise ValidationError({"resource_id": "A valid UUID is required."})

    try:
        resource = Resource.objects.get(resourceinstanceid=resource_id)
    except Resource.DoesNotExist:
        raise NotFound("Resource not found.")

    if not permission_backend.user_can_edit_resource(user, resource=resource):
        raise PermissionDenied("You cannot edit this resource.")

    manifest_node = node_id("iiif", "manifest", resource.graph_id)
    if not manifest_node:
        raise ValidationError({"resource_id": "An IIIF resource is required."})

    if not user.is_superuser:
        writable_groups = permission_backend.get_nodegroups_by_perm(
            user, ["models.write_nodegroup"]
        )
        if not Node.objects.filter(
            nodeid=manifest_node, nodegroup__in=writable_groups
        ).exists():
            raise PermissionDenied("You cannot edit this resource's manifest nodegroup.")

    return resource


def require_iiif_create(user):
    """RTI uploads without a Resource yet must be allowed to create IIIF data."""
    allowed_graphs = {
        str(graph_id)
        for graph_id in permission_backend.get_createable_resource_types(user)
    }
    if not allowed_graphs.intersection(graph_ids("iiif")):
        raise PermissionDenied("You cannot create IIIF resources.")


def has_plugin_access(user):
    """Allow signed-in superusers and members of the Plugin Access group."""
    return user.is_authenticated and (
        user.is_superuser or user.groups.filter(name='Plugin Access').exists()
    )


class HasPluginAccess(BasePermission):
    def has_permission(self, request, view):
        return has_plugin_access(request.user)
