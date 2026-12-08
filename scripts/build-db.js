#!/usr/bin/env node
/* Construit la base d'itinéraires précalculée (data/*.json) pour les zones favorites.
   Lancé chaque semaine par GitHub Actions (.github/workflows/build-db.yml), ou à la main :
     node scripts/build-db.js            (toutes les zones)
     node scripts/build-db.js grenoble   (une zone)
   Sources : OpenStreetMap (Overpass), Département de l'Isère (PDESI Trail),
   Geotrek (Écrins, Haut-Jura), Département de l'Ain (PDIPR). Altitude : IGN RGE ALTI. */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const C = require('../core.js');

const ZONES = [
  { key: 'grenoble', name: 'Grenoble — Vercors, Chartreuse, Belledonne', lat: 45.18, lon: 5.76, r: 55 },
  { key: 'chambery', name: 'Chambéry — Bauges, Chartreuse nord, Épine', lat: 45.57, lon: 5.92, r: 45 },
  { key: 'hautjura', name: 'Haut-Jura — Les Rousses, Longchaumois', lat: 46.47, lon: 6.0, r: 40 },
];
const DATA = path.join(__dirname, '..', 'data');
const UA = 'TrouveTonTrail/1.0 (https://github.com/kiruka-tech/trail; construction hebdomadaire)';
const STEP = 50;          // pas du profil altimétrique (m)
const SIMPLIFY_TOL = 6;   // tolérance de simplification (m)
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function getJSON(url, opts = {}, tries = 4, timeoutMs = 240000) {
  let err;
  for (let i = 0; i < tries; i++) {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(url, { ...opts, headers: { 'User-Agent': UA, ...(opts.headers || {}) }, signal: ctrl.signal });
      const txt = await r.text();
      if (r.ok && /^\s*[\[{]/.test(txt)) return JSON.parse(txt);
      err = new Error(`HTTP ${r.status} ${txt.slice(0, 120).replace(/\s+/g, ' ')}`);
    } catch (e) { err = e; } finally { clearTimeout(t); }
    log(`  essai ${i + 1}/${tries} échoué : ${err.message}`);
    await sleep(15000 * (i + 1));
  }
  throw err;
}

// ---------------------------------------------------------------- sources
async function fetchOSM(z) {
  const q = C.overpassQuery(z.lat, z.lon, z.r, z.r + 15);
  const endpoints = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];
  let err;
  for (const ep of endpoints) {
    try {
      const data = await getJSON(ep, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }, 3, 300000);
      return C.routesFromOverpass(data);
    } catch (e) { err = e; log(`  Overpass ${ep} indisponible`); }
  }
  throw err;
}
let pdesiCache = null;
async function fetchPDESI() {
  if (!pdesiCache) pdesiCache = C.routesFromPDESI(await getJSON('https://opendata.isere.fr/api/explore/v2.1/catalog/datasets/pdesi_trail/records?limit=100'));
  return pdesiCache;
}
function zoneBBox(z, extraKm = 0) {
  const pad = (z.r + extraKm) / 111, padLon = pad / Math.cos(z.lat * Math.PI / 180);
  return [z.lon - padLon, z.lat - pad, z.lon + padLon, z.lat + pad];
}
const inter = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
const valid = b => b[0] < b[2] && b[1] < b[3];
async function fetchGeotrek(z) {
  const out = [];
  for (const inst of C.GEOTREK) {
    const ib = inter(zoneBBox(z), inst.bbox); if (!valid(ib)) continue;
    let url = `${inst.api}/trek/?in_bbox=${ib.map(v => v.toFixed(4)).join(',')}&practices=${inst.practices}&language=fr&page_size=100&fields=${C.GEOTREK_FIELDS}`;
    const list = [];
    for (let i = 0; url && i < 30; i++) { const j = await getJSON(url); list.push(...j.results); url = j.next; }
    const r = C.routesFromGeotrek(inst, list); log(`  Geotrek ${inst.key} : ${r.length}`); out.push(...r);
  }
  return out;
}
async function fetchAin(z) {
  const ib = inter(zoneBBox(z), C.AIN.bbox); if (!valid(ib)) return [];
  const feats = [];
  for (let off = 0; off < 5000; off += 1000) {
    const u = `${C.AIN.url}?where=1%3D1&geometry=${ib.join(',')}&geometryType=esriGeometryEnvelope&inSR=4326&spatialRel=esriSpatialRelIntersects&outFields=*&outSR=4326&f=geojson&resultRecordCount=1000&resultOffset=${off}`;
    const j = await getJSON(u); feats.push(...(j.features || []));
    if (!j.features || j.features.length < 1000) break;
  }
  return C.routesFromAin({ features: feats });
}

