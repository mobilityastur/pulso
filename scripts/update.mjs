// Pulso · actualización de datos
// Descarga luz (REData, Red Eléctrica) y fuego (NASA FIRMS) y los guarda en /data.
// Uso: FIRMS_MAP_KEY=xxxx node scripts/update.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tipoDe, TIPO_CALOR } from './tipos-industria.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data');
const TZ = 'Europe/Madrid';
const UA = 'Pulso/1.0 (+https://github.com/mobilityastur/pulso)';

// ---------- utilidades ----------
const readJSON = (f, def, dir = DATA) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return def; } };
const writeJSON = (f, obj, dir = DATA) => fs.writeFileSync(path.join(dir, f), JSON.stringify(obj) + '\n');

function cloneSin(obj, ignoreKeys) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const out = { ...obj };
  for (const k of ignoreKeys) delete out[k];
  return out;
}

export function writeIfDataChanged(f, obj, ignoreKeys = ['actualizado'], dir = DATA) {
  const fp = path.join(dir, f);
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch {}
  const cleanObj = JSON.parse(JSON.stringify(obj));
  if (prev && JSON.stringify(cloneSin(prev, ignoreKeys)) === JSON.stringify(cloneSin(cleanObj, ignoreKeys))) {
    return false;
  }
  fs.writeFileSync(fp, JSON.stringify(cleanObj) + '\n');
  return true;
}

// Fecha local de Madrid en formato YYYY-MM-DDTHH:MM
export function madridLocal(date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(date).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

export function addDays(ymd, delta) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

export function offsetMadrid(d) {
  const tz = new Intl.DateTimeFormat('en-US', { timeZone: TZ, timeZoneName: 'longOffset' }).formatToParts(d).find(p => p.type === 'timeZoneName').value;
  return tz.replace('GMT', '') || '+00:00';
}

export function tsMadridISO(tsStr) {
  const clean = String(tsStr).trim().replace(' ', 'T').slice(0, 16);
  const off1 = offsetMadrid(new Date(`${clean}:00Z`));
  const ms1 = Date.parse(`${clean}:00${off1}`);
  const off2 = Number.isFinite(ms1) ? offsetMadrid(new Date(ms1)) : off1;
  return `${clean}:00${off2}`;
}

async function getJSON(url, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'Accept': 'application/json', 'User-Agent': UA }, signal: AbortSignal.timeout(45e3) });
      if (!r.ok) throw new Error(`HTTP ${r.status} en ${url}\n${(await r.text()).slice(0, 300)}`);
      return await r.json();
    } catch (e) { last = e; await new Promise(s => setTimeout(s, 2000 * (i + 1))); }
  }
  throw last;
}

async function getText(url, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(45e3) });
      if (!r.ok) throw new Error(`HTTP ${r.status} en ${url.replace(/\/api\/area\/csv\/[^/]+/, '/api/area/csv/***')}`);
      return await r.text();
    } catch (e) { last = e; await new Promise(s => setTimeout(s, 2000 * (i + 1))); }
  }
  throw last;
}

// ---------- LUZ (REData) ----------
const REE = 'https://apidatos.ree.es/es/datos';
const RENOVABLES = /hidr|e[oó]lica|solar|renovable|hidroe[oó]lica/i;
const NO_RENOVABLE_EXPL = /no renovable|residuos no renovables/i;

// Agrupa tecnologías en familias legibles con color fijo
const FAMILIAS = [
  { id: 'solar', nombre: 'Solar', test: /solar/i },
  { id: 'eolica', nombre: 'Eólica', test: /e[oó]lica/i },
  { id: 'hidraulica', nombre: 'Hidráulica', test: /hidr|turbinaci[oó]n bombeo/i },
  { id: 'nuclear', nombre: 'Nuclear', test: /nuclear/i },
  { id: 'gas', nombre: 'Gas', test: /ciclo combinado|cogeneraci[oó]n|turbina de gas/i },
  { id: 'carbon', nombre: 'Carbón', test: /carb[oó]n/i },
  { id: 'otras', nombre: 'Otras', test: /./ },
];
const familiaDe = t => FAMILIAS.find(f => f.test.test(t)).id;

function parseIncluded(json) {
  const inc = Array.isArray(json?.included) ? json.included : [];
  return inc.map(x => ({
    id: x.id,
    titulo: x.attributes?.title ?? x.type,
    tipo: x.attributes?.type ?? null, // "Renovable" / "No-Renovable" cuando existe
    color: x.attributes?.color ?? null,
    valores: (x.attributes?.values ?? []).map(v => ({ t: v.datetime, v: Number(v.value) })).filter(v => Number.isFinite(v.v)),
  }));
}

const esRenovable = s => s.tipo
  ? /^renovable/i.test(s.tipo)
  : (RENOVABLES.test(s.titulo) && !NO_RENOVABLE_EXPL.test(s.titulo) && !/bombeo/i.test(s.titulo));

// Servicio de tiempo real de REE (el que usa su web de demanda): generación por tecnología cada 5-10 min, península.
const REE_TR = 'https://demanda.ree.es/WSvisionaMovilesPeninsulaRest/resources/demandaGeneracionPeninsula';
// clave del servicio -> [nombre, familia, renovable]
const TR = {
  nuc: ['Nuclear', 'nuclear', false], eol: ['Eólica', 'eolica', true], hid: ['Hidráulica', 'hidraulica', true],
  solFot: ['Solar fotovoltaica', 'solar', true], solTer: ['Solar térmica', 'solar', true], sol: ['Solar', 'solar', true],
  cc: ['Ciclo combinado', 'gas', false], cogenResto: ['Cogeneración y residuos', 'gas', false], cogen: ['Cogeneración', 'gas', false],
  car: ['Carbón', 'carbon', false], gf: ['Fuel y gas', 'otras', false], termRenov: ['Térmica renovable', 'otras', true],
  aut: ['Autoproductores', 'otras', false], rsu: ['Residuos', 'otras', false],
  bio: ['Biomasa', 'otras', true], turb: ['Turbinación bombeo', 'hidraulica', false],
  bat: ['Baterías', 'otras', false], vap: ['Turbina de vapor', 'otras', false],
};
const CURVAS = ['DEMANDAAU', 'DEMANDA'];
const NO_GEN = new Set(['ts', 'dem', 'inter', 'icb', 'conb', 'consBat', 'dif', 'gnhd',
  'expAnd', 'expMar', 'expPor', 'expFra', 'expTot', 'impFra', 'impPor', 'impMar', 'impAnd', 'impTot']);

