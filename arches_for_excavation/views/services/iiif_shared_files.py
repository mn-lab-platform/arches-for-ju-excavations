"""Collect file jobs only after their last IIIF file-card reference disappears."""
import logging
import re
import shutil
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlparse

from django.conf import settings
from django.db.models import TextField
from django.db.models.functions import Cast
from arches.app.models.models import Node, TileModel
from arches_for_excavation.utils.resource_model_compat import node_ids

logger = logging.getLogger(__name__)
_JOB_ID = re.compile(r'^([0-9a-fA-F-]{36})(?:_|$)')


def file_job_ids(tiles):
    jobs = set()
    for tile in tiles:
        for edit in (getattr(tile, 'provisionaledits', None) or {}).values():
            jobs.update(file_job_ids([SimpleNamespace(data=edit.get('value') or {})]))
        for key in node_ids('iiif', 'used_files'):
            entries = (tile.data or {}).get(key) or []
            for entry in entries if isinstance(entries, list) else []:
                match = _JOB_ID.match(str(entry.get('file_id') or ''))
                if match:
                    jobs.add(match.group(1))
                match = re.search(r'/(?:geotiff-file|rti-info)/([0-9a-fA-F-]{36})/', urlparse(entry.get('url') or '').path)
                if match:
                    jobs.add(match.group(1))
    return jobs


def job_is_referenced(job_id):
    # Match the stable job UUID in file IDs and URLs, including older cards
    # without file_id. This also covers derived products and changed hostnames.
    if TileModel.objects.filter(
        data__has_any_keys=list(node_ids('iiif', 'used_files')),
    ).annotate(_file_refs=Cast('data', TextField())).filter(_file_refs__contains=job_id).exists():
        return True
    file_groups = Node.objects.filter(pk__in=node_ids('iiif', 'used_files')).values_list('nodegroup_id', flat=True)
    return TileModel.objects.filter(
        provisionaledits__isnull=False, nodegroup_id__in=file_groups,
    ).annotate(_file_refs=Cast('provisionaledits', TextField())).filter(_file_refs__contains=job_id).exists()


def _remove_empty(path, root):
    while path != root and root in path.parents:
        try:
            path.rmdir()
        except OSError:
            return
        path = path.parent


def cleanup_documentation_files(resource_id, jobs):
    root = Path(settings.RASTER_DATA_DIR).resolve()
    try:
        # Each resource owns only its manifest. Its image jobs can still be shared.
        for path in root.glob(f'*_{resource_id}/manifest/{resource_id}.json'):
            path.unlink(missing_ok=True)
            _remove_empty(path.parent, root)
        candidates = set(jobs)
        owned = list(root.glob(f'*_{resource_id}'))
        for directory in owned:
            candidates.update(path.name.removesuffix('_job.json') for path in directory.glob('**/*_job.json'))
        for job in candidates:
            if job_is_referenced(job):
                continue
            for index in root.glob(f'**/{job}_job.json'):
                folder = index.parent.resolve()
                if root not in folder.parents:
                    continue
                # Several uploads of the same filename can share a products folder.
                if any(job_is_referenced(p.name.removesuffix('_job.json')) for p in folder.glob('*_job.json')):
                    continue
                shutil.rmtree(folder)
                _remove_empty(folder.parent, root)
    except (OSError, ValueError):
        logger.exception('Could not clean IIIF files for %s', resource_id)
