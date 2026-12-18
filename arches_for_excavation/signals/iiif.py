from django.db import transaction
from django.db.models.signals import pre_delete
from django.dispatch import receiver
from arches.app.models.models import ResourceInstance, TileModel
from arches.app.models.resource import Resource
from arches_for_excavation.utils.resource_model_compat import graph_ids
from arches_for_excavation.views.services.iiif_shared_files import cleanup_documentation_files, file_job_ids


@receiver(pre_delete, sender=Resource)
@receiver(pre_delete, sender=ResourceInstance)
def delete_iiif_raster_files(sender, instance, **kwargs):
    if str(instance.graph_id) not in graph_ids('iiif'):
        return
    # Capture file references before Django cascades the resource's tiles.
    jobs = file_job_ids(TileModel.objects.filter(resourceinstance_id=instance.pk))
    resource_id = str(instance.pk)
    transaction.on_commit(lambda: cleanup_documentation_files(resource_id, jobs))