export function procesarFilasTR(filas, ahora = new Date()) {
  const porTs = new Map();
  for (const f of filas) {
    if (f?.ts != null) porTs.set(String(f.ts), f);
  }
  const unicas = [...porTs.values()];
  if (!unicas.length) throw new Error('sin valoresHorariosGeneracion');
  const desconocidas = Object.keys(unicas[0]).filter(k => !TR[k] && !NO_GEN.has(k));
  console.log(`[luz] tiempo real · claves: ${Object.keys(unicas[0]).join(',')}${desconocidas.length ? ` · sin mapear: ${desconocidas.join(',')}` : ''}`);

  const ahoraMs = ahora.getTime();
  const puntos = unicas
    .map(f => ({ ...f, t: tsMadridISO(f.ts) }))
    .filter(f => {
      const ms = Date.parse(f.t);
      return Number.isFinite(ms) && ms <= ahoraMs && ahoraMs - ms <= 24 * 3600e3;
    })
    .map(f => {
      const fam = Object.fromEntries(FAMILIAS.map(x => [x.id, 0]));
      let total = 0, renov = 0;
      const tec = {};
      for (const [k, [, familia, ren]] of Object.entries(TR)) {
        if (k === 'sol' && ('solFot' in f)) continue; // evita contar la solar dos veces
        const v = Number(f[k]);
        if (!Number.isFinite(v) || v <= 0) continue;
        fam[familia] += v; total += v; if (ren) renov += v; tec[k] = v;
      }
      return {
        t: f.t, total: Math.round(total), renovable: total ? Math.round(1000 * renov / total) / 10 : null,
        mix: Object.fromEntries(Object.entries(fam).map(([k, v]) => [k, Math.round(v)])), _tec: tec,
      };
    })
    .filter(p => p.total > 0 && Object.keys(p._tec).length >= 3)
    .sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
  if (puntos.length < 3) throw new Error('muy pocos puntos en tiempo real');

  // Reduce a un punto cada 20 minutos para que la gráfica sea ligera
  const serie = puntos.filter((p, i) => i === puntos.length - 1 || new Date(p.t).getMinutes() % 20 === 0);
  const ultimo = puntos.at(-1);
  const tecnologias = Object.entries(ultimo._tec)
    .map(([k, v]) => ({ titulo: TR[k][0], renovable: TR[k][2], familia: TR[k][1], valor: Math.round(v) }))
    .sort((a, b) => b.valor - a.valor);
  const clean = ({ _tec, ...p }) => ({ ...p, tec: Object.fromEntries(Object.entries(_tec).map(([k, v]) => [k, Math.round(v)])) });
  const usadas = new Set(serie.flatMap(p => Object.keys(p._tec)));
  const nombres_tec = Object.fromEntries([...usadas].map(k => [k, { n: TR[k][0], f: TR[k][1], r: TR[k][2] }]));
  return {
    resolucion: 'realtime', unidad: 'MW', ambito: 'Península',
    ultimo: clean(ultimo), serie: serie.map(clean), tecnologias, nombres_tec,
    fuente: 'Red Eléctrica · tiempo real (península)',
  };
}

async function luzTiempoReal() {
  const ahora = new Date();
  const hoy = madridLocal(ahora).slice(0, 10);
  const dias = [addDays(hoy, -1), hoy];
  const lotes = await Promise.all(dias.map(async (fecha, idx) => {
    for (const curva of CURVAS) {
      try {
        const txt = await getText(`${REE_TR}?callback=cb&curva=${curva}&fecha=${fecha}`);
        const a = txt.indexOf('{'), b = txt.lastIndexOf('}');
        let json = null;
        try { json = JSON.parse(txt.slice(a, b + 1)); } catch {}
        if (json?.valoresHorariosGeneracion?.length) {
          if (curva !== CURVAS[0]) console.log(`[luz] curva válida: ${curva}`);
          return json.valoresHorariosGeneracion;
        }
        console.warn(`[luz] curva ${curva} ${fecha}: ${txt.slice(0, 160).replace(/\s+/g, ' ')}`);
      } catch (e) {
        if (idx === 1 && curva === CURVAS.at(-1)) throw e;
        console.warn(`[luz] curva ${curva} ${fecha}: ${e.message}`);
      }
    }
    if (idx === 1) throw new Error('el servicio de tiempo real no devolvió datos');
    return [];
  }));
  return procesarFilasTR([...lotes[0], ...lotes[1]], ahora);
}

async function luzDiaria() {
  const fin = new Date();
  const qq = `start_date=${addDays(madridLocal(fin).slice(0, 10), -7)}T00:00&end_date=${madridLocal(fin)}`;
  const j = await getJSON(`${REE}/generacion/estructura-generacion?${qq}&time_trunc=day`);
  const gen = parseIncluded(j).filter(s => !/generaci[oó]n total/i.test(s.titulo));
  if (!gen.some(s => s.valores.length)) throw new Error('REData no devolvió generación');
  const instantes = [...new Set(gen.flatMap(s => s.valores.map(v => v.t)))].sort();
  const serie = instantes.map(t => {
    const fam = Object.fromEntries(FAMILIAS.map(f => [f.id, 0]));
    let total = 0, renov = 0;
    for (const s of gen) {
      const v = s.valores.find(x => x.t === t)?.v ?? 0;
      if (v <= 0) continue;
      fam[familiaDe(s.titulo)] += v; total += v;
      if (esRenovable(s)) renov += v;
    }
    const tec = {};
    gen.forEach((s, i) => { const v = s.valores.find(x => x.t === t)?.v ?? 0; if (v > 0) tec['t' + i] = Math.round(v); });
    return { t, total: Math.round(total), renovable: total ? Math.round(1000 * renov / total) / 10 : null, mix: Object.fromEntries(Object.entries(fam).map(([k, v]) => [k, Math.round(v)])), tec };
  }).filter(p => p.total > 0);
  const ultimo = serie.at(-1);
  const tecnologias = gen
    .map(s => ({ titulo: s.titulo, renovable: esRenovable(s), familia: familiaDe(s.titulo), valor: Math.round(s.valores.find(v => v.t === ultimo.t)?.v ?? 0) }))
    .filter(x => x.valor > 0).sort((a, b) => b.valor - a.valor);
  const nombres_tec = Object.fromEntries(gen.map((s, i) => ['t' + i, { n: s.titulo, f: familiaDe(s.titulo), r: esRenovable(s) }]));
  return { resolucion: 'day', unidad: 'MWh', ambito: 'España', ultimo, serie, tecnologias, nombres_tec, fuente: 'Red Eléctrica · REData (diario)' };
}

