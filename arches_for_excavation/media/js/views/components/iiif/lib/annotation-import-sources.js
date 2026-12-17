// Extract import choices from data returned by the existing manifest and tiles APIs.
const COORDINATE_PAIR = /^\s*[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?[\s,;]+[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?\s*$/;

function collectGeometry(value, name, id, options, defaultCrs = '') {
  if (typeof value === 'string') {
    try {
      collectGeometry(JSON.parse(value), name, id, options, defaultCrs);
      return;
    } catch (_) { /* Coordinate text is not necessarily JSON. */ }
    const lines = value.trim().split(/\r?\n/).filter(line => line.trim());
    const isCoordinates = lines.length >= 3 && lines.every(line => COORDINATE_PAIR.test(line));
    const isWkt = /^POLYGON\s*\(\([^()]+\)\)\s*$/i.test(value.trim());
    if (isCoordinates || isWkt) options.push({ id, name, text: value, crs: '', kind: 'text' });
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (value.type === 'FeatureCollection') {
    (value.features || []).forEach((feature, index) => {
      collectGeometry(feature, `${name} · ${index + 1}`, `${id}:${index}`, options, defaultCrs || 'EPSG:4326');
    });
  } else if (value.type === 'Feature') {
    const crs = value.properties?.crs || defaultCrs;
    if (/^(LOCAL|PIXEL|PIXELS)$/i.test(crs)) return;
    collectGeometry(value.geometry, name, id, options, crs);
  } else if (value.type === 'Polygon' || value.type === 'MultiPolygon') {
    if (!defaultCrs) return;
    const polygons = value.type === 'MultiPolygon' ? value.coordinates : [value.coordinates];
    (polygons || []).forEach((coordinates, index) => {
      if (!Array.isArray(coordinates) || coordinates.length !== 1) return;
      options.push({
        id: `${id}:${index}`, name: polygons.length > 1 ? `${name} · ${index + 1}` : name,
        geometry: { type: 'Polygon', coordinates }, crs: defaultCrs, kind: 'geometry'
      });
    });
  } else if (!value.type && !Array.isArray(value)) {
    Object.entries(value).forEach(([language, content]) => {
      if (typeof content?.value === 'string') {
        collectGeometry(content.value, `${name} (${language})`, `${id}:${language}`, options);
      }
    });
  }
}

export function annotationOptionsFromManifest(manifest) {
  const options = [];
  for (const canvas of manifest?.items || []) {
    for (const page of canvas.annotations || []) {
      for (const [index, annotation] of (page.items || []).entries()) {
        const label = typeof annotation.label === 'string' ? annotation.label
          : Object.values(annotation.label || {}).find(value => Array.isArray(value) && value.length)?.[0];
        const annotationId = annotation.id || `${canvas.id}:${index}`;
        const start = options.length;
        collectGeometry(annotation.localGeometry, `Annotation: ${label || index + 1}`, `manifest:${annotationId}`, options);
        for (const option of options.slice(start)) {
          option.annotation_id = annotationId;
          option.canvas_id = canvas.id;
          option.kind = 'annotation';
        }
      }
    }
  }
  return options;
}

export function geometryOptionsFromTiles(response) {
  const tiles = Array.isArray(response) ? response : response?.tiles || [];
  const options = [];
  for (const tile of tiles) {
    for (const [nodeId, value] of Object.entries(tile.data || {})) {
      collectGeometry(value, `Geometry / coordinates ${options.length + 1}`, `${tile.tileid}:${nodeId}`, options);
    }
  }
  return options;
}
