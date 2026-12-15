// Pulso · agua. Procesa la BD-Embalses del MITECO (exportada a CSV con mdb-export) y genera data/agua.json.
// Uso: node scripts/agua.mjs /ruta/embalses.csv [ruta/salida.json]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------- CSV (mdb-export: comas, comillas dobles, decimales con coma) ----------
export function* filasCSV(txt) {
  const len = txt.length;
  let i = 0;
  while (i < len) {
    const nl = txt.indexOf('\n', i);
    const lineEnd = nl === -1 ? len : nl;
    const qIdx = txt.indexOf('"', i);
    if (qIdx === -1 || qIdx > lineEnd) {
      const line = (lineEnd > i && txt.charCodeAt(lineEnd - 1) === 13)
        ? txt.slice(i, lineEnd - 1)
        : txt.slice(i, lineEnd);
      if (line.length > 0) yield line.split(',');
      i = nl === -1 ? len : nl + 1;
      continue;
    }
    const fila = [];
    while (true) {
      if (i < len && txt.charCodeAt(i) === 34) {
        i++;
        let campo = '';
        while (i < len) {
          const q = txt.indexOf('"', i);
          if (q === -1) { campo += txt.slice(i); i = len; break; }
          campo += txt.slice(i, q);
          if (q + 1 < len && txt.charCodeAt(q + 1) === 34) {
            campo += '"';
            i = q + 2;
          } else {
            i = q + 1;
            break;
          }
        }
        fila.push(campo);
        if (i < len && txt.charCodeAt(i) === 44) { i++; continue; }
        if (i < len && txt.charCodeAt(i) === 13) i++;
        if (i < len && txt.charCodeAt(i) === 10) i++;
        break;
      } else {
        const c = txt.indexOf(',', i);
        const n = txt.indexOf('\n', i);
        if (c !== -1 && (n === -1 || c < n)) {
          fila.push(txt.slice(i, c));
          i = c + 1;
        } else {
          const end = n === -1 ? len : n;
          const seg = (end > i && txt.charCodeAt(end - 1) === 13) ? txt.slice(i, end - 1) : txt.slice(i, end);
          fila.push(seg);
          i = n === -1 ? len : n + 1;
          break;
        }
      }
    }
    if (fila.length > 1 || fila[0] !== '') yield fila;
  }
}

const num = s => {
  s = String(s).trim();
  if (!s) return NaN;
  if (s.includes(',')) return Number((s.includes('.') ? s.replace(/\./g, '') : s).replace(',', '.'));
  return Number(s);
};

export function fecha(s) { // admite YYYY-MM-DD, DD/MM/YYYY (o primer número > 12) y MM/DD/YY (mdb-export)
  s = String(s).trim();
  let m;
  if ((m = s.match(/^(\d{4})-(\d{2})-(\d{2})/))) return `${m[1]}-${m[2]}-${m[3]}`;
  if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/))) {
    const a = Number(m[1]), b = Number(m[2]);
    const ddmmyyyy = m[3].length === 4 || a > 12;
    const mm = ddmmyyyy ? m[2] : m[1];
    const dd = ddmmyyyy ? m[1] : m[2];
    const y = m[3].length === 2 ? (Number(m[3]) > 80 ? '19' : '20') + m[3] : m[3];
    return `${y}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}`;
  }
  return null;
}

