import resourceService from '../../../../services/resource-service';
import tileService from '../../../../services/tile-service';
import iiifAnnotationService from '../../../../services/iiif-annotation-service';
import crsService from '../../../../services/crs-service';
import { parseImportPolygon } from '../lib/annotation-import-formats';
import { annotationOptionsFromManifest, geometryOptionsFromTiles } from '../lib/annotation-import-sources';

const IIIF_GRAPH_IDS = new Set([
  '401b3051-d1c4-465c-8dd0-1d5784adee98',
  'f1b9e37a-c3ba-4c26-a797-7f16302c031c'
]);

async function loadOptions(resource) {
  if (resource.isIiif || IIIF_GRAPH_IDS.has(resource.graphId)) {
    const manifest = await iiifAnnotationService.fetchManifest(resource.id);
    return annotationOptionsFromManifest(manifest);
  }
  const tiles = await tileService.getAllForResource(resource.id);
  return geometryOptionsFromTiles(tiles);
}

export function createAnnotationImportController({ ko, getContext, preview, clearPreview, accept }) {
  const state = {
    open: ko.observable(false), mode: ko.observable('text'), text: ko.observable(''),
    crsMode: ko.observable('image'), crs: ko.observable(''),
    query: ko.observable(''), resources: ko.observableArray([]), resource: ko.observable(null),
    options: ko.observableArray([]), option: ko.observable(null), busy: ko.observable(false), error: ko.observable(''),
    previewCount: ko.observable(0)
  };
  let generation = 0, searchGeneration = 0, disposed = false, prepared = null, timer;
  function invalidate() {
    generation++; prepared = null; state.previewCount(0); state.error(''); clearPreview();
  }
  const subscriptions = [state.text, state.crsMode, state.crs, state.mode, state.option].map(value => value.subscribe(invalidate));
  subscriptions.push(state.resource.subscribe(resource => {
    state.options([]);
    state.option(null);
    invalidate();
    state.busy(false);
    if (resource) state.loadResource(resource);
  }));
  state.show = () => {
    invalidate();
    state.open(true);
  };
  state.close = () => {
    state.open(false);
    state.resource(null);
    invalidate();
    searchGeneration++;
    state.busy(false);
  };
  state.loadResource = async resource => {
    state.busy(true);
    state.error('');
    try {
      const options = await loadOptions(resource);
      if (disposed || resource !== state.resource()) return;
      state.options(options);
      if (!options.length && state.mode() === 'resource') state.error('This resource has no saved spatial annotations or coordinate geometry to import.');
    } catch (error) {
      if (!disposed && resource === state.resource()) state.error(error.message);
    } finally {
      if (!disposed && resource === state.resource()) state.busy(false);
    }
  };
  state.search = async () => {
    const version = ++searchGeneration;
    state.resources([]); state.resource(null); state.error('');
    const term = state.query().trim();
    if (term.length < 2) { state.busy(false); return; }
    state.busy(true);
    try {
      const result = await resourceService.getAll(null, term);
      if (disposed || version !== searchGeneration) return;
      const hits = result?.results?.hits?.hits || [];
      state.resources(hits.map(({ _source: source }) => ({
        id: source.resourceinstanceid, name: source.displayname || 'Undefined', graphId: source.graph_id
      })));
      if (!state.resources().length) state.error('No matching resources found.');
    } catch (e) { if (!disposed && version === searchGeneration) state.error(e.message); }
    finally { if (!disposed && version === searchGeneration) state.busy(false); }
  };
  subscriptions.push(state.query.subscribe(() => {
    searchGeneration++; state.resource(null); clearTimeout(timer); timer = setTimeout(state.search, 350);
  }));
  state.preview = async () => {
    invalidate(); const version = generation; state.busy(true);
    try {
      const context = getContext();
      if (!context) throw new Error('Import requires a georeferenced image with a known coordinate system.');
      const option = state.mode() === 'resource' ? state.option() : null;
      if (state.mode() === 'resource' && !option) throw new Error('Choose a resource and its geometry.');
      const source = option?.geometry || option?.text || state.text();
      let coordinates = parseImportPolygon(source);
      const sourceCrs = option?.crs || (state.crsMode() === 'image' ? context.crs : state.crs().trim());
      if (!sourceCrs) throw new Error('Specify the source coordinate system.');
      if (String(sourceCrs) !== String(context.crs)) {
        const result = await crsService.transformCoordinates(sourceCrs, context.crs, coordinates);
        coordinates = parseImportPolygon(result.coordinates);
      }
      if (disposed || version !== generation) return;
      const provenance = { method: option ? 'resource' : 'text', sourceCrs, targetCrs: context.crs,
        ...(option ? { resourceId: state.resource().id, sourceId: option.id, ...(option.annotation_id ? { annotationId: option.annotation_id, canvasId: option.canvas_id } : {}) } : {}) };
      prepared = preview(coordinates, provenance);
      state.previewCount(coordinates.length);
    } catch (e) { if (!disposed && version === generation) state.error(e.message); }
    finally { if (!disposed) state.busy(false); }
  };
  state.confirm = () => {
    if (!prepared || state.busy()) return;
    try { accept(prepared); state.close(); } catch (e) { state.error(e.message); }
  };
  state.dispose = () => {
    disposed = true; generation++; searchGeneration++; clearTimeout(timer);
    subscriptions.forEach(sub => sub.dispose()); clearPreview();
  };
  return state;
}