// ---------------------------------------------------------------- altitude (IGN)
let lastIgn = 0;
async function ignElevations(pts) {
  const out = [];
  for (let i = 0; i < pts.length; i += 450) {
    const chunk = pts.slice(i, i + 450);
    const wait = lastIgn + 260 - Date.now(); if (wait > 0) await sleep(wait); lastIgn = Date.now();
    const j = await getJSON('https://data.geopf.fr/altimetrie/1.0/calcul/alti/rest/elevation.json', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lon: chunk.map(p => p[0].toFixed(6)).join('|'), lat: chunk.map(p => p[1].toFixed(6)).join('|'), resource: 'ign_rge_alti_wld', zonly: 'true' }),
    }, 4, 60000);
    out.push(...j.elevations.map(e => (e < -1000 ? null : Math.round(e))));
  }
  return out;
}
// hors de France (Suisse près des Rousses) le RGE ALTI renvoie -99999 → altitude manquante ; on comble par interpolation
function fillGaps(e) {
  const idx = e.map((v, i) => (v == null ? -1 : i)).filter(i => i >= 0);
  if (!idx.length) return null;
  return e.map((v, i) => { if (v != null) return v; let a = -1, b = -1; for (const k of idx) { if (k < i) a = k; else { b = k; break; } }
    if (a < 0) return e[b]; if (b < 0) return e[a]; return Math.round(e[a] + (e[b] - e[a]) * (i - a) / (b - a)); });
}

// ---------------------------------------------------------------- construction d'une zone
function nearZone(route, z) {
  const c = [z.lon, z.lat], L = route.line, step = Math.max(1, Math.floor(L.length / 200));
  for (let i = 0; i < L.length; i += step) if (C.hav(L[i], c) <= z.r * 1000) return true;
  return C.hav(L[L.length - 1], c) <= z.r * 1000;
}
async function buildZone(z) {
  log(`=== ${z.key} : ${z.name}`);
  const file = path.join(DATA, `${z.key}.json`);
  const prev = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { routes: [] };
  const prevBySource = {}, prevByKey = new Map();
  for (const r of prev.routes) { (prevBySource[r.source] ||= []).push(r); prevByKey.set(r.uid + ':' + r.h, r); }

  const sources = [['osm', () => fetchOSM(z)], ['pdesi', fetchPDESI], ['geotrek', () => fetchGeotrek(z)], ['ain', () => fetchAin(z)]];
  const fresh = []; const kept = []; const status = {};
  for (const [key, fn] of sources) {
    try { const r = (await fn()).filter(x => nearZone(x, z)); fresh.push(...r); status[key] = { ok: true, n: r.length }; log(`  ${key} : ${r.length}`); }
    catch (e) { const old = prevBySource[key] || []; kept.push(...old); status[key] = { ok: false, n: old.length, error: e.message.slice(0, 160) }; log(`  ${key} ÉCHEC (${e.message}) → ${old.length} conservés`); }
  }
  const out = []; const seen = new Set(); let ign = 0, reused = 0;
  for (const r of fresh) {
    if (seen.has(r.uid)) continue; seen.add(r.uid);
    const simple = C.simplify(r.line, SIMPLIFY_TOL);
    const poly = C.encodePolyline(simple);
    const h = crypto.createHash('sha1').update(poly).digest('hex').slice(0, 10);
    const len = Math.round(C.lineLen(C.decodePolyline(poly)));
    let prof, old = prevByKey.get(r.uid + ':' + h);
    if (old?.prof) { prof = old.prof; reused++; }
    else if (r.line.filter(p => p[2] != null).length > r.line.length * 0.9) prof = fillGaps(C.samplesEvery(r.line, STEP).map(p => (p[2] != null && !isNaN(p[2]) ? Math.round(p[2]) : null)));
    else {
      try { prof = fillGaps(await ignElevations(C.samplesEvery(C.decodePolyline(poly), STEP))); ign++; }
      catch (e) { log(`  altitude impossible pour ${r.uid} : ${e.message}`); prof = null; }
    }
    const { up, down } = prof ? C.dplusOf(prof) : { up: null, down: null };
    const { line, ...rest } = r;
    out.push({ ...rest, poly, h, len, prof, up: up != null ? Math.round(up) : null, down: down != null ? Math.round(down) : null,
      maxAlt: prof ? Math.max(...prof) : null, minAlt: prof ? Math.min(...prof) : null });
  }
  for (const r of kept) if (!seen.has(r.uid)) { seen.add(r.uid); out.push(r); }
  out.sort((a, b) => a.uid.localeCompare(b.uid));
  const builtAt = new Date().toISOString();
  fs.writeFileSync(file, JSON.stringify({ zone: z.key, builtAt, routes: out }));
  log(`  → ${out.length} itinéraires (${ign} profils IGN calculés, ${reused} réutilisés), ${(fs.statSync(file).size / 1e6).toFixed(2)} Mo`);
  return { ...z, file: `data/${z.key}.json`, builtAt, count: out.length, sources: status };
}

(async () => {
  fs.mkdirSync(DATA, { recursive: true });
  const only = process.argv[2];
  const idxFile = path.join(DATA, 'index.json');
  const idx = fs.existsSync(idxFile) ? JSON.parse(fs.readFileSync(idxFile, 'utf8')) : { zones: [] };
  for (const z of ZONES) {
    if (only && z.key !== only) continue;
    const info = await buildZone(z);
    idx.zones = idx.zones.filter(x => x.key !== z.key).concat(info);
  }
  idx.zones.sort((a, b) => ZONES.findIndex(z => z.key === a.key) - ZONES.findIndex(z => z.key === b.key));
  idx.builtAt = new Date().toISOString();
  fs.writeFileSync(idxFile, JSON.stringify(idx, null, 1));
  log('Terminé.');
})().catch(e => { console.error(e); process.exit(1); });