async function demandaTiempoReal() {
  try {
    const fin = new Date(), ini = new Date(fin.getTime() - 24 * 3600e3);
    const j = await getJSON(`${REE}/demanda/demanda-tiempo-real?start_date=${madridLocal(ini)}&end_date=${madridLocal(fin)}&time_trunc=hour`);
    const s = parseIncluded(j);
    const reduce = arr => arr.filter((v, i) => i === arr.length - 1 || new Date(v.t).getMinutes() % 20 === 0).map(v => ({ t: v.t, v: Math.round(v.v) }));
    const real = s.find(x => /real/i.test(x.titulo)), prev = s.find(x => /prevista/i.test(x.titulo));
    if (real?.valores.length) return { actual: Math.round(real.valores.at(-1).v), t: real.valores.at(-1).t, real: reduce(real.valores), prevista: prev ? reduce(prev.valores) : [] };
  } catch (e) { console.warn(`[luz] demanda falló: ${e.message}`); }
  return null;
}

async function luz() {
  const [g, demanda] = await Promise.all([
    luzTiempoReal().catch(e => { console.warn(`[luz] tiempo real falló, uso el diario: ${e.message}`); return luzDiaria(); }),
    demandaTiempoReal(),
  ]);
  const u = g.ultimo;
  const out = {
    actualizado: new Date().toISOString(),
    fuente: g.fuente, resolucion: g.resolucion, unidad: g.unidad, ambito: g.ambito,
    ahora: { t: u.t, total: u.total, renovable: u.renovable, mix: u.mix },
    tecnologias: g.tecnologias, nombres_tec: g.nombres_tec, serie: g.serie, demanda,
  };
  const changed = writeIfDataChanged('luz.json', out);
  console.log(`[luz] ok · ${g.serie.length} puntos (${g.resolucion}) · ${u.renovable}% renovable${changed ? '' : ' · sin cambios'}`);
  return { out, changed };
}

// ---------- FUEGO (NASA FIRMS) ----------
const FIRMS = 'https://firms.modaps.eosdis.nasa.gov/api/area/csv';
const SATELITES = ['VIIRS_SNPP_NRT', 'VIIRS_NOAA20_NRT', 'VIIRS_NOAA21_NRT'];
const AREAS = ['-9.6,35.8,4.6,44.0', '-18.4,27.5,-13.3,29.6']; // Península+Baleares, Canarias

const ESPANA = JSON.parse(fs.readFileSync(path.join(DATA, 'espana.geojson'), 'utf8')).geometry;
function enAnillo([x, y], anillo) {
  let dentro = false;
  for (let i = 0, j = anillo.length - 1; i < anillo.length; j = i++) {
    const [xi, yi] = anillo[i], [xj, yj] = anillo[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) dentro = !dentro;
  }
  return dentro;
}
const enEspana = p => ESPANA.coordinates.some(([ext, ...huecos]) => enAnillo(p, ext) && !huecos.some(h => enAnillo(p, h)));

function parseCSV(txt) {
  const [cab, ...filas] = txt.trim().split(/\r?\n/);
  if (!cab || !cab.includes('latitude')) {
    if (/invalid|error/i.test(txt)) throw new Error(`FIRMS respondió: ${txt.slice(0, 200)}`);
    return [];
  }
  const cols = cab.split(',');
  return filas.map(l => Object.fromEntries(l.split(',').map((v, i) => [cols[i], v])));
}

// Fuentes industriales fijas (antorchas, hornos, refinerías): el satélite las ve casi a diario.
// Semillas conocidas + aprendizaje: una celda de ~2 km con focos en 5 días distintos del último mes se marca como fija.
const FIJAS_SEMILLA = [
  { nombre: 'ArcelorMittal Gijón (Veriña)', lat: 43.5232, lon: -5.727 },
  { nombre: 'ArcelorMittal Avilés', lat: 43.5394, lon: -5.8286 },
];
const RADIO_FIJA_KM = 2, DIAS_FIJA = 5;
const SEMILLA_TIPO = 'Siderurgia';

// ---- Identificación automática con OpenStreetMap (API Overpass + índice espacial local) ----
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
const MAX_CONSULTAS_OSM = 12, PRESUPUESTO_OSM_MS = 90e3, RADIO_OSM_M = 2500, RADIO_CALOR_KM = 1.6, CADUCIDAD_OSM_DIAS = 120;
const GRID_STEP = 0.05;
const gridKey = (bLat, bLon) => (bLat + 4096) * 8192 + (bLon + 4096);

