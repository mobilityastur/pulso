// Pulso · extrae de OpenStreetMap (extracto de Geofabrik filtrado con osmium) las instalaciones industriales de España.
// Uso: node scripts/industrias.mjs industrias.geojsonseq
// Salida: data/industrias-osm-es.json → { t, n, tipos:[...], i:[[lat, lon, tipoIdx, nombre|null], ...] }
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { tipoDe, TIPOS_NOMBRES } from './tipos-industria.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function anilloMayor(polys) {
  let mejor = null, mejorScore = -1;
  for (const poly of polys) {
    const ext = poly?.[0];
    if (!ext?.length) continue;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const [x, y] of ext) {
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    const area = (maxX - minX) * (maxY - minY);
    const score = area > 0 ? area : ext.length * 1e-12;
    if (score > mejorScore) { mejorScore = score; mejor = ext; }
  }
  return mejor;
}

// Centroide aproximado (media de vértices del anillo exterior); suficiente para radios de 1-2 km
export function centro(g) {
  if (!g) return null;
  if (g.type === 'Point') return g.coordinates;
  const anillo = g.type === 'Polygon' ? g.coordinates[0]
    : g.type === 'MultiPolygon' ? anilloMayor(g.coordinates)
    : g.type === 'LineString' ? g.coordinates
    : null;
  if (!anillo?.length) return null;
  let n = anillo.length;
  if (n > 1 && anillo[0][0] === anillo[n - 1][0] && anillo[0][1] === anillo[n - 1][1]) n--;
  let sx = 0, sy = 0;
  for (let i = 0; i < n; i++) { sx += anillo[i][0]; sy += anillo[i][1]; }
  return [sx / n, sy / n];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const entrada = process.argv[2];
  if (!entrada) throw new Error('Falta el fichero geojsonseq');

  const salida = [];
  const vistos = new Set();
  const rl = readline.createInterface({ input: fs.createReadStream(entrada), crlfDelay: Infinity });
  let leidos = 0;
  for await (let linea of rl) {
    linea = linea.replace(/^\x1e/, '').trim();
    if (!linea) continue;
    leidos++;
    let f; try { f = JSON.parse(linea); } catch { continue; }
    const t = f.properties ?? {};
    const ti = tipoDe(t);
    if (!ti) continue;
    // Solo tipos con calor, más polígonos industriales con nombre (sirven para dar nombre y contexto)
    if (!ti.calor && !(ti.tipo === 'Polígono industrial' && t.name)) continue;
    const c = centro(f.geometry); if (!c) continue;
    const nombre = t.name ?? t.operator ?? t.brand ?? null;
    const lat = Math.round(c[1] * 1e4) / 1e4, lon = Math.round(c[0] * 1e4) / 1e4;
    const clave = `${lat},${lon},${ti.tipo}`;
    if (vistos.has(clave)) continue; vistos.add(clave);
    salida.push([lat, lon, TIPOS_NOMBRES.indexOf(ti.tipo), nombre]);
  }
  fs.writeFileSync(path.join(ROOT, 'data', 'industrias-osm-es.json'), JSON.stringify({ t: new Date().toISOString(), fuente: 'OpenStreetMap (Geofabrik)', n: salida.length, tipos: TIPOS_NOMBRES, i: salida }));
  const porTipo = TIPOS_NOMBRES.map((n, k) => `${n}: ${salida.filter(x => x[2] === k).length}`).join(' · ');
  console.log(`[industrias] ${leidos} elementos leídos → ${salida.length} guardados · ${porTipo}`);
}
