export function parseImportPolygon(value) {
  let input = value;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text || text.length > 500000) throw new Error('Paste a polygon with X Y pairs, one per line.');
    const wkt = text.match(/^POLYGON\s*\(\(\s*([^()]*)\)\)\s*$/i);
    if (wkt) {
      input = wkt[1].split(',').map(pair => pair.trim().split(/\s+/).map(Number));
    } else if (/^[{[]/.test(text)) {
      try { input = JSON.parse(text); } catch (_) { throw new Error('Invalid GeoJSON.'); }
    } else {
      input = text.split(/\r?\n/).filter(line => line.trim()).map(line => {
        const parts = line.trim().split(/[\s,;]+/);
        if (parts.length !== 2 || parts.some(p => !/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i.test(p))) {
          throw new Error('Use exactly two numbers per line: X Y (dot as decimal separator).');
        }
        return parts.map(Number);
      });
    }
  }
  if (input?.type === 'Feature') input = input.geometry;
  if (input?.type === 'Polygon') {
    if (!Array.isArray(input.coordinates) || input.coordinates.length !== 1) throw new Error('Polygons with holes are not supported.');
    input = input.coordinates[0];
  }
  if (!Array.isArray(input)) throw new Error('Use X Y pairs or a GeoJSON Polygon.');
  const ring = input.map(p => {
    if (!Array.isArray(p) || p.length < 2 || !p.slice(0, 2).every(n => typeof n === 'number' && Number.isFinite(n))) {
      throw new Error('Coordinates must be finite X Y numbers.');
    }
    return p.slice(0, 2);
  });
  const same = (a, b) => a[0] === b[0] && a[1] === b[1];
  if (ring.length > 1 && same(ring[0], ring[ring.length - 1])) ring.pop();
  return ring;
}