async function overpass(lat, lon, limite) {
  const q = `[out:json][timeout:15];(nwr(around:${RADIO_OSM_M},${lat},${lon})[man_made~"^(works|flare|kiln|chimney)$"];` +
    `nwr(around:${RADIO_OSM_M},${lat},${lon})[industrial];nwr(around:${RADIO_OSM_M},${lat},${lon})[power=plant];` +
    `nwr(around:${RADIO_OSM_M},${lat},${lon})[landuse=industrial][name];);out tags center 60;`;
  let ultimo;
  const inicio = Math.floor(Math.random() * OVERPASS.length);
  for (let j = 0; j < OVERPASS.length; j++) {
    const i = (inicio + j) % OVERPASS.length;
    if (Date.now() > limite) throw new Error('sin tiempo');
    try {
      const r = await fetch(OVERPASS[i], { method: 'POST', body: new URLSearchParams({ data: q }),
        signal: AbortSignal.timeout(Math.max(1000, Math.min(20e3, limite - Date.now()))),
        headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return (await r.json()).elements ?? [];
    } catch (e) { ultimo = e; await new Promise(s => setTimeout(s, 1000)); }
  }
  throw ultimo;
}

// Candidatos desde la respuesta de Overpass
const candidatosOverpass = elementos => elementos.map(e => {
  const t = e.tags ?? {}, p = e.center ?? { lat: e.lat, lon: e.lon };
  if (p.lat == null) return null;
  const ti = tipoDe(t); if (!ti) return null;
  return { lat: p.lat, lon: p.lon, ...ti, nombre: t.name ?? t.operator ?? t.brand ?? null, osm: `${e.type}/${e.id}` };
}).filter(Boolean);

// Índice espacial sobre la lista local mensual (data/industrias-osm-es.json)
let INDICE_OSM = null;
export function crearIndiceOSM(j) {
  const buckets = new Map();
  const items = j.i.map(([la, lo, k, n]) => ({
    lat: la, lon: lo, tipo: j.tipos[k], calor: TIPO_CALOR[j.tipos[k]] ?? false, nombre: n,
  }));
  for (const x of items) {
    const k = gridKey(Math.floor(x.lat / GRID_STEP), Math.floor(x.lon / GRID_STEP));
    let arr = buckets.get(k);
    if (!arr) { arr = []; buckets.set(k, arr); }
    arr.push(x);
  }
  return { items, buckets };
}

export function buscarEnIndiceOSM(indice, lat, lon) {
  const dLat = RADIO_OSM_M / 111200, dLon = dLat / Math.cos(lat * Math.PI / 180);
  const bLat = Math.floor(lat / GRID_STEP), bLon = Math.floor(lon / GRID_STEP);
  const rLat = Math.ceil(dLat / GRID_STEP), rLon = Math.ceil(dLon / GRID_STEP);
  const out = [];
  for (let dB = -rLat; dB <= rLat; dB++) {
    for (let dL = -rLon; dL <= rLon; dL++) {
      const bucket = indice.buckets.get(gridKey(bLat + dB, bLon + dL));
      if (!bucket) continue;
      for (const x of bucket) {
        if (Math.abs(x.lat - lat) <= dLat && Math.abs(x.lon - lon) <= dLon) out.push(x);
      }
    }
  }
  return out;
}

function candidatosLocales(lat, lon) {
  if (INDICE_OSM === null) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(DATA, 'industrias-osm-es.json'), 'utf8'));
      INDICE_OSM = crearIndiceOSM(j);
      console.log(`[fuego] lista local de OpenStreetMap: ${INDICE_OSM.items.length} instalaciones (${j.t.slice(0, 10)})`);
    } catch { INDICE_OSM = false; }
  }
  if (!INDICE_OSM) return null;
  return buscarEnIndiceOSM(INDICE_OSM, lat, lon);
}

// Elige la instalación más probable alrededor de un punto
export function identificar(cands, lat, lon) {
  const c = cands.map(x => ({ ...x, d: distKm({ lat, lon }, x) }));
  const calor = c.filter(x => x.calor && x.d <= RADIO_CALOR_KM && x.tipo !== 'Fábrica').sort((a, b) => a.d - b.d);
  const fabricas = c.filter(x => x.tipo === 'Fábrica' && x.d <= 0.8).sort((a, b) => a.d - b.d);
  const mejor = calor[0] ?? fabricas[0];
  const mismoTipo = c.filter(x => x.nombre && x.tipo === mejor?.tipo).sort((a, b) => a.d - b.d);
  const poligono = c.filter(x => x.tipo === 'Polígono industrial' && x.nombre).sort((a, b) => a.d - b.d)[0];
  if (!mejor) return { industrial: false, contexto: poligono ? `${poligono.nombre} (a ${poligono.d.toFixed(1).replace(".", ",")} km)` : null };
  const nombre = mejor.nombre ?? mismoTipo.find(x => x.d <= RADIO_CALOR_KM)?.nombre ?? null;
  const zona = !nombre && poligono && poligono.d <= RADIO_CALOR_KM ? poligono.nombre : null;
  return { industrial: true, nombre, tipo: mejor.tipo, zona, d_km: Math.round(mejor.d * 100) / 100, osm: mejor.osm ?? null };
}

export const distKm = (a, b) => Math.hypot((a.lat - b.lat) * 111.2, (a.lon - b.lon) * 111.2 * Math.cos(a.lat * Math.PI / 180));
const celda = f => `${(Math.round(f.lat / 0.02) * 0.02).toFixed(2)},${(Math.round(f.lon / 0.02) * 0.02).toFixed(2)}`;

export function actualizarFijos(memoria, grupos, ahora = new Date()) {
  const hoy = madridLocal(ahora).slice(0, 10);
  const limite = addDays(hoy, -30);
  for (const g of grupos) {
    const c = (memoria.celdas[celda(g)] ??= { dias: [] });
    for (const t of g.ts ?? [g.t]) {
      const d = madridLocal(new Date(t)).slice(0, 10);
      if (!c.dias.includes(d)) c.dias.push(d);
    }
  }
  for (const [k, c] of Object.entries(memoria.celdas)) {
    c.dias = c.dias.filter(d => d >= limite).sort();
    if (!c.dias.length) delete memoria.celdas[k];
  }
  return memoria;
}

export function actualizarHistorico(hist, focos_, ahora = new Date()) {
  const hoy = madridLocal(ahora).slice(0, 10);
  const focosHoy = focos_.filter(f => madridLocal(new Date(f.t)).slice(0, 10) === hoy).length;
  hist.dias[hoy] = Math.max(hist.dias[hoy] ?? 0, focosHoy);
  const claves = Object.keys(hist.dias).sort().slice(-800);
  hist.dias = Object.fromEntries(claves.map(k => [k, hist.dias[k]]));
  return hist;
}