export function procesarCSV(csvPath, outPath = path.join(ROOT, 'data', 'agua.json')) {
  const txt = fs.readFileSync(csvPath, 'utf8');
  const it = filasCSV(txt);
  const first = it.next().value;
  if (!first) throw new Error('El CSV está vacío');
  const cab = first.map(x => x.toLowerCase());
  const col = (res, def) => { for (const re of res) { const i = cab.findIndex(c => re.test(c)); if (i >= 0) return i; } return def; };
  const iAmb = col([/mbito/, /cuenca/, /demarc/], 0), iEmb = col([/embalse/], 1), iFec = col([/fecha/], 2),
    iCap = col([/capacidad/, /total/], 3), iAct = col([/actual/, /reserva/, /volumen/], 4), iEle = col([/el[eé]ctric/], 5);
  console.log(`[agua] columnas: ${cab.join(' | ')} → ámbito=${iAmb} embalse=${iEmb} fecha=${iFec} cap=${iCap} act=${iAct} eléctrico=${iEle}`);

  // "Barca, La" -> "La Barca"; "Miño - Sil" -> "Miño-Sil" (memoizado por nombre único)
  const nomCache = new Map();
  const nombre = raw => {
    const s = raw.trim();
    let v = nomCache.get(s);
    if (v === undefined) {
      v = s.replace(/^(.+?),\s*(La|El|Los|Las|O|A|Os|As)$/i, '$2 $1').replace(/\s+-\s+/g, '-').replace(/\s+/g, ' ').trim();
      nomCache.set(s, v);
    }
    return v;
  };

  // Pre-agregación en una única pasada sobre el CSV
  const agg = new Map(); // fecha -> { total: {cap, act}, hidro: {cap, act}, amb: Map<nombre, {cap, act}>, rows: [] }
  let totalRegistros = 0;
  for (const f of it) {
    if (f.length < 5) continue;
    const fe = fecha(f[iFec]);
    const cap = num(f[iCap]), act = num(f[iAct]);
    if (!fe || !Number.isFinite(cap) || !Number.isFinite(act) || cap <= 0) continue;
    const amb = nombre(f[iAmb]), emb = nombre(f[iEmb]);
    const ele = /^(1|-1|true|s)/i.test(String(f[iEle] ?? '').trim());
    totalRegistros++;

    let day = agg.get(fe);
    if (!day) {
      day = { total: { cap: 0, act: 0 }, hidro: { cap: 0, act: 0 }, amb: new Map(), rows: [] };
      agg.set(fe, day);
    }
    day.total.cap += cap; day.total.act += act;
    if (ele) { day.hidro.cap += cap; day.hidro.act += act; }
    let aSum = day.amb.get(amb);
    if (!aSum) { aSum = { cap: 0, act: 0 }; day.amb.set(amb, aSum); }
    aSum.cap += cap; aSum.act += act;
    day.rows.push({ amb, emb, cap, act, ele });
  }
  if (!totalRegistros) throw new Error('El CSV no tiene registros válidos');

  const fechas = [...agg.keys()].sort();
  const fechasMs = fechas.map(f => Date.parse(f));
  const ultima = fechas.at(-1);
  console.log(`[agua] ${totalRegistros} registros · ${fechas.length} semanas · última ${ultima}`);

  const pct = s => s && s.cap ? Math.round(1000 * s.act / s.cap) / 10 : null;
  const fechaCercana = (objetivo, max = 5) => {
    const target = Date.parse(objetivo), maxMs = max * 86400e3;
    let lo = 0, hi = fechasMs.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (fechasMs[mid] < target) lo = mid + 1; else hi = mid;
    }
    let bestIdx = -1, bestD = Infinity;
    if (lo > 0) {
      const d = target - fechasMs[lo - 1];
      if (d <= maxMs) { bestD = d; bestIdx = lo - 1; }
    }
    if (lo < fechasMs.length) {
      const d = fechasMs[lo] - target;
      if (d <= maxMs && d < bestD) { bestD = d; bestIdx = lo; }
    }
    return bestIdx >= 0 ? fechas[bestIdx] : null;
  };
  const restaAños = (f, n) => `${Number(f.slice(0, 4)) - n}${f.slice(4)}`;
  const restaDias = (f, n) => new Date(Date.parse(f) - n * 86400e3).toISOString().slice(0, 10);

  const sumTotal = f => agg.get(f)?.total ?? null;
  const sumHidro = f => agg.get(f)?.hidro ?? null;
  const sumAmb = ambNombre => f => agg.get(f)?.amb.get(ambNombre) ?? { cap: 0, act: 0 };

  function pctEn(f, getter) { return f ? pct(getter(f)) : null; }
  function media10(f, getter) {
    const vals = [];
    for (let n = 1; n <= 10; n++) {
      const v = pctEn(fechaCercana(restaAños(f, n)), getter);
      if (v != null) vals.push(v);
    }
    return vals.length >= 5 ? Math.round(10 * vals.reduce((a, b) => a + b, 0) / vals.length) / 10 : null;
  }

  const actuales = agg.get(ultima).rows;
  const fSemana = fechaCercana(restaDias(ultima, 7), 3);
  const fAño = fechaCercana(restaAños(ultima, 1));

  function resumen(getter) {
    const s = getter(ultima), p = pct(s);
    const sem = fSemana ? getter(fSemana) : null;
    return {
      capacidad: Math.round(s.cap), actual: Math.round(s.act), pct: p,
      var_semana_hm3: sem ? Math.round(s.act - sem.act) : null,
      var_semana_pts: sem ? Math.round(10 * (p - pct(sem))) / 10 : null,
      pct_hace_1_año: pctEn(fAño, getter),
      pct_media_10: media10(ultima, getter),
    };
  }

  const total = resumen(sumTotal);
  const hidro = resumen(sumHidro);
  const ambitos = [...agg.get(ultima).amb.keys()]
    .map(nom => ({ nombre: nom, ...resumen(sumAmb(nom)) }))
    .sort((a, b) => b.capacidad - a.capacidad);

  // Serie de 52 semanas: este año, año anterior y media de 10 años
  const ultimas = fechas.slice(-53);
  const serie = ultimas.map(f => ({
    f, pct: pctEn(f, sumTotal), anterior: pctEn(fechaCercana(restaAños(f, 1)), sumTotal), media10: media10(f, sumTotal),
  }));

  // Embalses actuales
  const embalses = actuales.map(r => ({
    nombre: r.emb, ambito: r.amb, capacidad: Math.round(r.cap * 10) / 10, actual: Math.round(r.act * 10) / 10,
    pct: Math.round(1000 * r.act / r.cap) / 10, electrico: r.ele,
  })).sort((a, b) => a.ambito.localeCompare(b.ambito, 'es') || b.capacidad - a.capacidad);

  const out = {
    actualizado: new Date().toISOString(),
    fuente: 'MITECO · Boletín Hidrológico (BD-Embalses)',
    ambito: 'Embalses peninsulares de más de 5 hm³',
    fecha: ultima,
    total, hidro, ambitos, serie, embalses,
  };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(out) + '\n');
  console.log(`[agua] ok · ${ultima} · total ${total.pct}% (media 10 años ${total.pct_media_10}%) · hidroeléctricos ${hidro.pct}% · ${ambitos.length} ámbitos · ${embalses.length} embalses`);
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const csvPath = process.argv[2];
  if (!csvPath) throw new Error('Falta la ruta del CSV');
  procesarCSV(csvPath, process.argv[3]);
}
