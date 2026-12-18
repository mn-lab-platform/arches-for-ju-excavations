define([
  'knockout',
  'arches',
  'templates/views/components/workflows/iiif-addition/iiif-image-addition-step.htm',
  'bindings/dropzone',
  'utils/iiif-addition-utils',
  'services/iiif-addition-api',
  'utils/iiif-file-entries-store',
  'services/iiif-queue-runner',
  'services/tile-service',
  '../../../../services/service-utils',
  'utils/iiif-metadata-form'
], function(ko, arches, template, _dropzone, utils, iiifApi, FileEntriesStore, QueueRunner, tileServiceModule, serviceUtils, MetadataForm) {
  'use strict';

  var NODE_IIIF_LABEL = 'b9a36003-ef1c-4150-83dc-4d979e874065';
  var NODE_IIIF_URL = 'df47642e-dfc0-442f-a5cf-8c1247e9c5bb';
  var NODE_RELATED_RESOURCE = '8bedf116-657a-4eb5-af06-b4de29839966';
  var NODE_USED_FILES = '9469c29f-85c2-4fce-bdb8-cd5d101d49d9';
  var tileService = tileServiceModule.default || tileServiceModule;

  var REL_ONTOLOGY_PROPERTY_ID = "";
  var REL_INVERSE_PROPERTY_ID = "";

  function viewModel(params) {
    var self = this;

    var baseUrl = (arches && arches.urls && arches.urls.root) ? arches.urls.root : '/';
    var csrftoken = serviceUtils.getCookie('csrftoken');

    self.stepTitle = ko.observable(params.stepTitle || 'Add IIIF Image');
    self.stepDescription = ko.observable(params.stepDescription || 'Upload GeoTIFF files to create an IIIF resource');

    self.resourceName = ko.observable('');

    // Default to false to avoid generating hillshade for every upload
    self.forceDem = ko.observable(false);
    self.makeHillshade = ko.observable(false);

    self.loading = ko.observable(false);
    self.errorMessage = ko.observable('');

    self.progressStatus = ko.observable('');
    self.progressPhase = ko.observable('idle'); // idle | ready | uploading | processing | complete | error
    self.canStartUpload = ko.observable(false);

    self.digitalResourceId = ko.observable(null);
    self.digitalResourceIds = ko.observableArray([]);
    self.createdResources = ko.observableArray([]);
    self.uploadTargets = null;
    self.resumeInterruptedUpload = ko.observable(false);

    self.tiles = {
      labelTileId: ko.observable(null),
      urlTileId: ko.observable(null),
      relTileId: ko.observable(null),
      fileListTileId: ko.observable(null)
    };

    // host resource
    self.targetResourceId = ko.observable(null);
    var hostParam = params.hostResourceId;
    if (typeof hostParam === 'function') {
      self.targetResourceId(ko.unwrap(hostParam) || null);
      ko.computed(function() { self.targetResourceId(ko.unwrap(hostParam) || null); });
    } else if (hostParam) {
      self.targetResourceId(hostParam);
    } else if (params.form && params.form.resourceid) {
      self.targetResourceId(params.form.resourceid);
    }

    // queue
    self.maxParallel = ko.observable(1); // was 3
    self.queue = ko.observableArray([]); // [{ file, name, statusObs, isDemObs, makeHillshadeObs, ... }]
    self.isFinalizing = ko.observable(false);

    self.humanSize = utils.humanSize;
    self.uploadBusy = ko.pureComputed(function() {
      return self.loading() || self.isFinalizing() || ['uploading', 'processing', 'complete'].includes(self.progressPhase());
    });
    self.metadataForm = new MetadataForm(baseUrl, self.uploadBusy);

    self.uploadMode = ko.observable('geotiff'); // geotiff | photo
    self.isPhotoMode = ko.pureComputed(function() { return self.uploadMode() === 'photo'; });

    function _isAllowedForCurrentMode(file) {
      var name = (file && file.name ? file.name : '').toLowerCase();
      if (self.isPhotoMode()) return /\.(jpe?g|png|tiff?)$/.test(name);
      return /\.(tif|tiff)$/.test(name);
    }

    function _toResourceIdList(value) {
      var unwrapped = ko.unwrap(value);
      if (!unwrapped) return [];
      return (Array.isArray(unwrapped) ? unwrapped : [unwrapped]).filter(function(resourceId) {
        return !!resourceId;
      });
    }

    function _buildRelationTargets(resourceIds) {
      return _toResourceIdList(resourceIds).map(function(resourceId) {
        return {
          resourceId: resourceId,
          ontologyProperty: REL_ONTOLOGY_PROPERTY_ID,
          inverseOntologyProperty: REL_INVERSE_PROPERTY_ID,
          resourceXresourceId: utils.uuidv4()
        };
      });
    }

    self.canRemoveFile = function(row) {
      if (!row || !row.statusObs) return false;
      return ['selected', 'queued', 'failed'].includes(row.statusObs());
    };

    self.removeFileRow = function(row) {
      if (!row || !self.canRemoveFile(row)) return;

      self.queue.remove(row);
      try {
        if (self.dropzone && row.file) self.dropzone.removeFile(row.file);
      } catch (e) {
        console.warn('[IIIF-STEP] dropzone.removeFile failed:', e);
      }
      _refreshReadyState();
      if (self.queue().length && self.queue().every(function(item) { return item.statusObs() === 'ready'; })) {
        self.errorMessage('');
        self.finalizeManifest();
      }
    };
    self.canToggleDem = function(row) {
      if (self.isPhotoMode()) return false;
      if (!row || !row.statusObs || !row.isDemObs) return false;
      return ['selected', 'failed'].includes(row.statusObs());
    };

    self.toggleDem = function(row) {
      if (!self.canToggleDem(row)) return;
      var nowDem = !row.isDemObs();
      row.isDemObs(nowDem);
      if (row.makeHillshadeObs) row.makeHillshadeObs(nowDem);
    };
    // USED_FILES store
    self.fileStore = new FileEntriesStore({ arches: arches });

    self.saveUsedFilesTile = function() {
      var tileid = self.tiles.fileListTileId();
      self.fileStore.tileId(tileid);

      return self.fileStore.saveToTile(NODE_USED_FILES, self.digitalResourceId())
        .then(function(t) {
          if (t && t.tileid) self.tiles.fileListTileId(t.tileid);
          return t;
        });
    };

    function _refreshReadyState() {
      var count = self.queue().filter(function(it) {
        return it && it.statusObs && it.statusObs() === 'selected';
      }).length;

      if (count > 0) {
        self.canStartUpload(true);
        self.progressStatus('Ready to upload ' + count + ' file(s)');
        self.progressPhase('ready');
      } else {
        self.canStartUpload(false);
        self.progressStatus('');
        if (!self.queue().some(function(it) {
          var st = it && it.statusObs ? it.statusObs() : '';
          return (st === 'queued' || st === 'uploading' || st === 'processing');
        })) {
          self.progressPhase('idle');
        }
      }
    }

    // dropzone
    self.dropzone = null;
    self.dropzoneOptionsCreate = {
      url: baseUrl,
      dictDefaultMessage: '',
      maxFilesize: 4096,
      autoProcessQueue: false,
      uploadMultiple: true,
      autoQueue: false,
      clickable: '.fileinput-create-button',
      previewsContainer: '#hidden-dz-create-previews',
      init: function() {
        var dz = this;
        self.dropzone = dz;

        function addToQueue(file) {
          if (!file) return;
          if (!_isAllowedForCurrentMode(file)) {
            self.errorMessage(self.isPhotoMode()
              ? 'Photo mode: only JPG, PNG and TIFF files are allowed.'
              : 'GeoTIFF mode: only TIF/TIFF are allowed.');
            try { if (self.dropzone) self.dropzone.removeFile(file); } catch (_) {}
            return;
          }
          var exists = self.queue().some(function(it) { return it.file === file; });
          if (exists) return;

          self.queue.push({
            localId: utils.uuidv4(),
            file: file,
            name: file.name || 'unnamed',
            statusObs: ko.observable('selected'),

            isDemObs: ko.observable(self.isPhotoMode() ? false : !!self.forceDem()),
            makeHillshadeObs: ko.observable(self.isPhotoMode() ? false : !!self.forceDem()),

            // backend ids
            task_id: null,
            job_id: null,
            file_id: null,

            // iiif urls
            iiif_service_url: null,
            derivedItems: [] // [{ kind, label, iiif_service_url }]
          });
        }

        dz.on('addedfiles', function(files) {
          utils.normalizeFiles(files).forEach(addToQueue);
          _refreshReadyState();
        });

        dz.on('addedfile', function(file) {
          addToQueue(file);
          _refreshReadyState();
        });

        dz.on('removedfile', function(file) {
          self.queue.remove(function(it) {
            return it.file === file && it.statusObs && ['selected', 'queued', 'failed'].includes(it.statusObs());
          });
          _refreshReadyState();
        });

        dz.on('error', function(file, error) {
          console.error('[IIIF-STEP] Dropzone error:', error);
          file.error = error;
        });
      }
    };

    function restoreInterruptedResource(item) {
      if (self.isPhotoMode()) return Promise.reject(new Error('Only GeoTIFF uploads can be resumed.'));
      if (!item || !item.file) return Promise.reject(new Error('Select the GeoTIFF to resume.'));

      var baseName = utils.stripExt(item.file.name);
      var forceDem = !!(item.isDemObs && item.isDemObs());
      var targetIds = _toResourceIdList(self.targetResourceId());
      if (!targetIds.length) return Promise.reject(new Error('Select target resources before resuming.'));

      self.uploadTargets = targetIds.slice();
      return iiifApi.findResumableGeotiffUploads(item.file, {
        resourceName: self.resourceName() || baseName,
        baseName: baseName,
        role: forceDem ? 'dem' : 'ortho',
        forceDem: forceDem,
        makeHillshade: forceDem && (!item.makeHillshadeObs || item.makeHillshadeObs())
      }).then(function(candidates) {
        function checkNext(index) {
          if (index >= candidates.length) {
            throw new Error('No matching interrupted upload was found in this browser. Check the file, resource name, target and DEM options, or start a new upload.');
          }

          var candidate = candidates[index];
          return tileService.getAllForResource(candidate.resourceId).then(function(response) {
            var tiles = Array.isArray(response) ? response : response && response.tiles;
            if (!Array.isArray(tiles)) return checkNext(index + 1);

            function tileFor(nodeId) {
              return tiles.find(function(tile) {
                return tile && tile.data && Object.prototype.hasOwnProperty.call(tile.data, nodeId);
              });
            }

            var labelTile = tileFor(NODE_IIIF_LABEL);
            var urlTile = tileFor(NODE_IIIF_URL);
            var relationTile = tileFor(NODE_RELATED_RESOURCE);
            var filesTile = tileFor(NODE_USED_FILES);
            var relations = relationTile && relationTile.data[NODE_RELATED_RESOURCE];
            var usedFiles = filesTile && filesTile.data[NODE_USED_FILES];
            var sameTarget = Array.isArray(relations) && relations.length === targetIds.length &&
              targetIds.every(function(id) { return relations.some(function(row) { return row.resourceId === id; }); });

            if (!labelTile || !urlTile || !relationTile || !filesTile ||
                !labelTile.tileid || !urlTile.tileid || !relationTile.tileid || !filesTile.tileid ||
                !sameTarget || labelTile.data[NODE_IIIF_LABEL] !== (self.resourceName() || '') ||
                !!urlTile.data[NODE_IIIF_URL] ||
                (usedFiles != null && (!Array.isArray(usedFiles) || usedFiles.length))) {
              return checkNext(index + 1);
            }

            self.fileStore.clear();
            self.tiles.labelTileId(labelTile.tileid);
            self.tiles.urlTileId(urlTile.tileid);
            self.tiles.relTileId(relationTile.tileid);
            self.tiles.fileListTileId(filesTile.tileid);
            self.digitalResourceId(candidate.resourceId);
            return candidate.resourceId;
          }, function(error) {
            if (error && /HTTP 404\b/.test(error.message || '')) return checkNext(index + 1);
            throw error;
          });
        }

        return checkNext(0);
      });
    }

    // STEP 1: restore the interrupted resource or create one with its tiles.
    self.ensureDigitalResource = function(toQueue) {
      if (self.digitalResourceId()) return Promise.resolve(self.digitalResourceId());

      if (self.resumeInterruptedUpload()) {
        if (!toQueue || toQueue.length !== 1) {
          return Promise.reject(new Error('Select exactly one GeoTIFF to resume.'));
        }
        self.loading(true);
        self.progressPhase('uploading');
        self.progressStatus('Looking for interrupted upload...');
        return restoreInterruptedResource(toQueue[0]).finally(function() { self.loading(false); });
      }

      self.loading(true);
      self.errorMessage('');
      self.progressPhase('uploading');
      self.progressStatus('Initializing resource...');

      var rid = utils.uuidv4();
      self.digitalResourceId(rid);

      var labelData = self.resourceName() || '';
      var urlData = '';

      self.uploadTargets = _toResourceIdList(self.targetResourceId());
      var relTargets = _buildRelationTargets(self.uploadTargets);

      if (!relTargets.length) {
        self.digitalResourceId(null);
        return Promise.reject(new Error('Select at least one target resource.'));
      }

      self.fileStore.clear();

      return utils.createOrUpdateTile(NODE_IIIF_LABEL, rid, '', labelData)
        .then(function(t) { self.tiles.labelTileId(t.tileid); return utils.createOrUpdateTile(NODE_IIIF_URL, rid, '', urlData); })
        .then(function(t) { self.tiles.urlTileId(t.tileid); return utils.createOrUpdateTile(NODE_RELATED_RESOURCE, rid, '', relTargets); })
        .then(function(t) { self.tiles.relTileId(t.tileid); return utils.createOrUpdateTile(NODE_USED_FILES, rid, '', []); })
        .then(function(t) { self.tiles.fileListTileId(t.tileid); return rid; })
        .finally(function() { self.loading(false); });
    };

    // Queue runner
    self.queueRunner = new QueueRunner({
      queue: self.queue,
      maxParallel: self.maxParallel,
      processItem: function(item) { return self.processOne(item); },
      onDrain: function() { return self.finalizeManifest(); }
    });

    // STEP 2: start upload
    self.startUpload = function() {
      var toQueue = self.queue().filter(function(it) { return it.statusObs() === 'selected'; });
      if (!toQueue.length) {
        self.errorMessage('No new files to upload');
        return;
      }

      if (!self.metadataForm.ready()) {
        self.errorMessage(self.metadataForm.error() || 'Wait for the metadata form to load.');
        return;
      }
      self.errorMessage('');
      self.queueRunner.resetDrain();

      self.ensureDigitalResource(toQueue)
        .then(function() {
          toQueue.forEach(function(it) { it.statusObs('queued'); });
          self.progressPhase('uploading');
          self.progressStatus('Uploading ' + toQueue.length + ' file(s)...');
          self.queueRunner.run();
        })
        .catch(function(err) {
          self.progressPhase('error');
          self.progressStatus('Init failed');
          self.errorMessage('Failed to init resource: ' + (err && err.message ? err.message : String(err)));
        });
    };

    // STEP 3: upload + poll celery + update USED_FILES
    self.processOne = function(item) {
      item.statusObs('uploading');
      self.progressPhase('uploading');
      self.progressStatus('Uploading ' + item.name + '...');

      var fd = new FormData();
      fd.append('file', item.file, item.file.name);

      var baseName = utils.stripExt(item.file.name);
      fd.append('base_name', baseName);
      fd.append('resource_id', self.digitalResourceId());
      fd.append('resource_name', self.resourceName() || baseName);

      // PHOTO MODE: no celery, direct IIIF service from backend
      if (self.isPhotoMode()) {
        return fetch(baseUrl + 'api/iiif/photo-upload', {
          method: 'POST',
          headers: { 'X-CSRFToken': csrftoken },
          body: fd
        })
        .then(function(resp) {
          if (!resp.ok) return resp.json().then(function(e){ throw new Error(e.error || 'Photo upload failed'); });
          return resp.json();
        })
        .then(function(r) {
          item.job_id = r.job_id || null;
          item.file_id = r.job_id || item.file_id || utils.uuidv4();
          item.iiif_service_url = r && r.titiler ? r.titiler.iiif_service_url : null;
          item.fileMetadata = r.metadata || null;
          item.derivedItems = [];
          item.statusObs('ready');

          self.fileStore.upsert([{
            file_id: item.file_id,
            name: item.name,
            type: r.format || item.file.type || 'image/jpeg',
            size: item.file && item.file.size,
            status: 'uploaded',
            url: utils.toAbsoluteUrl(r.download_url_original || ''),
            description: item.iiif_service_url ? ('IIIF: ' + item.iiif_service_url) : ''
          }]);

          return self.saveUsedFilesTile();
        })
        .catch(function(err) {
          item.statusObs('failed');
          self.errorMessage((self.errorMessage() ? (self.errorMessage() + '\n') : '') + (err && err.message ? err.message : String(err)));
        });
      }

      // GEOTIFF MODE: transfer through TUS, then continue with the IIIF job response.
      var forceDem = !!(item.isDemObs && item.isDemObs());
      var makeHillshade = forceDem && (!item.makeHillshadeObs || item.makeHillshadeObs());

      return iiifApi.uploadGeotiffToTus(item.file, {
        resourceId: self.digitalResourceId(),
        resourceName: self.resourceName() || baseName,
        baseName: baseName,
        role: forceDem ? 'dem' : 'ortho',
        forceDem: forceDem,
        makeHillshade: makeHillshade,
        onProgress: function(sent, total) {
          if (total > 0 && item.statusObs() === 'uploading') {
            self.progressStatus('Uploading ' + item.name + '... ' + Math.floor(sent / total * 100) + '%');
          }
        }
      })
        .then(function(upload) {
          item.statusObs('processing');
          self.progressPhase('processing');
          self.progressStatus('Upload complete. Waiting for server to start processing ' + item.name + '...');
          return iiifApi.waitForTusGeotiffResult(baseUrl, upload.tusId);
        })
        .then(function(r) {
          // ids
          item.task_id = r.task_id || r.job_id;
          item.job_id = r.job_id || null;
          item.file_id = r.job_id || item.file_id || utils.uuidv4();

          // Initial file entries (original plus any endpoints available immediately)
          var entries = [{
            file_id: item.file_id,
            name: item.name,
            type: 'image/tiff',
            size: item.file && item.file.size,
            status: 'uploaded',
            url: utils.toAbsoluteUrl(r.download_url_original),
            description: ''
          }];

          if (r.download_url_cog) {
            entries.push({
              file_id: item.file_id + '_cog',
              name: baseName + '_COG.tif',
              type: 'image/tiff',
              status: 'uploaded',
              url: utils.toAbsoluteUrl(r.download_url_cog)
            });
          }
          if (r.download_url_hillshade) {
            entries.push({
              file_id: item.file_id + '_hillshade',
              name: baseName + '_hillshade.tif',
              type: 'image/tiff',
              status: 'uploaded',
              url: utils.toAbsoluteUrl(r.download_url_hillshade)
            });
          }
          if (r.download_url_colorrelief) {
            entries.push({
              file_id: item.file_id + '_colorrelief',
              name: baseName + '_colorrelief.tif',
              type: 'image/tiff',
              status: 'uploaded',
              url: utils.toAbsoluteUrl(r.download_url_colorrelief)
            });
          }

          self.fileStore.upsert(entries);
          item.statusObs('processing');
          self.progressStatus('Processing ' + item.name + '...');

          return self.saveUsedFilesTile()
            .then(function() { return iiifApi.pollTaskStatus(baseUrl, item.task_id, { pollInterval: 2000, maxAttempts: 600 }); });
        })
        .then(function(st) {
          var state = st.state || st.status || 'UNKNOWN';

          if (state === 'FAILURE') {
            var failMsg =
              (st && st.result && (st.result.exc_message || st.result.error)) ||
              st.error ||
              'Celery: FAILURE';

            item.statusObs('failed');
            self.errorMessage((self.errorMessage() ? (self.errorMessage() + '\n') : '') + item.name + ': ' + failMsg);

            self.fileStore.upsert([{
              file_id: item.file_id,
              status: 'failed',
              description: failMsg
            }]);
            return self.saveUsedFilesTile();
          }

          // SUCCESS
          var result = st.result || st;

          var svc = result && result.titiler && result.titiler.iiif_service_url;
          item.iiif_service_url = svc || null;

          // NEW: keep metadata from celery result (written also to separate json)
          item.fileMetadata = (result && result.metadata) ? result.metadata : null;

          // derived
          var derivedItems = [];

          var hsSvc = utils.getDerivedIiifServiceUrl(result, 'hillshade');
          if (hsSvc) {
            derivedItems.push({ kind: 'hillshade', label: item.name + ' (hillshade)', iiif_service_url: hsSvc });
            self.fileStore.upsert([{ file_id: item.file_id + '_hillshade', description: 'IIIF: ' + hsSvc }]);
          }

          var crSvc = utils.getDerivedIiifServiceUrl(result, 'color_relief');
          if (crSvc) {
            derivedItems.push({ kind: 'colorrelief', label: item.name + ' (color relief)', iiif_service_url: crSvc });
            self.fileStore.upsert([{ file_id: item.file_id + '_colorrelief', description: 'IIIF: ' + crSvc }]);
          }

          item.derivedItems = derivedItems;
          item.statusObs('ready');

          self.fileStore.upsert([{
            file_id: item.file_id,
            status: 'uploaded',
            description: svc ? ('IIIF: ' + svc) : ''
          }]);

          return self.saveUsedFilesTile();
        })
        .catch(function(err) {
          item.statusObs('failed');
          self.errorMessage((self.errorMessage() ? (self.errorMessage() + '\n') : '') + item.name + ': ' + (err && err.message ? err.message : String(err)));

          if (item.file_id) {
            self.fileStore.upsert([{
              file_id: item.file_id,
              status: 'failed',
              description: 'Upload/poll error'
            }]);
            return self.saveUsedFilesTile();
          }
        });
    };

    // FINALIZE: build manifest from successful services + update iiif_url tile
    self.finalizeManifest = function() {
      if (self.isFinalizing()) return;
      if (self.queue().some(function(item) { return item.statusObs() === 'failed'; })) {
        self.progressPhase('error');
        self.progressStatus('Some files failed. Retry or remove them to continue.');
        return Promise.resolve();
      }
      self.isFinalizing(true);

      var services = [];
      self.queue().forEach(function(it) {
        if (!it || !it.statusObs || it.statusObs() !== 'ready') return;

        if (it.iiif_service_url) {
          services.push({
            label: it.name,
            iiif_service_url: it.iiif_service_url,
            file_id: it.file_id,
            metadata: it.fileMetadata || {} // NEW
          });
        }

        (it.derivedItems || []).forEach(function(d) {
          if (!d || !d.iiif_service_url) return;
          services.push({
            label: d.label || (it.name + ' (derived)'),
            iiif_service_url: d.iiif_service_url,
            file_id: (it.file_id || '') + '_' + (d.kind || 'derived')
          });
        });
      });

      if (!services.length) {
        self.progressPhase('error');
        self.progressStatus('No successful files');
        self.errorMessage(self.errorMessage() || 'No GeoTIFF processed successfully, cannot build manifest.');
        self.isFinalizing(false);
        return;
      }

      self.progressPhase('processing');
      self.progressStatus('Building manifest...');

      return iiifApi.buildManifest(baseUrl, csrftoken, {
        resource_id: self.digitalResourceId(),
        label: self.isPhotoMode() ? 'Photo manifest' : 'GeoTIFF manifest',
        iiif_version: 3,
        items: services,
        resource_name: self.resourceName(),
        mode: self.uploadMode(),
        metadata: self.metadataForm.toJSON(),
        target_resource_ids: self.uploadTargets || _toResourceIdList(self.targetResourceId())
      })
      .then(function(r) {
        var manifestUrl = r.manifest_url;
        if (!manifestUrl) throw new Error('No manifest_url returned');

        self.digitalResourceIds(r.resource_ids || [self.digitalResourceId()]);
        self.createdResources(r.resources || []);
        self.progressPhase('complete');
        self.progressStatus('Done');
        var valueData = {
          digitalResourceId: self.digitalResourceId(),
          digitalResourceIds: self.digitalResourceIds(),
          createdResources: self.createdResources(),
          targetResourceId: self.targetResourceId(),
          targetResourceIds: self.uploadTargets,
          manifestUrl: manifestUrl,
          metadata: self.metadataForm.toJSON()
        };
        if (typeof params.value === 'function') params.value(valueData);
        if (params.form && params.form.value) params.form.value(valueData);
        return manifestUrl;
      })
      .catch(function(err) {
        self.progressPhase('error');
        self.progressStatus('Manifest failed');
        self.errorMessage('Failed to build/update manifest: ' + (err && err.message ? err.message : String(err)));
      })
      .finally(function() {
        self.isFinalizing(false);
      });
    };

    self.canRetryFinalize = ko.pureComputed(function() {
      return self.progressPhase() === 'error' && !self.queue().some(function(item) { return item.statusObs() === 'failed'; }) && self.queue().some(function(item) { return item.statusObs() === 'ready'; });
    });
    self.canRetryFiles = ko.pureComputed(function() {
      return self.progressPhase() === 'error' && self.queue().some(function(item) { return item.statusObs() === 'failed'; });
    });
    self.retryFailedFiles = function() {
      self.queue().forEach(function(item) { if (item.statusObs() === 'failed') item.statusObs('selected'); });
      _refreshReadyState();
      self.startUpload();
    };
    self.retryFinalize = function() { self.errorMessage(''); return self.finalizeManifest(); };

    // Step complete gate
    if (params.form && typeof params.form.complete === 'function') {
      var completion = ko.pureComputed(function() {
        return !!self.digitalResourceId() && self.progressPhase() === 'complete';
      });
      params.form.complete(completion() || !!ko.unwrap(params.form.savedData));
      var completionSubscription = completion.subscribe(function(value) {
        params.form.complete(!!value);
      });
      self.dispose = function() {
        completionSubscription.dispose();
        completion.dispose();
      };
    }

    return self;
  }

  return ko.components.register('iiif-image-addition-step', {
    viewModel: viewModel,
    template: template
  });
});