async function fuego() {
  const key = process.env.FIRMS_MAP_KEY;
  if (!key) throw new Error('Falta FIRMS_MAP_KEY');

  const tareas = SATELITES.flatMap(sat => AREAS.map(area => ({ sat, area })));
  const lotes = await Promise.allSettled(tareas.map(async ({ sat, area }) =>
    parseCSV(await getText(`${FIRMS}/${key}/${sat}/${area}/2`)).map(r => ({ ...r, _sat: sat }))
  ));
  const brutos = [];
  let respuestas = 0;
  lotes.forEach((res, idx) => {
    if (res.status === 'fulfilled') { respuestas++; brutos.push(...res.value); }
    else {
      const { sat, area } = tareas[idx];
      const e = res.reason;
      console.warn(`[fuego] ${sat} ${area}: ${e?.message ?? e}${e?.cause?.code ? ' (' + e.cause.code + ')' : ''}`);
    }
  });
  // Si no ha respondido ningún satélite, no es «cero focos»: es un fallo y se conservan los datos anteriores
  if (!respuestas) throw new Error('NASA FIRMS no respondió a ninguna petición');

  const ahora = Date.now();
  const focos = brutos.map(r => {
    const hhmm = String(r.acq_time).padStart(4, '0');
    const t = new Date(`${r.acq_date}T${hhmm.slice(0, 2)}:${hhmm.slice(2)}:00Z`);
    return {
      lat: +(+r.latitude).toFixed(4), lon: +(+r.longitude).toFixed(4),
      t: t.toISOString(),
      frp: +(+r.frp || 0).toFixed(1), // potencia radiativa (MW)
      conf: { l: 'baja', n: 'nominal', h: 'alta' }[r.confidence] ?? r.confidence,
      sat: r._sat.replace('VIIRS_', '').replace('_NRT', ''),
      dn: r.daynight === 'N' ? 'noche' : 'día',
    };
  })
    .filter(f => ahora - Date.parse(f.t) <= 24 * 3600e3)
    .filter(f => f.conf !== 'baja')
    .filter(f => enEspana([f.lon, f.lat]))
    .sort((a, b) => b.t.localeCompare(a.t));

  // Agrupa detecciones muy cercanas (< 1,5 km) en un mismo foco: varios satélites ven el mismo fuego
  const grupos = [];
  for (const f of focos) {
    const g = grupos.find(g => distKm(g, f) < 1.5);
    if (g) { g.n++; g.frp = Math.max(g.frp, f.frp); if (f.t > g.t) g.t = f.t; if (f.conf === 'alta') g.conf = 'alta'; if (!g.ts.includes(f.t)) g.ts.push(f.t); }
    else grupos.push({ ...f, n: 1, ts: [f.t] });
  }
  grupos.sort((a, b) => b.frp - a.frp);

  // Separa fuentes industriales fijas usando fechas reales de detección
  const memoria = actualizarFijos(readJSON('fuego-fijos.json', { celdas: {} }), grupos, new Date(ahora));
  writeIfDataChanged('fuego-fijos.json', memoria, []);

  // Identificación con OpenStreetMap (lista local exacta o fallback Overpass)
  const ciudades = JSON.parse(fs.readFileSync(path.join(DATA, 'ciudades.json'), 'utf8'));
  const ciudadCercana = g => ciudades.reduce((m, c) => { const d = distKm(g, { lat: c.la, lon: c.lo }); return !m || d < m.d ? { n: c.n, d } : m; }, null).n;
  const osm = readJSON('industrias-osm.json', { celdas: {} });
  let osmModificado = false;
  for (const [k, c] of Object.entries(osm.celdas)) {
    if (!c?.t || (ahora - Date.parse(c.t)) / 86400e3 >= CADUCIDAD_OSM_DIAS) {
      delete osm.celdas[k];
      osmModificado = true;
    }
  }
  const osmLocal = new Map();
  let consultas = 0;
  const limiteOSM = Date.now() + PRESUPUESTO_OSM_MS;
  for (const g of grupos) {
    const locales = candidatosLocales(g.lat, g.lon);
    if (locales) {
      osmLocal.set(g, identificar(locales, g.lat, g.lon));
      continue;
    }
    const k = celda(g), prev = osm.celdas[k];
    const [la, lo] = k.split(',').map(Number);
    if (prev?.error && Date.now() - Date.parse(prev.t) < 6 * 3600e3) continue; // falló hace poco: espera 6 h
    if (prev && !prev.error && (Date.now() - Date.parse(prev.t)) / 86400e3 < CADUCIDAD_OSM_DIAS) continue;
    if (Date.now() > limiteOSM) { console.warn('[fuego] Overpass: sin tiempo, se sigue en la próxima ejecución'); break; }
    if (consultas >= MAX_CONSULTAS_OSM) break;
    consultas++;
    try {
      osm.celdas[k] = { t: new Date().toISOString(), ...identificar(candidatosOverpass(await overpass(la, lo, limiteOSM)), la, lo) };
      osmModificado = true;
    } catch (e) {
      console.warn(`[fuego] Overpass ${k}: ${e.message}`);
      if (e.message !== 'sin tiempo') { osm.celdas[k] = { t: new Date().toISOString(), error: true }; osmModificado = true; }
    }
    await new Promise(s => setTimeout(s, 1000));
  }
  if (osmModificado) writeIfDataChanged('industrias-osm.json', osm, []);

  const focos_ = [], industriales = [];
  for (const g of grupos) {
    const semilla = FIJAS_SEMILLA.find(x => distKm(x, g) <= RADIO_FIJA_KM);
    const dias = memoria.celdas[celda(g)]?.dias.length ?? 0;
    const o = osmLocal.get(g) ?? (osm.celdas[celda(g)]?.error ? null : osm.celdas[celda(g)]);
    let id = null;
    if (semilla) id = { nombre: semilla.nombre, tipo: SEMILLA_TIPO, origen: 'conocida' };
    else if (o?.industrial) id = { nombre: o.nombre, tipo: o.tipo, zona: o.zona ?? null, origen: 'OpenStreetMap', osm: o.osm };
    else if (dias >= DIAS_FIJA) id = { nombre: null, tipo: 'Fuente fija sin identificar', origen: 'repetición' };
    if (id) industriales.push({ ...g, ...id, ciudad: ciudadCercana(g), dias_mes: dias });
    else focos_.push(o?.contexto ? { ...g, contexto: o.contexto } : g);
  }

  // Registro histórico de instalaciones que han dado focos de calor
  const reg = readJSON('industrias-registro.json', { instalaciones: {} });
  for (const x of industriales) {
    const clave = x.nombre ? `${x.nombre}|${x.tipo}|${x.ciudad}`.toLowerCase() : `${x.tipo}|celda:${celda(x)}`.toLowerCase();
    const r = (reg.instalaciones[clave] ??= { nombre: x.nombre, tipo: x.tipo, zona: x.zona ?? null, origen: x.origen, osm: x.osm ?? null, ciudad: x.ciudad,
      lat: x.lat, lon: x.lon, primera_vez: x.t, ultima_vez: x.t, ultimo_frp: x.frp, frp_max: x.frp, detecciones: 0, dias: [], pasos: [] });
    if (!r.nombre && x.nombre) { r.nombre = x.nombre; r.tipo = x.tipo; r.origen = x.origen; }
    for (const t of x.ts ?? [x.t]) {
      if (r.pasos.includes(t)) continue;
      r.pasos.push(t); r.detecciones++;
      const dia = madridLocal(new Date(t)).slice(0, 10);
      if (!r.dias.includes(dia)) r.dias.push(dia);
      if (t >= r.ultima_vez) { r.ultima_vez = t; r.ultimo_frp = x.frp; r.lat = x.lat; r.lon = x.lon; }
      if (t < r.primera_vez) r.primera_vez = t;
    }
    r.frp_max = Math.max(r.frp_max, x.frp);
    r.pasos = r.pasos.sort().slice(-60);
    r.dias = r.dias.sort().slice(-400);
  }
  reg.actualizado = new Date().toISOString();
  writeIfDataChanged('industrias-registro.json', reg, ['actualizado']);

  // Histórico diario (para tendencias): solo focos no industriales detectados en el día natural de Madrid
  const hist = actualizarHistorico(readJSON('fuego-historico.json', { dias: {} }), focos_, new Date(ahora));
  writeIfDataChanged('fuego-historico.json', hist, []);

  const out = {
    actualizado: new Date().toISOString(),
    fuente: 'NASA FIRMS · VIIRS (Suomi NPP, NOAA-20, NOAA-21)',
    ventana_h: 24,
    total: focos_.length,
    detecciones: focos.length,
    mayor: focos_[0] ?? null,
    focos: focos_.map(({ ts, ...f }) => f),
    industriales: industriales.map(({ ts, ...f }) => f),
  };
  const changed = writeIfDataChanged('fuego.json', out, ['actualizado']);
  console.log(`[fuego] ok · ${focos.length} detecciones → ${focos_.length} focos + ${industriales.length} industriales · ${consultas} consultas OSM · registro ${Object.keys(reg.instalaciones).length}${changed ? '' : ' · sin cambios'}`);
  return { out, changed };
}


