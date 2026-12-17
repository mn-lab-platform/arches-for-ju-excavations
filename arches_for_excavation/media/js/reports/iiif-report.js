import ko from 'knockout';
import $ from 'jquery';
import arches from 'arches';
import ReportViewModel from 'viewmodels/report';

import iiifReportTemplate from 'templates/views/report-templates/iiif-report.htm';

// IMPORTANT: samo importowanie rejestruje komponent iiif-map-viewer
import 'views/components/iiif/iiif-map-viewer';
import 'views/components/iiif/iiif-photo-viewer'; // NEW
import 'views/components/iiif/iiif-RTI-viewer';

const DIGITAL_RES_URL_NODE_IDS = ['e0216dc7-89ba-4a27-9126-bf7e06d859a8', 'df47642e-dfc0-442f-a5cf-8c1247e9c5bb'];
const DIGITAL_RES_LABEL_NODE_IDS = ['78422c09-4994-4eff-b764-60f21f3290cd', 'b9a36003-ef1c-4150-83dc-4d979e874065'];

export default ko.components.register('iiif-report', {
  viewModel: function(params) {
    const self = this;

    params.configKeys = params.configKeys || [];
    ReportViewModel.apply(self, [params]);
    self.hideEmptyNodes(true);
    
    function baseRoot() {
      const root = (arches && arches.urls && arches.urls.root) ? arches.urls.root : '/';
      return root.replace(/\/+$/, '') + '/';
    }

    function safeUnwrap(x) {
      try { return ko.unwrap(x); } catch (e) { return x; }
    }

    self.showRelatedResources = ko.pureComputed(() => {
      const tab = params.activeTab ? safeUnwrap(params.activeTab) : null;
      const tabParams = tab && tab.component_params ? safeUnwrap(tab.component_params) : null;
      const option = tabParams && tabParams.showRelatedResources !== undefined
        ? tabParams.showRelatedResources
        : params.showRelatedResources;
      return safeUnwrap(option) !== false;
    });

    function getOverrideResourceIdFromActiveTab() {
      const tab = params.activeTab ? safeUnwrap(params.activeTab) : null;
      if (!tab) return null;
      const cp = tab.component_params ? safeUnwrap(tab.component_params) : null;

      const rid =
        (cp && cp.overrideResourceId) ? safeUnwrap(cp.overrideResourceId) :
        (tab.overrideResourceId ? safeUnwrap(tab.overrideResourceId) : null);

      return rid || null;
    }

    function tilesArray(resp) {
      if (!resp) return [];
      if (Array.isArray(resp)) return resp;
      if (Array.isArray(resp.tiles)) return resp.tiles;
      return [];
    }

    function getNodeRawFromTiles(nodeIds, tilesResp) {
      const candidates = Array.isArray(nodeIds) ? nodeIds : [nodeIds];
      const tiles = tilesArray(tilesResp);
      for (let i = 0; i < tiles.length; i++) {
        const tile = tiles[i];
        if (!tile || !tile.data) continue;
        for (let j = 0; j < candidates.length; j++) {
          const nodeId = candidates[j];
          if (tile.data[nodeId] !== undefined) return tile.data[nodeId];
        }
      }
      return null;
    }

    function normalizeLangString(raw) {
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const langs = Object.keys(raw);
        if (!langs.length) return null;
        const langObj = raw[langs[0]];
        const v = langObj && langObj.value ? safeUnwrap(langObj.value) : null;
        return v || null;
      }
      if (typeof raw === 'string') return raw;
      return null;
    }

    function looksLikeManifestUrl(url) {
      if (!url) return false;
      const s = String(url);
      return (
        s.indexOf('/manifest/') > -1 ||
        s.indexOf('/api/iiif/geotiff-manifest/') > -1 ||
        s.indexOf('/api/iiif/rti-manifest/') > -1
      );
    }

    function normalizeManifestUrl(url) {
      if (!url || typeof url !== 'string') return null;
      const s = url.trim();
      if (!s) return null;

      if (/^https?:\/\//i.test(s)) return s;

      return s.charAt(0) === '/' ? s : baseRoot() + s;
    }

    function geotiffManifestUrlForResource(resourceId) {
      return baseRoot() + 'api/iiif/geotiff-manifest/' + encodeURIComponent(resourceId);
    }

    function defaultManifestUrlForResource(resourceId) {
      return baseRoot() + 'manifest/' + encodeURIComponent(resourceId);
    }

    self.status = ko.observable('Loading…');
    self.error = ko.observable('');
    self.manifestUrl = ko.observable(null);
    self.manifest = ko.observable(null);
    self.existingAnnotations = ko.observableArray([]);
    self.isPhotoManifest = ko.observable(false); // NEW
    self.isRtiManifest = ko.observable(false);
    self.rtiMetadataUrl = ko.observable('');
    self.rtiPlanes = ko.observableArray([]);
    self.rtiRotation = ko.observable(0);
    self.resourceTitle = ko.observable('');
    self.copyStatus = ko.observable('');
    let loadVersion = 0;
    let disposed = false;
    let copyTimer;

    self.documentationTitle = ko.pureComputed(() =>
      self.resourceTitle() || _langFirst(self.manifest()?.label) || 'IIIF documentation'
    );
    self.documentationType = ko.pureComputed(() =>
      self.isRtiManifest() ? 'RTI' : self.isPhotoManifest() ? 'Photographs' : 'Raster imagery'
    );
    self.imageCount = ko.pureComputed(() => {
      const m = self.manifest();
      return Array.isArray(m?.items) ? m.items.length : (m?.sequences?.[0]?.canvases?.length || 0);
    });
    self.copyManifestLink = async function() {
      if (!self.manifestUrl()) return;
      try {
        const url = new URL(self.manifestUrl(), window.location.origin).href;
        await navigator.clipboard.writeText(url);
        if (disposed) return;
        self.copyStatus('Link copied');
      } catch (_) {
        if (disposed) return;
        self.copyStatus('Could not copy. Open the manifest to copy its address.');
      }
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => self.copyStatus(''), 4000);
    };

    function _langFirst(v) {
      if (!v) return null;
      if (typeof v === 'string') return v;
      const value = v[arches.activeLanguage] || v.none || v.en || Object.values(v)[0];
      return Array.isArray(value) ? value[0] : null;
    }

    function detectPhotoManifest(manifest) {
      const label = (_langFirst(manifest && manifest.label) || '').toLowerCase();
      if (label.indexOf('photo manifest') !== -1) return true;

      // fallback: metadata mode=photo (if added later)
      const md = Array.isArray(manifest && manifest.metadata) ? manifest.metadata : [];
      for (let i = 0; i < md.length; i++) {
        const k = (_langFirst(md[i] && md[i].label) || '').toLowerCase();
        const v = (_langFirst(md[i] && md[i].value) || '').toLowerCase();
        if (k === 'mode' && v === 'photo') return true;
      }
      return false;
    }

    function detectRtiManifest(manifest) {
      const rti = manifest && manifest.rti;
      if (rti && rti.metadata_url && Array.isArray(rti.planes) && rti.planes.length) return true;

      const md = Array.isArray(manifest && manifest.metadata) ? manifest.metadata : [];
      for (let i = 0; i < md.length; i++) {
        const k = (_langFirst(md[i] && md[i].label) || '').toLowerCase();
        if (k === 'rti metadata url') return true;
      }

      return false;
    }

    function applyRtiState(manifest) {
      const rti = manifest && manifest.rti ? manifest.rti : null;
      const settings = rti && rti.settings ? rti.settings : null;

      self.isRtiManifest(detectRtiManifest(manifest));
      self.rtiMetadataUrl((rti && rti.metadata_url) || '');
      self.rtiPlanes(Array.isArray(rti && rti.planes) ? rti.planes : []);
      self.rtiRotation(Number(settings && settings.rotation || 0));

    }

    function collectV3AnnotationsFromManifest(manifest) {
      var out = [];
      try {
        var canvases = (manifest && Array.isArray(manifest.items)) ? manifest.items : [];
        canvases.forEach(function(canvas) {
          if (!canvas || typeof canvas !== 'object') return;
          var canvasId = canvas.id || null;
          var pages = Array.isArray(canvas.annotations) ? canvas.annotations : [];
          pages.forEach(function(page) {
            if (page && Array.isArray(page.items)) {
              page.items.forEach(function(anno) {
                var a = Object.assign({}, anno);
                if (!a.canvasId) a.canvasId = canvasId;
                out.push(a);
              });
            }
          });
        });
      } catch (e) {}
      return out;
    }

    function applyManifest(manifest, url) {
      // Set the type before publishing the manifest to component bindings.
      self.isPhotoManifest(detectPhotoManifest(manifest));
      applyRtiState(manifest);
      self.existingAnnotations(collectV3AnnotationsFromManifest(manifest));
      self.manifestUrl(url);
      self.manifest(manifest);
    }

    function manifestUrlFromTiles(resourceId, version) {
      const tilesUrl = baseRoot() + 'resource/' + encodeURIComponent(resourceId) + '/tiles';
      return Promise.resolve($.ajax({ url: tilesUrl, method: 'GET', xhrFields: { withCredentials: true } }))
        .then(resp => {
          if (disposed || version !== loadVersion) return null;
          const title = getNodeRawFromTiles(DIGITAL_RES_LABEL_NODE_IDS, resp);
          self.resourceTitle(normalizeLangString(title) || '');
          const raw = getNodeRawFromTiles(DIGITAL_RES_URL_NODE_IDS, resp);
          const url = normalizeLangString(raw) || raw;
          return typeof url === 'string' && looksLikeManifestUrl(url) ? url : null;
        });
    }

    async function bootstrap() {
      const version = ++loadVersion;
      const rid = getOverrideResourceIdFromActiveTab()
        || safeUnwrap(params.overrideResourceId)
        || (self.report && self.report.get ? self.report.get('resourceid') : null);
      self.manifest(null);
      self.manifestUrl(null);
      self.copyStatus('');
      self.resourceTitle('');
      self.error('');
      self.status('Loading documentation…');
      if (!rid) {
        self.status('');
        self.error('No documentation resource was selected.');
        return;
      }

      try {
        let tileUrl;
        try {
          tileUrl = await manifestUrlFromTiles(rid, version);
        } catch (error) {
          if (error?.status === 401 || error?.status === 403) throw error;
        }
        if (disposed || version !== loadVersion) return;
        const candidates = [...new Set([
          normalizeManifestUrl(tileUrl),
          geotiffManifestUrlForResource(rid),
          defaultManifestUrlForResource(rid)
        ].filter(Boolean))];
        self.manifestUrl(candidates[0] || null);
        let lastError;
        for (const url of candidates) {
          if (disposed || version !== loadVersion) return;
          try {
            const manifest = await Promise.resolve($.getJSON(url));
            if (disposed || version !== loadVersion) return;
            if (!manifest || manifest.type === 'Error' ||
                (!Array.isArray(manifest.items) && !Array.isArray(manifest.sequences))) {
              throw new Error('The response is not an IIIF manifest.');
            }
            applyManifest(manifest, url);
            self.status('');
            return;
          } catch (error) {
            lastError = error;
            if (error?.status === 401 || error?.status === 403) throw error;
          }
        }
        throw lastError || new Error('Manifest not found.');
      } catch (error) {
        if (disposed || version !== loadVersion) return;
        self.status('');
        self.error(error?.status === 401 || error?.status === 403
          ? 'You do not have permission to open this documentation.'
          : 'The documentation could not be loaded. Try again or check the manifest link.');
      }
    }

    self.retryLoad = bootstrap;
    self.dispose = function() {
      disposed = true;
      loadVersion++;
      clearTimeout(copyTimer);
      [self.documentationTitle, self.documentationType, self.imageCount,
        self.showRelatedResources].forEach(value => value.dispose());
    };
    bootstrap();
  },

  template: iiifReportTemplate
});