// ---------- TIERRA (EMSC + nombres del IGN) ----------
const EMSC = 'https://www.seismicportal.eu/fdsnws/event/1/query';
const IGN_RSS = 'https://www.ign.es/ign/RssTools/sismologia.xml';
// Zona de interés: España, sus mares y Canarias
const ZONAS = [[35.0, 44.5, -10.5, 5.0], [27.0, 30.0, -19.0, -13.0]]; // [latMin, latMax, lonMin, lonMax]
const enZona = (la, lo) => ZONAS.some(([a, b, c, d]) => la >= a && la <= b && lo >= c && lo <= d);
const PROV = { A: 'Alicante', AB: 'Albacete', AL: 'Almería', AV: 'Ávila', B: 'Barcelona', BA: 'Badajoz', BI: 'Bizkaia', BU: 'Burgos',
  C: 'A Coruña', CA: 'Cádiz', CC: 'Cáceres', CE: 'Ceuta', CO: 'Córdoba', CR: 'Ciudad Real', CS: 'Castellón', CU: 'Cuenca', GC: 'Las Palmas',
  GI: 'Girona', GR: 'Granada', GU: 'Guadalajara', H: 'Huelva', HU: 'Huesca', J: 'Jaén', L: 'Lleida', LE: 'León', LO: 'La Rioja', LU: 'Lugo',
  M: 'Madrid', MA: 'Málaga', ML: 'Melilla', MU: 'Murcia', NA: 'Navarra', O: 'Asturias', OR: 'Ourense', P: 'Palencia', PM: 'Baleares',
  PO: 'Pontevedra', S: 'Cantabria', SA: 'Salamanca', SE: 'Sevilla', SG: 'Segovia', SO: 'Soria', SS: 'Gipuzkoa', T: 'Tarragona', TE: 'Teruel',
  TF: 'Santa Cruz de Tenerife', TO: 'Toledo', V: 'Valencia', VA: 'Valladolid', VI: 'Álava', Z: 'Zaragoza', ZA: 'Zamora',
  FRA: 'Francia', POR: 'Portugal', MAR: 'Marruecos', ARG: 'Argelia', AND: 'Andorra' };
const DIR = { N: 'N', S: 'S', E: 'E', W: 'O', NE: 'NE', NW: 'NO', SE: 'SE', SW: 'SO' };
const titulo = t => t.toLowerCase().replace(/(^|[\s\-(/'])(\p{L})/gu, (m, a, b) => a + b.toUpperCase())
  .replace(/\b(De|Del|La|Las|Los|El|Y|D')\b/g, x => x.toLowerCase()).replace(/^(\p{L})/u, x => x.toUpperCase());
function lugarIGN(raw) {
  // "E PLIEGO.MU" -> "E de Pliego (Murcia)"; "ALBORÁN NORTE" -> "Alborán Norte"; "GOLFO DE CÁDIZ" -> "Golfo de Cádiz"
  const m = raw.trim().match(/^(?:(N|S|E|W|NE|NW|SE|SW)\s+)?(.+?)(?:\.([A-Z]{1,3}))?$/);
  if (!m) return titulo(raw);
  const [, dir, sitio, prov] = m;
  const base = titulo(sitio);
  return `${dir ? DIR[dir] + ' de ' : ''}${base}${prov ? ` (${PROV[prov] ?? prov})` : ''}`;
}

export function parseIGNXml(xml) {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, it]) => {
    const d = it.match(/magnitud\s+([\d.]+)\s+en\s+(.+?)\s+en la fecha/i);
    const ft = it.match(/en la fecha\s+(\d{2})\/(\d{2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})/i);
    const la = Number(it.match(/<geo:lat>([^<]+)/)?.[1]), lo = Number(it.match(/<geo:long>([^<]+)/)?.[1]);
    const id = it.match(/evid=([\w]+)/)?.[1];
    const tMs = ft ? Date.UTC(+ft[3], +ft[2] - 1, +ft[1], +ft[4], +ft[5], +ft[6]) : null;
    return d && Number.isFinite(la) ? { mag: Number(d[1]), lugar: lugarIGN(d[2]), lat: la, lon: lo, id, tMs } : null;
  }).filter(Boolean);
}

export function emparejarIGN(ign, lat, lon, mag, evMs) {
  let mejor = null, mejorScore = Infinity;
  for (const x of ign) {
    if (Math.abs(x.lat - lat) >= 0.06 || Math.abs(x.lon - lon) >= 0.06 || Math.abs(x.mag - mag) > 0.4) continue;
    if (x.tMs != null && Number.isFinite(evMs) && Math.abs(x.tMs - evMs) > 180e3) continue;
    const score = (x.tMs != null && Number.isFinite(evMs) ? Math.abs(x.tMs - evMs) / 1000 : 0)
      + (Math.abs(x.lat - lat) + Math.abs(x.lon - lon)) * 1000;
    if (score < mejorScore) { mejorScore = score; mejor = x; }
  }
  return mejor;
}

async function nombresIGN() {
  try {
    return parseIGNXml(await getText(IGN_RSS));
  } catch (e) { console.warn(`[tierra] RSS IGN falló: ${e.message}`); return []; }
}

async function tierra() {
  const desde = new Date(Date.now() - 10 * 86400e3).toISOString().slice(0, 19);
  const consultas = ZONAS.map(([a, b, c, d]) => `${EMSC}?format=json&minlat=${a}&maxlat=${b}&minlon=${c}&maxlon=${d}&start=${desde}&minmag=1.5&limit=2000&orderby=time`);
  const [ign, ...emsc] = await Promise.all([nombresIGN(), ...consultas.map(u => getJSON(u))]);
  const feats = emsc.flatMap(j => j?.features ?? []);
  if (!feats.length && !ign.length) throw new Error('Sin datos de EMSC ni del IGN');

  const vistos = new Set();
  const eventos = feats.map(f => {
    const p = f.properties;
    const lat = +p.lat, lon = +p.lon;
    const evMs = Date.parse(p.time);
    const n = emparejarIGN(ign, lat, lon, p.mag, evMs);
    return {
      id: p.unid, t: new Date(p.time).toISOString(), lat: +lat.toFixed(4), lon: +lon.toFixed(4),
      prof: Number.isFinite(+p.depth) ? Math.round(Math.abs(+p.depth)) : null,
      mag: Math.round(+p.mag * 10) / 10, tipo_mag: p.magtype ?? null,
      lugar: n?.lugar ?? null, region: titulo(p.flynn_region ?? ''), autor: p.auth ?? null,
      ign: n?.id ? `https://www.ign.es/web/ign/portal/sis-catalogo-terremotos/-/catalogo-terremotos/detailTerremoto?evid=${n.id}` : null,
    };
  }).filter(e => enZona(e.lat, e.lon) && !vistos.has(e.id) && vistos.add(e.id))
    .sort((a, b) => b.t.localeCompare(a.t));

  const h24 = eventos.filter(e => Date.now() - Date.parse(e.t) <= 24 * 3600e3);
  const mayor24 = h24.reduce((m, e) => (!m || e.mag > m.mag ? e : m), null);
  const out = {
    actualizado: new Date().toISOString(),
    fuente: 'EMSC (datos de la Red Sísmica Nacional del IGN y otras redes) · nombres del IGN',
    ventana_dias: 10,
    h24: { total: h24.length, sentibles: h24.filter(e => e.mag >= 2.5).length, mayor: mayor24 },
    eventos,
  };
  const changed = writeIfDataChanged('tierra.json', out);
  console.log(`[tierra] ok · ${eventos.length} sismos en 10 días · ${h24.length} en 24 h · mayor ${mayor24?.mag ?? '-'} ${mayor24?.lugar ?? mayor24?.region ?? ''}${changed ? '' : ' · sin cambios'}`);
  return { out, changed };
}


// ---------- AIRE (Open-Meteo · modelo CAMS de Copernicus) ----------
// Índice europeo (EAQI) 0-20-40-60-80-100+, cuyas 6 categorías coinciden con las del ICA español.
const OM_AQ = 'https://air-quality-api.open-meteo.com/v1/air-quality';
const CATS = ['Buena', 'Razonablemente buena', 'Regular', 'Desfavorable', 'Muy desfavorable', 'Extremadamente desfavorable'];
const catDe = v => v == null ? null : Math.min(5, Math.floor(Math.max(0, v - 0.001) / 20));
const CONT = { european_aqi_pm2_5: 'PM2,5', european_aqi_pm10: 'PM10', european_aqi_nitrogen_dioxide: 'NO₂', european_aqi_ozone: 'O₃', european_aqi_sulphur_dioxide: 'SO₂' };

async function aire() {
  const previo = readJSON('aire.json', null);
  if (previo && Date.now() - Date.parse(previo.actualizado) < 50 * 60e3 && !process.env.FORZAR) {
    console.log('[aire] reciente, no se vuelve a pedir');
    return { out: previo, changed: false };
  }
  const ciudades = JSON.parse(fs.readFileSync(path.join(DATA, 'ciudades.json'), 'utf8'));
  const vars = ['european_aqi', ...Object.keys(CONT)].join(',');
  const url = `${OM_AQ}?latitude=${ciudades.map(c => c.la).join(',')}&longitude=${ciudades.map(c => c.lo).join(',')}` +
    `&current=${vars},pm2_5,pm10,nitrogen_dioxide,ozone&hourly=european_aqi&forecast_hours=24&past_hours=0&timezone=Europe%2FMadrid`;
  let j = await getJSON(url);
  if (!Array.isArray(j)) j = [j];
  const puntos = ciudades.map((c, i) => {
    const r = j[i]; const cur = r?.current ?? {};
    const v = cur.european_aqi;
    const dom = Object.keys(CONT).filter(k => cur[k] != null).sort((a, b) => cur[b] - cur[a])[0];
    const h = r?.hourly ?? {};
    const prev = (h.time ?? []).map((t, k) => ({ t, v: h.european_aqi?.[k] })).filter(x => x.v != null);
    const maxPrev = prev.slice(0, 24).reduce((m, x) => (!m || x.v > m.v ? x : m), null);
    return {
      n: c.n, la: c.la, lo: c.lo, eaqi: v != null ? Math.round(v) : null, cat: catDe(v),
      dom: dom ? CONT[dom] : null,
      conc: { pm25: cur.pm2_5 != null ? Math.round(cur.pm2_5) : null, pm10: cur.pm10 != null ? Math.round(cur.pm10) : null,
        no2: cur.nitrogen_dioxide != null ? Math.round(cur.nitrogen_dioxide) : null, o3: cur.ozone != null ? Math.round(cur.ozone) : null },
      prev24: maxPrev ? { cat: catDe(maxPrev.v), eaqi: Math.round(maxPrev.v), t: maxPrev.t } : null,
      serie: prev.slice(0, 24).filter((_, k) => k % 2 === 0).map(x => Math.round(x.v)),
    };
  }).filter(p => p.cat != null);
  if (!puntos.length) throw new Error('Open-Meteo no devolvió datos');
  const reparto = CATS.map((_, k) => puntos.filter(p => p.cat === k).length);
  const peor = [...puntos].sort((a, b) => b.eaqi - a.eaqi).slice(0, 5);
  const out = {
    actualizado: new Date().toISOString(), hora: j[0]?.current?.time ?? null,
    fuente: 'Open-Meteo · modelo CAMS (Copernicus)', categorias: CATS, reparto, peor, puntos,
  };
  const changed = writeIfDataChanged('aire.json', out);
  console.log(`[aire] ok · ${puntos.length} ciudades · reparto ${reparto.join('/')} · peor ${peor[0].n} (${CATS[peor[0].cat]})${changed ? '' : ' · sin cambios'}`);
  return { out, changed };
}


// ---------- PRECIO DE LA LUZ (REData: PVPC 2.0TD horario y mercado spot cuartohorario) ----------
async function precio() {
  const ahora = new Date();
  const hoy = madridLocal(ahora).slice(0, 10), manana = addDays(hoy, 1);
  const j = await getJSON(`${REE}/mercados/precios-mercados-tiempo-real?start_date=${hoy}T00:00&end_date=${manana}T23:59&time_trunc=hour`);
  const s = parseIncluded(j);
  const pv = s.find(x => /pvpc/i.test(x.titulo)), sp = s.find(x => /spot/i.test(x.titulo));
  if (!pv?.valores.length) throw new Error('REData no devolvió el PVPC');
  const pvpc = pv.valores.map(v => ({ t: v.t, v: Math.round(v.v * 10) / 10000 })); // €/MWh -> €/kWh (4 decimales)
  const spot = (sp?.valores ?? []).map(v => ({ t: v.t, v: Math.round(v.v * 100) / 100 })); // €/MWh
  const resumen = dia => {
    const xs = pvpc.filter(p => madridLocal(new Date(p.t)).slice(0, 10) === dia);
    if (xs.length < 20) return null;
    const min = xs.reduce((m, p) => p.v < m.v ? p : m), max = xs.reduce((m, p) => p.v > m.v ? p : m);
    return { dia, media: Math.round(10000 * xs.reduce((a, p) => a + p.v, 0) / xs.length) / 10000, min, max, horas: xs };
  };
  const actual = arr => arr.filter(p => Date.parse(p.t) <= ahora.getTime()).at(-1) ?? null;
  const spotActual = actual(spot);
  const out = {
    actualizado: ahora.toISOString(),
    fuente: 'Red Eléctrica · REData (PVPC 2.0TD y mercado spot)',
    ultima_publicacion: j?.data?.attributes?.['last-update'] ?? null,
    ahora: { pvpc: actual(pvpc), spot: spotActual },
    hoy: resumen(hoy), manana: resumen(manana),
  };
  const changed = writeIfDataChanged('precio.json', out);
  console.log(`[precio] ok · ahora ${out.ahora.pvpc?.v} €/kWh · hoy media ${out.hoy?.media} · mañana ${out.manana ? 'publicado' : 'aún no'}${changed ? '' : ' · sin cambios'}`);
  return { out, changed };
}

// ---------- principal ----------
async function main() {
  fs.mkdirSync(DATA, { recursive: true });
  const res = await Promise.allSettled([luz(), fuego(), tierra(), aire(), precio()]);
  const estado = readJSON('estado.json', {});
  const ahoraISO = new Date().toISOString();
  let estadoModificado = false;
  ['luz', 'fuego', 'tierra', 'aire', 'precio'].forEach((k, i) => {
    if (res[i].status === 'fulfilled') {
      const changed = Boolean(res[i].value?.changed);
      if (!estado[k] || !estado[k].ok || changed) {
        estado[k] = { ok: true, t: ahoraISO };
        estadoModificado = true;
      }
    } else {
      estado[k] = {
        ok: false, t: ahoraISO,
        error: String(res[i].reason?.message ?? res[i].reason).slice(0, 300),
        ultimo_ok: estado[k]?.ok ? estado[k].t : estado[k]?.ultimo_ok ?? null,
      };
      estadoModificado = true;
      console.error(`[${k}] ERROR: ${res[i].reason?.message ?? res[i].reason}`);
    }
  });
  if (estadoModificado) writeJSON('estado.json', estado);
  if (res.every(r => r.status === 'rejected')) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
