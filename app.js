/* Balise — application web (PWA) sans serveur.
   1. Base précalculée (data/*.json, reconstruite chaque semaine par GitHub Actions)
      pour les zones favorites : chargement quasi instantané, D+ et profils déjà calculés.
   2. Hors de ces zones : interrogation directe des sources ouvertes.
   Fonctions géométriques et normalisation des sources : core.js */
'use strict';

const CFG = {
  overpass: ['https://overpass-api.de/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass.private.coffee/api/interpreter'],
  ign: 'https://data.geopf.fr',
  pdesi: 'https://opendata.isere.fr/api/explore/v2.1/catalog/datasets/pdesi_trail/records?limit=100',
  tolerance: 0.20,
  maxElevationCandidates: 30,
  maxResults: 15,
  maplibre: 'https://cdn.jsdelivr.net/npm/maplibre-gl@4.7.1/dist/maplibre-gl',
};
const FAVORITES = [
  { label: 'Saint-Martin-d’Hères', lat: 45.1675, lon: 5.7650 },
  { label: 'Grenoble', lat: 45.1885, lon: 5.7245 },
  { label: 'Chambéry', lat: 45.5646, lon: 5.9178 },
  { label: 'Longchaumois', lat: 46.4625, lon: 5.9306 },
  { label: 'Les Rousses', lat: 46.4846, lon: 6.0636 },
];

const S = { origin: null, answers: {}, results: [], gen: 0, map: null, map3d: null, settings: loadSettings() };
function loadSettings() {
  const def = { pace: 400, refDplus: 29, osm: true, pdesi: true, geotrek: true, ain: true };
  try { return Object.assign(def, JSON.parse(localStorage.getItem('tt-settings') || '{}')); } catch { return def; }
}
function saveSettings() { try { localStorage.setItem('tt-settings', JSON.stringify(S.settings)); } catch {} }

// ---------------------------------------------------------------- utils
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function fmtDur(min) { min = Math.round(min); const h = Math.floor(min / 60), m = min % 60; return h ? `${h} h ${String(m).padStart(2, '0')}` : `${m} min`; }
function fmtKm(m) { return (m / 1000).toFixed(m < 10000 ? 1 : 0).replace('.', ',') + ' km'; }
function fmtPace(sec) { return `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`; }
function parsePace(s) { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s).trim()); return m ? (+m[1]) * 60 + (+m[2]) : null; }
function yearsSince(iso) { return iso ? (Date.now() - new Date(iso).getTime()) / (365.25 * 864e5) : null; }
function makeThrottle(minIntervalMs) {
  let last = 0, chain = Promise.resolve();
  return fn => { const p = chain.then(async () => { const w = last + minIntervalMs - Date.now(); if (w > 0) await sleep(w); last = Date.now(); }); chain = p.catch(() => {}); return p.then(fn); };
}
const ignThrottle = makeThrottle(260);
async function fetchJSON(url, opts = {}, timeoutMs = 30000) {
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try { const r = await fetch(url, { ...opts, signal: ctrl.signal }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return await r.json(); }
  finally { clearTimeout(t); }
}
function loadScript(src) { return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = rej; document.head.appendChild(s); }); }
function loadCSS(href) { const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href; document.head.appendChild(l); }

// ---------------------------------------------------------------- cache (IndexedDB)
const cache = (() => {
  let dbp;
  const db = () => dbp ||= new Promise((res, rej) => { const r = indexedDB.open('trouve-ton-trail', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const tx = async (mode, fn) => { const d = await db(); return new Promise((res, rej) => { const t = d.transaction('kv', mode); const req = fn(t.objectStore('kv')); t.oncomplete = () => res(req?.result); t.onerror = () => rej(t.error); }); };
  return {
    async get(k, maxAgeMs) { try { const v = await tx('readonly', s => s.get(k)); return v && Date.now() - v.t < maxAgeMs ? v.d : null; } catch { return null; } },
    async set(k, d) { try { await tx('readwrite', s => s.put({ t: Date.now(), d }, k)); } catch {} },
    async clear() { try { await tx('readwrite', s => s.clear()); } catch {} },
  };
})();
const DAY = 864e5;
function progress(text) { const p = $('#progress'); if (text == null) { p.hidden = true; return; } p.hidden = false; $('#progressText').textContent = text; }

// ================================================================ BASE PRÉCALCULÉE
async function dbIndex() {
  try { const j = await fetchJSON('data/index.json', { cache: 'no-cache' }, 8000); await cache.set('db-index', j); return j; }
  catch { return await cache.get('db-index', 365 * DAY); }
}
async function dbZone(z) {
  const key = `db-zone:${z.key}`;
  const c = await cache.get(key, 365 * DAY);
  if (c && c.builtAt === z.builtAt) return c;
  try { const j = await fetchJSON(z.file + '?v=' + encodeURIComponent(z.builtAt), {}, 60000); await cache.set(key, j); return j; }
  catch { return c; }
}
// renvoie { routes, covered } : covered = le cercle de recherche est entièrement dans une zone de la base
async function sourceDB(origin, radiusKm) {
  const idx = await dbIndex(); if (!idx?.zones?.length) return { routes: [], covered: false, zones: [] };
  const o = [origin.lon, origin.lat];
  const zs = idx.zones.filter(z => hav(o, [z.lon, z.lat]) <= (z.r + radiusKm) * 1000);
  // couvert si le point de départ est bien à l'intérieur d'une zone (au moins 15 km du bord)
  const covered = idx.zones.some(z => hav(o, [z.lon, z.lat]) <= (z.r - 15) * 1000);
  const routes = [];
  for (const z of zs) {
    progress(`Chargement de la base « ${z.name} »…`);
    const d = await dbZone(z); if (!d) continue;
    for (const r of d.routes) routes.push({ ...r, fromDB: true });
  }
  return { routes, covered, zones: zs };
}
function routeLine(r) { return r.line ||= decodePolyline(r.poly); }

// ================================================================ SOURCES EN DIRECT (hors zones)
async function overpass(query, gen) {
  let lastErr;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      if (gen !== S.gen) throw new Error('annulé');
      const r = await fetch(CFG.overpass[attempt % CFG.overpass.length], { method: 'POST', body: 'data=' + encodeURIComponent(query), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
      const txt = await r.text();
      if (r.ok && txt.trim().startsWith('{')) return JSON.parse(txt);
      lastErr = new Error(`Overpass ${r.status}`);
    } catch (e) { lastErr = e; }
    progress(`OpenStreetMap est chargé, nouvel essai (${attempt + 2}/5)…`);
    await sleep(2500 * (attempt + 1));
  }
  throw lastErr;
}
async function liveOSM(o, radiusKm, extraKm, gen) {
  const lat = Math.round(o.lat * 20) / 20, lon = Math.round(o.lon * 20) / 20;
  radiusKm = Math.min(50, radiusKm) + 4; extraKm = Math.ceil(extraKm / 5) * 5;
  const key = `osm:${lat},${lon}:${radiusKm}:${extraKm}`;
  let data = await cache.get(key, 3 * DAY);
  if (!data) { progress('Interrogation d’OpenStreetMap (30 à 60 s)…'); data = await overpass(overpassQuery(lat, lon, radiusKm, radiusKm + extraKm), gen); await cache.set(key, data); }
  return routesFromOverpass(data);
}
async function livePDESI() {
  let data = await cache.get('pdesi', 14 * DAY);
  if (!data) { data = await fetchJSON(CFG.pdesi); await cache.set('pdesi', data); }
  return routesFromPDESI(data);
}
function bboxAround(o, km) { const pad = km / 111, padLon = pad / Math.cos(o.lat * Math.PI / 180); return [o.lon - padLon, o.lat - pad, o.lon + padLon, o.lat + pad]; }
async function liveGeotrek(o, radiusKm) {
  const bb = bboxAround(o, radiusKm), out = [];
  for (const inst of GEOTREK) {
    const ib = [Math.max(bb[0], inst.bbox[0]), Math.max(bb[1], inst.bbox[1]), Math.min(bb[2], inst.bbox[2]), Math.min(bb[3], inst.bbox[3])];
    if (ib[0] >= ib[2] || ib[1] >= ib[3]) continue;
    const key = `gt:${inst.key}:${ib.map(v => v.toFixed(2)).join(',')}`;
    let list = await cache.get(key, 3 * DAY);
    if (!list) {
      list = []; let url = `${inst.api}/trek/?in_bbox=${ib.map(v => v.toFixed(4)).join(',')}&practices=${inst.practices}&language=fr&page_size=100&fields=${GEOTREK_FIELDS}`;
      for (let i = 0; url && i < 8; i++) { const j = await fetchJSON(url); list.push(...j.results); url = j.next; }
      await cache.set(key, list);
    }
    out.push(...routesFromGeotrek(inst, list));
  }
  return out;
}
async function liveAin(o, radiusKm) {
  const bb = bboxAround(o, radiusKm), ib = [Math.max(bb[0], AIN.bbox[0]), Math.max(bb[1], AIN.bbox[1]), Math.min(bb[2], AIN.bbox[2]), Math.min(bb[3], AIN.bbox[3])];
  if (ib[0] >= ib[2] || ib[1] >= ib[3]) return [];
  const key = `ain:${ib.map(v => v.toFixed(2)).join(',')}`;
  let fc = await cache.get(key, 7 * DAY);
  if (!fc) { fc = await fetchJSON(`${AIN.url}?where=1%3D1&geometry=${ib.join(',')}&geometryType=esriGeometryEnvelope&inSR=4326&spatialRel=esriSpatialRelIntersects&outFields=*&outSR=4326&f=geojson&resultRecordCount=1000`); await cache.set(key, fc); }
  return routesFromAin(fc);
}

// ================================================================ IGN
async function geocode(q) {
  const j = await fetchJSON(`${CFG.ign}/geocodage/search?q=${encodeURIComponent(q)}&limit=6`);
  return (j.features || []).map(f => ({ lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1], label: f.properties.label + (f.properties.context ? ` (${f.properties.context.split(',')[0]})` : '') }));
}
async function reverseLabel(lat, lon) { try { const j = await fetchJSON(`${CFG.ign}/geocodage/reverse?lon=${lon}&lat=${lat}&limit=1`); return j.features?.[0]?.properties?.city || j.features?.[0]?.properties?.label; } catch { return null; } }
async function isochrone(o, minutes) {
  const key = `iso:${o.lat.toFixed(3)},${o.lon.toFixed(3)}:${minutes}`;
  let g = await cache.get(key, 30 * DAY);
  if (!g) { const j = await ignThrottle(() => fetchJSON(`${CFG.ign}/navigation/isochrone?resource=bdtopo-valhalla&point=${o.lon},${o.lat}&costValue=${minutes * 60}&costType=time&timeUnit=second&profile=car&direction=departure&geometryFormat=geojson`, {}, 40000)); g = j.geometry; await cache.set(key, g); }
  return g;
}
function pointInGeom(pt, g) {
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
  const inRing = (p, ring) => { let c = false; for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) { const a = ring[i], b = ring[j]; if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c; };
  return polys.some(poly => inRing(pt, poly[0]) && !poly.slice(1).some(h => inRing(pt, h)));
}
async function driveRoute(o, dest) {
  const key = `rt:${o.lat.toFixed(3)},${o.lon.toFixed(3)}>${dest[1].toFixed(4)},${dest[0].toFixed(4)}`;
  let r = await cache.get(key, 30 * DAY);
  if (!r) {
    const j = await ignThrottle(() => fetchJSON(`${CFG.ign}/navigation/itineraire?resource=bdtopo-osrm&start=${o.lon},${o.lat}&end=${dest[0]},${dest[1]}&profile=car&optimization=fastest&timeUnit=minute&distanceUnit=kilometer&getSteps=false&geometryFormat=geojson`));
    const coords = j.geometry?.coordinates || [];
    r = { min: j.duration, coords, endGap: coords.length ? hav(coords[coords.length - 1], dest) : null }; await cache.set(key, r);
  }
  return r;
}
async function ignElevations(pts) {
  const out = [];
  for (let i = 0; i < pts.length; i += 450) {
    const chunk = pts.slice(i, i + 450);
    const j = await ignThrottle(() => fetchJSON(`${CFG.ign}/altimetrie/1.0/calcul/alti/rest/elevation.json`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lon: chunk.map(p => p[0].toFixed(6)).join('|'), lat: chunk.map(p => p[1].toFixed(6)).join('|'), resource: 'ign_rge_alti_wld', zonly: 'true' }) }));
    out.push(...j.elevations.map(e => (e < -1000 ? null : e)));
  }
  return out;
}

// ================================================================ PARCOURS
function nearestIndex(line, p) { let bi = 0, bd = Infinity; for (let i = 0; i < line.length; i++) { const d = hav(line[i], p); if (d < bd) { bd = d; bi = i; } } return { i: bi, d: bd }; }
function cutAt(line, meters) {
  const out = [line[0]]; let acc = 0;
  for (let i = 1; i < line.length; i++) {
    const d = hav(line[i - 1], line[i]);
    if (acc + d >= meters) { const f = (meters - acc) / d, a = line[i - 1], b = line[i]; out.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]); return out; }
    acc += d; out.push(line[i]);
  }
  return out;
}
/* Parcours à courir : géométrie + « plages » le long de la ligne d'origine (pour lire le profil précalculé).
   Boucle : départ naturel (voiture) ou point le plus proche (à pied).
   Linéaire : aller-retour depuis l'extrémité la plus proche (ou le milieu à pied), demi-tour à mi-distance visée. */
function buildCourse(route, ans, targetKm) {
  const o = [S.origin.lon, S.origin.lat];
  const line = routeLine(route), cd = cumDist(line), L = cd[cd.length - 1];
  if (route.isLoop) {
    if (ans.shape === 'oab') return null;
    let l = line, startDist = hav(line[0], o), ranges = [[0, L]];
    if (ans.access === 'foot') {
      const { i, d } = nearestIndex(line, o);
      if (d < startDist && i > 0) { l = line.slice(i).concat(line.slice(1, i + 1)); startDist = d; ranges = [[cd[i], L], [0, cd[i]]]; }
    }
    return { kind: 'loop', out: l, oneWay: l, lengthM: L, startDist, truncated: false, ranges };
  }
  if (ans.shape === 'loop') return null;
  const dA = hav(line[0], o), dB = hav(line[line.length - 1], o);
  let dir, startDist, a0, sign;
  if (dA <= dB) { dir = line; startDist = dA; a0 = 0; sign = 1; } else { dir = line.slice().reverse(); startDist = dB; a0 = L; sign = -1; }
  if (ans.access === 'foot') {
    const { i, d } = nearestIndex(line, o);
    if (d + 300 < startDist) {
      const before = line.slice(0, i + 1).reverse(), after = line.slice(i);
      if (L - cd[i] >= cd[i]) { dir = after; sign = 1; } else { dir = before; sign = -1; }
      a0 = cd[i]; startDist = d;
    }
  }
  const dirLen = lineLen(dir), half = targetKm * 1000 / 2;
  const oneWay = dirLen > half * 1.05 ? cutAt(dir, half) : dir;
  const ow = lineLen(oneWay);
  return { kind: 'oab', oneWay, out: oneWay.concat(oneWay.slice(0, -1).reverse()), lengthM: 2 * ow, startDist, truncated: oneWay !== dir, turnAt: ow, ranges: [[a0, a0 + sign * ow]] };
}
// profil (aller) du parcours : [{d, e, lon, lat}] tous les ~50 m
function courseProfile(route, course) {
  const line = routeLine(route), cd = cumDist(line), L = cd[cd.length - 1];
  const pointAt = s => { s = Math.max(0, Math.min(L, s)); let lo = 0, hi = cd.length - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cd[m] < s) lo = m; else hi = m; }
    const f = cd[hi] > cd[lo] ? (s - cd[lo]) / (cd[hi] - cd[lo]) : 0, a = line[lo], b = line[hi]; return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]; };
  const prof = route.prof, eleAt = s => { if (!prof?.length) return null; const x = (s / L) * (prof.length - 1), i = Math.floor(x), f = x - i; const a = prof[Math.min(i, prof.length - 1)], b = prof[Math.min(i + 1, prof.length - 1)]; return a == null || b == null ? (a ?? b) : a + (b - a) * f; };
  const out = []; let acc = 0;
  for (const [a, b] of course.ranges) {
    const len = Math.abs(b - a), n = Math.max(2, Math.round(len / 50) + 1);
    for (let k = 0; k < n; k++) { if (out.length && k === 0) continue; const s = a + (b - a) * k / (n - 1), p = pointAt(s);
      out.push({ d: acc + len * k / (n - 1), e: eleAt(s), lon: p[0], lat: p[1] }); }
    acc += len;
  }
  return out;
}
function estTimeMin(km, dplus, terrain) {
  const st = S.settings, paceKE = st.pace / (1 + st.refDplus / 100);
  let sec = paceKE * (km + dplus / 100); if (terrain === 'tech') sec *= 1.08; return sec / 60;
}

// ================================================================ RECHERCHE
async function runSearch() {
  const gen = ++S.gen, ans = S.answers, st = S.settings;
  showScreen('results'); $('#results').innerHTML = ''; $('#resultsSummary').textContent = ''; renderSeeAlso();
  const radiusKm = ans.access === 'car' ? Math.min(70, ans.driveMax) : ans.walkMax;
  const targetKm = ans.goal === 'dist' ? ans.dist : (ans.time * 60 / st.pace);
  const tol = CFG.tolerance, notes = [];
  const t0 = performance.now();

  progress('Recherche des parcours…');
  let iso = null;
  const isoJob = ans.access === 'car' ? isochrone(S.origin, ans.driveMax).then(g => { iso = g; }).catch(() => notes.push('Zone de trajet indisponible : filtre sur la distance seulement.')) : null;
  const db = await sourceDB(S.origin, radiusKm).catch(() => ({ routes: [], covered: false, zones: [] }));
  let all = db.routes.filter(r => st[r.source] !== false);
  if (!db.covered) {
    const jobs = [];
    if (st.osm) jobs.push(liveOSM(S.origin, radiusKm, targetKm / 2 + 2, gen).catch(e => { notes.push('OpenStreetMap indisponible pour le moment (' + e.message + ').'); return []; }));
    if (st.pdesi) jobs.push(livePDESI().catch(() => []));
    if (st.geotrek) jobs.push(liveGeotrek(S.origin, radiusKm).catch(() => []));
    if (st.ain) jobs.push(liveAin(S.origin, radiusKm).catch(() => []));
    const live = (await Promise.all(jobs)).flat();
    const have = new Set(all.map(r => r.uid));
    all = all.concat(live.filter(r => !have.has(r.uid)));
  }
  if (isoJob) await isoJob;
  if (gen !== S.gen) return;

  progress(`${all.length} itinéraires, filtrage…`);
  let cands = []; const seen = new Set();
  for (const r of all) {
    if (seen.has(r.uid)) continue; seen.add(r.uid);
    const c = buildCourse(r, ans, targetKm);
    if (!c || c.startDist > radiusKm * 1000) continue;
    const km = c.lengthM / 1000;
    if (ans.goal === 'dist' && Math.abs(km - ans.dist) > ans.dist * tol) continue;
    const dGuess = r.up != null && c.kind === 'loop' ? r.up : r.knownDplus && c.kind === 'loop' ? r.knownDplus : km * st.refDplus;
    const tGuess = estTimeMin(km, dGuess);
    if (ans.goal === 'time' && Math.abs(tGuess - ans.time) > ans.time * 0.45) continue;
    const startPt = c.out[0];
    if (iso && !pointInGeom(startPt, iso)) continue;
    cands.push({ route: r, course: c, km, startPt, prelim: Math.abs((ans.goal === 'dist' ? km / ans.dist : tGuess / ans.time) - 1) });
  }
  cands.sort((a, b) => a.prelim - b.prelim);
  cands = cands.slice(0, CFG.maxElevationCandidates);

  // profils : précalculés (base / Geotrek 3D) ou IGN à la volée
  let done = 0;
  await Promise.all(cands.map(async c => {
    try {
      if (!c.route.prof && routeLine(c.route).every(p => p[2] != null)) c.route.prof = samplesEvery(routeLine(c.route), 50).map(p => p[2]);
      const prof = courseProfile(c.route, c.course);
      if (prof.some(p => p.e == null)) { const e = await ignElevations(prof.map(p => [p.lon, p.lat])); prof.forEach((p, i) => p.e = e[i]); }
      c.profileOneWay = prof;
      const eles = prof.map(p => p.e), { up, down } = dplusOf(eles);
      c.dplus = c.course.kind === 'oab' ? up + down : up;
      const v = prof.filter(p => p.e != null);
      if (v.length) { const hi = v.reduce((b, p) => (p.e > b.e ? p : b)); c.maxAlt = hi.e; c.minAlt = Math.min(...v.map(p => p.e)); c.highPt = [hi.lon, hi.lat]; }
    } catch { c.dplus = c.route.knownDplus ?? null; }
    done++; if (gen === S.gen && !c.route.fromDB) progress(`Calcul du dénivelé (${done}/${cands.length})…`);
  }));
  if (gen !== S.gen) return;

  const terrainOf = c => c.route.stats?.terrain || (c.route.source === 'pdesi' || c.route.runnable ? 'trail' : 'unknown');
  const res = [];
  for (const c of cands) {
    if (c.dplus == null || c.dplus < ans.dplusMin - 50 || c.dplus > ans.dplusMax + 50) continue;
    const terr = terrainOf(c); c.terrain = terr;
    c.timeMin = estTimeMin(c.km, c.dplus, terr);
    if (ans.goal === 'time' && Math.abs(c.timeMin - ans.time) > ans.time * tol) continue;
    if (ans.terrain !== 'any' && ['smooth', 'tech'].includes(terr) && terr !== ans.terrain) continue;
    if (ans.terrain === 'smooth' && terr === 'mixed' && (c.route.stats?.technical || 0) > 0.2) continue;
    c.conf = confidence(c);
    const goalErr = ans.goal === 'dist' ? Math.abs(c.km / ans.dist - 1) : Math.abs(c.timeMin / ans.time - 1);
    let score = 100 - goalErr * 120 + c.conf.score * 6 - (c.course.startDist / 1000) * (ans.access === 'foot' ? 6 : 0.6);
    if (ans.terrain !== 'any') score += terr === ans.terrain ? 10 : -8;
    if (terr === 'trail') score += 4;
    if (c.route.stats?.alpine > 0.15) score -= 15;
    if (c.route.fragmented) score -= 8;
    c.score = score; res.push(c);
  }
  res.sort((a, b) => b.score - a.score);
  S.results = res.slice(0, CFG.maxResults);
  progress(null);

  const secs = ((performance.now() - t0) / 1000).toFixed(1).replace('.', ',');
  const srcNote = db.zones.length ? `Base locale ${db.zones.map(z => z.name.split(' —')[0]).join(', ')}, mise à jour le ${new Date(db.zones[0].builtAt).toLocaleDateString('fr-FR')}${db.covered ? '' : ', complétée en direct'}.` : 'Sources interrogées en direct.';
  $('#resultsSummary').innerHTML = `<b>${S.results.length ? S.results.length + ' parcours' : 'Aucun parcours'}</b>autour de ${esc(S.origin.label)}, parmi ${all.length} itinéraires examinés en ${secs} s. ${esc(srcNote)}` +
    (notes.length ? `<div class="notice">${notes.map(esc).join('<br>')}</div>` : '') +
    (S.results.length ? '' : `<div class="notice">Rien ne correspond à tous tes critères. Allonge le trajet, élargis la plage de D+ ou choisis « Peu importe » pour le format.</div>`);
  renderResults();
  if (ans.access === 'car') for (const c of S.results) { if (gen !== S.gen) return; try { c.drive = await driveRoute(S.origin, c.startPt); } catch { c.drive = null; } updateCard(c); }
}

function confidence(c) {
  const r = c.route, reasons = []; let score = 0;
  if (r.marked) { score++; reasons.push('✓ ' + (r.markedLabel || 'balisé')); } else reasons.push('✗ balisage non renseigné');
  if (r.stats && !r.stats.partial) {
    if (r.stats.tagged >= 0.6) { score++; reasons.push(`✓ revêtement renseigné sur ${Math.round(r.stats.tagged * 100)} % du tracé`); }
    else reasons.push(`✗ revêtement renseigné sur ${Math.round(r.stats.tagged * 100)} % seulement`);
  } else if (r.source === 'pdesi') { score++; reasons.push('✓ parcours conçu pour le trail'); }
  else if (r.source === 'geotrek') { score++; reasons.push('✓ fiche officielle du parc'); }
  else if (r.source === 'ain') { score++; reasons.push('✓ itinéraire officiel du Département'); }
  const age = yearsSince(r.dataDate);
  if (age != null && age < 3) { score++; reasons.push(`✓ donnée mise à jour le ${new Date(r.dataDate).toLocaleDateString('fr-FR')}`); }
  else if (age != null) reasons.push(`✗ donnée datée du ${new Date(r.dataDate).toLocaleDateString('fr-FR')}`);
  else reasons.push('✗ date de mise à jour inconnue');
  if (r.fragmented) { score = Math.max(0, score - 1); reasons.push('✗ tracé fragmenté dans la source (vérifie la continuité)'); }
  return { score, level: score >= 3 ? 'Élevée' : score === 2 ? 'Moyenne' : 'Faible', reasons };
}
function runnability(c) {
  const s = c.route.stats;
  if (c.route.source === 'pdesi') return { label: 'Courable : parcours trail officiel', short: 'Parcours trail', cls: 'ok' };
  if (c.route.runnable) return { label: 'Courable : fiche trail du parc', short: 'Fiche trail', cls: 'ok' };
  if (!s) return { label: 'Courabilité non renseignée (fiche de randonnée)', short: 'À vérifier', cls: 'mid' };
  if (s.partial) return { label: `Courabilité non renseignée (bitume ${Math.round(s.paved * 100)} %)`, short: 'À vérifier', cls: 'mid' };
  if (s.alpine > 0.15) return { label: 'Peu courable : passages alpins sur ' + Math.round(s.alpine * 100) + ' %', short: 'Peu courable', cls: 'bad' };
  if (s.alpine > 0) return { label: 'Courable, passages exposés à marcher', short: 'Passages exposés', cls: 'mid' };
  if (s.technical > 0.4) return { label: 'Courable, très technique', short: 'Très technique', cls: 'mid' };
  return { label: 'Courable', short: 'Courable', cls: 'ok' };
}
const terrainLabel = t => ({ smooth: 'Roulant', tech: 'Technique', mixed: 'Mixte', trail: 'Sentier trail', unknown: 'Terrain non renseigné' }[t] || t);
function warnings(c) {
  const w = [], m = new Date().getMonth() + 1;
  if (c.maxAlt != null && c.maxAlt > 1000 && (m >= 11 || m <= 4)) w.push(`Point haut à ${Math.round(c.maxAlt)} m : neige ou verglas probables en cette saison.`);
  if (c.route.snowNote) w.push(c.route.snowNote);
  if (m >= 9 || m <= 2) w.push('Saison de chasse : battues possibles, souvent le mercredi et le week-end. Suis les panneaux.');
  if (c.route.stats?.priv > 0) w.push(`${Math.max(1, Math.round(c.route.stats.priv * 100))} % du tracé passe sur des voies marquées privées ou interdites dans OSM.`);
  if (c.route.stats?.alpine > 0) w.push('Passages de montagne exigeants (échelle CAS T3 ou plus).');
  if (c.route.fragmented) w.push('Le tracé est fragmenté dans la source : certaines portions peuvent manquer.');
  if (c.course.truncated) w.push(`Aller-retour : demi-tour au km ${(c.course.turnAt / 1000).toFixed(1).replace('.', ',')} de l’itinéraire.`);
  return w;
}

// ================================================================ AFFICHAGE
function showScreen(name) {
  for (const s of ['form', 'results', 'detail']) $('#screen-' + s).hidden = s !== name;
  $('#backBtn').hidden = name === 'form';
  $('#title').textContent = name === 'detail' ? (current?.route.name || '') : name === 'results' ? 'Parcours' : '';
  if (name !== 'detail') stopFly();
  window.scrollTo(0, 0);
}

const BADGE = { osm: 'OpenStreetMap', pdesi: 'Isère trail', geotrek: 'Parc', ain: 'Ain' };
function renderResults() {
  const ul = $('#results'); ul.innerHTML = '';
  S.results.forEach((c, idx) => { const li = document.createElement('li'); li.className = 'card'; li.id = 'card-' + idx; li.tabIndex = 0; li.innerHTML = cardHTML(c);
    li.addEventListener('click', () => openDetail(idx)); li.addEventListener('keydown', e => { if (e.key === 'Enter') openDetail(idx); }); ul.appendChild(li); });
}
// vignette : silhouette du parcours, comme une miniature d'activité
function thumbSVG(coords, size = 64) {
  let a = [180, 90, -180, -90]; for (const p of coords) a = [Math.min(a[0], p[0]), Math.min(a[1], p[1]), Math.max(a[2], p[0]), Math.max(a[3], p[1])];
  const k = Math.cos(((a[1] + a[3]) / 2) * Math.PI / 180), w = (a[2] - a[0]) * k || 1e-6, h = (a[3] - a[1]) || 1e-6, pad = 9, sc = (size - 2 * pad) / Math.max(w, h);
  const ox = (size - w * sc) / 2, oy = (size - h * sc) / 2, step = Math.max(1, Math.floor(coords.length / 120));
  const pts = coords.filter((_, i) => i % step === 0 || i === coords.length - 1).map(p => [ox + (p[0] - a[0]) * k * sc, size - oy - (p[1] - a[1]) * sc]);
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join('');
  return `<svg class="thumb" viewBox="0 0 ${size} ${size}" aria-hidden="true"><path d="${d}" fill="none" stroke="#E4002B" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/><circle cx="${pts[0][0].toFixed(1)}" cy="${pts[0][1].toFixed(1)}" r="3.2" fill="#1F8A47" stroke="#fff" stroke-width="1.5"/></svg>`;
}
function statsHTML(c) {
  const km = (c.km).toFixed(c.km < 10 ? 1 : 0).replace('.', ','), t = Math.round(c.timeMin), h = Math.floor(t / 60), mn = String(t % 60).padStart(2, '0');
  return `<div class="stats"><div class="stat"><b>${km}<small>km</small></b><span>Distance</span></div><div class="stat"><b>${Math.round(c.dplus)}<small>m</small></b><span>Dénivelé +</span></div><div class="stat"><b>${h ? `${h}h${mn}` : `${t}<small>min</small>`}</b><span>Temps estimé</span></div></div>`;
}
const dots = n => `<span class="dots" aria-label="Fiabilité ${n} sur 3">${[0, 1, 2].map(i => `<i class="${i < n ? 'f' : ''}"></i>`).join('')}</span>`;

function cardHTML(c) {
  const ru = runnability(c), kind = c.course.kind === 'loop' ? 'Boucle' : 'Aller-retour';
  const access = S.answers.access === 'car' ? `<span><svg class="ico"><use href="#i-car"/></svg>${c.drive ? Math.round(c.drive.min) + ' min' : '…'}</span>` : `<span><svg class="ico"><use href="#i-walk"/></svg>${fmtKm(c.course.startDist)}</span>`;
  return `<div class="card-top">${thumbSVG(c.course.out)}<div><p class="card-name">${esc(c.route.name)}</p><p class="card-sub">${access}<span>${kind}</span><span>${terrainLabel(c.terrain)}</span></p></div></div>
  ${statsHTML(c)}
  <div class="card-foot"><span class="pill ${ru.cls}">${esc(ru.short)}</span><span class="pill">${dots(c.conf.score)}Fiabilité ${c.conf.level.toLowerCase()}</span><span class="src">${BADGE[c.route.source] || ''}</span></div>`;
}

function updateCard(c) { const el = $('#card-' + S.results.indexOf(c)); if (el) el.innerHTML = cardHTML(c); }
function renderSeeAlso() {
  const o = S.origin;
  $('#seeAlso').innerHTML = `<h2>Ailleurs</h2><p>Ces sites n’ouvrent pas leurs données : Balise n’y cherche pas, mais tu peux y jeter un œil.</p>
   <a target="_blank" rel="noopener" href="https://hiking.waymarkedtrails.org/#?map=12/${o.lat.toFixed(4)}/${o.lon.toFixed(4)}">Carte des sentiers balisés</a>
   <a target="_blank" rel="noopener" href="https://isereoutdoor.fr/">Isère Outdoor</a>
   <a target="_blank" rel="noopener" href="https://rando.parc-du-vercors.fr/">Vercors Rando</a>
   <a target="_blank" rel="noopener" href="https://randonature.parc-haut-jura.fr/">Rando Nature Haut-Jura</a>
   <a target="_blank" rel="noopener" href="https://www.visorando.com/">Visorando</a>
   <a target="_blank" rel="noopener" href="https://www.komoot.com/fr-fr/discover">Komoot</a>
   <a target="_blank" rel="noopener" href="https://fr.wikiloc.com/">Wikiloc</a>`;
}

// ---------------------------------------------------------------- carte 2D (Leaflet)
let mapLayers = [];
function ensureMap() {
  if (S.map) return S.map;
  const ign = L.tileLayer('https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/png', { maxZoom: 19, attribution: '© IGN' });
  const otm = L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', { maxZoom: 17, subdomains: 'abc', attribution: '© OpenTopoMap (CC-BY-SA) · © OSM' });
  const osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© contributeurs OpenStreetMap' });
  const wmt = L.tileLayer('https://tile.waymarkedtrails.org/hiking/{z}/{x}/{y}.png', { maxZoom: 18, opacity: 0.7, attribution: '© Waymarked Trails' });
  S.map = L.map('map', { layers: [otm], zoomControl: false });
  L.control.zoom({ position: 'bottomright' }).addTo(S.map);
  L.control.layers({ 'Topo (OpenTopoMap)': otm, 'Plan IGN': ign, 'OSM': osm }, { 'Sentiers balisés': wmt }, { collapsed: true }).addTo(S.map);
  L.control.scale({ imperial: false }).addTo(S.map);
  return S.map;
}

// ---------------------------------------------------------------- vue 3D (MapLibre + relief)
let ml3dPromise = null, current = null, fly = null;
const EXAG = 1.3;
function loadMapLibre() {
  if (window.maplibregl) return Promise.resolve();
  if (!ml3dPromise) { loadCSS(CFG.maplibre + '.css'); ml3dPromise = loadScript(CFG.maplibre + '.js'); }
  return ml3dPromise;
}
function routeGeoJSON(c) {
  return { type: 'FeatureCollection', features: [
    { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: c.course.out.map(p => [p[0], p[1]]) } },
    { type: 'Feature', properties: { kind: 'start' }, geometry: { type: 'Point', coordinates: [c.startPt[0], c.startPt[1]] } },
  ] };
}
function bboxOf(coords) { let a = [180, 90, -180, -90]; for (const p of coords) { a = [Math.min(a[0], p[0]), Math.min(a[1], p[1]), Math.max(a[2], p[0]), Math.max(a[3], p[1])]; } return [[a[0], a[1]], [a[2], a[3]]]; }
async function show3D(c) {
  $('#map3d').hidden = false; $('#map').hidden = true; $('#ctrl3d').hidden = false;
  $$('.view-toggle button').forEach(b => b.classList.toggle('on', b.dataset.v === '3d'));
  try { await loadMapLibre(); } catch { $('#map3d').innerHTML = '<p class="pad">Vue 3D indisponible (pas de connexion ?).</p>'; return; }
  const data = routeGeoJSON(c);
  if (!S.map3d) {
    S.map3d = new maplibregl.Map({
      container: 'map3d', attributionControl: { compact: true }, maxPitch: 80, pitch: 60,
      style: { version: 8,
        sources: {
          ortho: { type: 'raster', tileSize: 256, maxzoom: 19, attribution: '© IGN Géoplateforme',
            tiles: ['https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&STYLE=normal&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/jpeg'] },
          topo: { type: 'raster', tileSize: 256, maxzoom: 17, attribution: '© OpenTopoMap (CC-BY-SA) · © OSM', tiles: ['a', 'b', 'c'].map(s => `https://${s}.tile.opentopomap.org/{z}/{x}/{y}.png`) },
          dem: { type: 'raster-dem', encoding: 'terrarium', tileSize: 256, maxzoom: 15, attribution: 'Relief : Terrain Tiles (AWS Open Data)', tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'] },
          route: { type: 'geojson', data },
          runner: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
        },
        layers: [
          { id: 'ortho', type: 'raster', source: 'ortho' },
          { id: 'topo', type: 'raster', source: 'topo', layout: { visibility: 'none' } },
          { id: 'route-casing', type: 'line', source: 'route', filter: ['==', '$type', 'LineString'], paint: { 'line-color': '#fff', 'line-width': 7, 'line-opacity': 0.8 }, layout: { 'line-join': 'round', 'line-cap': 'round' } },
          { id: 'route', type: 'line', source: 'route', filter: ['==', '$type', 'LineString'], paint: { 'line-color': '#E4002B', 'line-width': 4 }, layout: { 'line-join': 'round', 'line-cap': 'round' } },
          { id: 'start', type: 'circle', source: 'route', filter: ['==', '$type', 'Point'], paint: { 'circle-radius': 8, 'circle-color': '#1F8A47', 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } },
          { id: 'runner', type: 'circle', source: 'runner', paint: { 'circle-radius': 7, 'circle-color': '#1c7ed6', 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } },
        ],
        terrain: { source: 'dem', exaggeration: EXAG },
      },
    });
    S.map3d.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
    S.map3d.on('dragstart', stopFly); S.map3d.on('touchstart', stopFly);
    await new Promise(r => S.map3d.once('load', r));
  } else {
    S.map3d.resize();
    S.map3d.getSource('route').setData(data);
    S.map3d.getSource('runner').setData({ type: 'FeatureCollection', features: [] });
  }
  S.map3d.fitBounds(bboxOf(data.features[0].geometry.coordinates), { padding: 50, pitch: 60, bearing: -20, duration: 0 });
}
function show2D() {
  stopFly();
  $('#map3d').hidden = true; $('#map').hidden = false; $('#ctrl3d').hidden = true;
  $$('.view-toggle button').forEach(b => b.classList.toggle('on', b.dataset.v === '2d'));
  if (S.map) setTimeout(() => S.map.invalidateSize(), 30);
}
function bearing(a, b) { const t = Math.PI / 180, y = Math.sin((b[0] - a[0]) * t) * Math.cos(b[1] * t), x = Math.cos(a[1] * t) * Math.sin(b[1] * t) - Math.sin(a[1] * t) * Math.cos(b[1] * t) * Math.cos((b[0] - a[0]) * t); return (Math.atan2(y, x) / t + 360) % 360; }
function startFly() {
  const c = current, m = S.map3d; if (!c || !m) return;
  stopFly();
  const line = c.course.out, cd = cumDist(line), L = cd[cd.length - 1];
  const at = s => { let i = 1; while (i < cd.length - 1 && cd[i] < s) i++; const f = cd[i] > cd[i - 1] ? (s - cd[i - 1]) / (cd[i] - cd[i - 1]) : 0; const a = line[i - 1], b = line[i]; return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]; };
  const dur = Math.max(20, Math.min(70, L / 1000 * 2.5)) * 1000;
  let prof = (c.profileOneWay || []).filter(q => q.e != null);
  if (c.course.kind === 'oab' && prof.length) { const Lm = prof[prof.length - 1].d; prof = prof.concat(prof.slice(0, -1).reverse().map(q => ({ ...q, d: 2 * Lm - q.d }))); }
  const PL = prof.length ? prof[prof.length - 1].d : 1;
  const eleAt = s => { if (!prof.length) return 0; const d = s / L * PL; let i = 0; while (i < prof.length - 2 && prof[i + 1].d < d) i++; const a = prof[i], b = prof[i + 1] || a, f = b.d > a.d ? (d - a.d) / (b.d - a.d) : 0; return a.e + (b.e - a.e) * Math.max(0, Math.min(1, f)); };
  let t0 = null, brg = bearing(at(0), at(Math.min(L, 400)));
  $('#flyBtn').textContent = 'Arrêter';
  const step = ts => {
    if (!fly) return; t0 ??= ts;
    const k = Math.min(1, (ts - t0) / dur), s = k * L, p = at(s), ahead = at(Math.min(L, s + 400));
    let target = bearing(p, ahead), diff = ((target - brg + 540) % 360) - 180; brg = (brg + diff * 0.04 + 360) % 360;
    m.getSource('runner').setData({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: p } });
    // caméra placée derrière et au-dessus du coureur (altitude IGN du profil × exagération du relief)
    // altitude absolue (relief exagéré) : MapLibre 4 la donne relativement au centre courant ; à défaut, profil IGN
    const abs = pt => { const v = m.queryTerrainElevation ? m.queryTerrainElevation(pt) : null; return v == null ? null : v + (m.transform.elevation || 0); };
    const elev = abs(p) ?? eleAt(s) * EXAG, back = 1300, up = 650, rad = brg * Math.PI / 180;
    const cam = [p[0] - (back * Math.sin(rad)) / (111320 * Math.cos(p[1] * Math.PI / 180)), p[1] - (back * Math.cos(rad)) / 110540];
    let near = 0; for (let x = Math.max(0, s - 2000); x <= Math.min(L, s + 500); x += 100) near = Math.max(near, eleAt(x));
    const camElev = Math.max(elev + up, near * EXAG + 350, (abs(cam) ?? 0) + 300);
    if (m.calculateCameraOptionsFromTo) {
      const o = m.calculateCameraOptionsFromTo(maplibregl.LngLat.convert(cam), camElev, maplibregl.LngLat.convert(p), elev);
      m.transform.elevation = elev; // sinon la caméra se cale sur une altitude 0 et passe sous le relief
      m.jumpTo(o);
    } else m.jumpTo({ center: p, bearing: brg, pitch: 62, zoom: 13.8 });
    if (k < 1) fly.raf = requestAnimationFrame(step); else stopFly();
  };
  fly = { raf: requestAnimationFrame(step) };
}
function stopFly() { if (fly) { cancelAnimationFrame(fly.raf); fly = null; } const b = $('#flyBtn'); if (b) b.textContent = 'Survoler'; }

// ---------------------------------------------------------------- détail
async function openDetail(idx) {
  const c = S.results[idx]; current = c;
  showScreen('detail'); show2D();
  const map = ensureMap(); setTimeout(() => map.invalidateSize(), 50);
  mapLayers.forEach(l => map.removeLayer(l)); mapLayers = [];
  const ll = p => [p[1], p[0]];
  const course = L.polyline(c.course.out.map(ll), { color: '#E4002B', weight: 5, opacity: 0.95 }).addTo(map); mapLayers.push(course);
  mapLayers.push(L.circleMarker(ll(c.startPt), { radius: 9, color: '#fff', weight: 3, fillColor: '#1F8A47', fillOpacity: 1 }).addTo(map).bindTooltip('Départ'));
  if (c.course.kind === 'oab') mapLayers.push(L.circleMarker(ll(c.course.oneWay[c.course.oneWay.length - 1]), { radius: 7, color: '#fff', weight: 2, fillColor: '#E4002B', fillOpacity: 1 }).addTo(map).bindTooltip('Demi-tour'));
  mapLayers.push(L.circleMarker([S.origin.lat, S.origin.lon], { radius: 6, color: '#1c7ed6', fillOpacity: 1 }).addTo(map).bindTooltip('Toi'));
  map.fitBounds(course.getBounds(), { padding: [20, 20] });
  renderDetail(c);
  if (S.answers.access === 'car') {
    try { c.drive = c.drive || await driveRoute(S.origin, c.startPt); if (c.drive.coords?.length && current === c) { mapLayers.push(L.polyline(c.drive.coords.map(ll), { color: '#1c7ed6', weight: 3, dashArray: '6 6' }).addTo(map)); } } catch { c.drive = null; }
  }
  if (c.highPt && c.maxAlt != null) {
    try { const j = await fetchJSON(`https://api.open-meteo.com/v1/forecast?latitude=${c.highPt[1].toFixed(4)}&longitude=${c.highPt[0].toFixed(4)}&elevation=${Math.round(c.maxAlt)}&current=snow_depth,temperature_2m&daily=snowfall_sum&forecast_days=3&timezone=Europe%2FParis`);
      c.snow = { depth: j.current?.snow_depth, temp: j.current?.temperature_2m, fall: j.daily?.snowfall_sum }; } catch { c.snow = null; }
  }
  if (current === c && !$('#screen-detail').hidden) renderDetail(c);
}
function profileSVG(c) {
  let prof = c.profileOneWay; if (!prof?.length) return '';
  if (c.course.kind === 'oab') { const Lm = prof[prof.length - 1].d; prof = prof.concat(prof.slice(0, -1).reverse().map(p => ({ ...p, d: 2 * Lm - p.d }))); }
  const pts = prof.filter(p => p.e != null); if (pts.length < 2) return '';
  const W = 360, H = 120, P = 34, maxD = pts[pts.length - 1].d, minE = Math.min(...pts.map(p => p.e)), maxE = Math.max(...pts.map(p => p.e));
  const x = d => P + (d / maxD) * (W - P - 4), y = e => H - 18 - ((e - minE) / Math.max(1, maxE - minE)) * (H - 30);
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.d).toFixed(1)},${y(p.e).toFixed(1)}`).join('');
  return `<div class="profile-box"><svg viewBox="0 0 ${W} ${H}" class="profile" role="img" aria-label="Profil : de ${Math.round(minE)} à ${Math.round(maxE)} m sur ${fmtKm(maxD)}">
   <line x1="${P}" x2="${W - 4}" y1="${y(maxE)}" y2="${y(maxE)}" stroke="#E5E5EA" stroke-dasharray="3 3"/><line x1="${P}" x2="${W - 4}" y1="${H - 18}" y2="${H - 18}" stroke="#E5E5EA"/>
   <path d="${path}L${x(maxD)},${H - 18}L${x(0)},${H - 18}Z" fill="#FDE6EA"/><path d="${path}" fill="none" stroke="#E4002B" stroke-width="2" stroke-linejoin="round"/>
   <text x="0" y="${y(maxE) + 4}" font-size="11">${Math.round(maxE)} m</text><text x="0" y="${H - 14}" font-size="11">${Math.round(minE)} m</text>
   <text x="${P}" y="${H - 2}" font-size="11">0</text><text x="${W - 4}" y="${H - 2}" font-size="11" text-anchor="end">${fmtKm(maxD)}</text></svg></div>`;
}

function renderDetail(c) {
  const ru = runnability(c), st = c.route.stats, car = S.answers.access === 'car';
  const drive = c.drive ? `${Math.round(c.drive.min)} min de route${c.drive.endGap > 300 ? `, puis ${fmtKm(c.drive.endGap)} à pied jusqu’au départ` : ''}` : car ? 'Calcul du trajet…' : `${fmtKm(c.course.startDist)} à vol d’oiseau`;
  const dest = `${c.startPt[1].toFixed(5)},${c.startPt[0].toFixed(5)}`;
  const snow = c.snow ? `<li>Neige modélisée au point haut (${Math.round(c.maxAlt)} m) : ${c.snow.depth != null ? Math.round(c.snow.depth * 100) + ' cm' : 'inconnue'}${c.snow.temp != null ? ', ' + Math.round(c.snow.temp) + ' °C' : ''}${c.snow.fall ? `. Chutes prévues sur 3 jours : ${c.snow.fall.map(v => Math.round(v)).join(' / ')} cm` : ''}. Source Open-Meteo, indicatif.</li>` : '';
  const facts = [
    ['Format', c.course.kind === 'loop' ? 'Boucle' : 'Aller-retour'],
    ['Terrain', terrainLabel(c.terrain) + (st && !st.partial ? ` (sentier ${Math.round(st.path * 100)} %, piste ${Math.round(st.track * 100)} %, bitume ${Math.round(st.paved * 100)} %)` : '')],
    ['Altitude', `${c.minAlt != null ? Math.round(c.minAlt) : '?'} à ${c.maxAlt != null ? Math.round(c.maxAlt) : '?'} m`],
    ['Temps', `${fmtDur(c.timeMin * 0.92)} à ${fmtDur(c.timeMin * 1.1)} à ton allure (${fmtPace(S.settings.pace)}/km de référence)`],
    ...(c.route.knownDplus && c.course.kind === 'loop' ? [['D+ annoncé', `${c.route.knownDplus} m par la source`]] : []),
    ...(c.route.difficulty ? [['Difficulté', esc(c.route.difficulty)]] : []),
  ];
  $('#detail').innerHTML = `
   <h2 class="title">${esc(c.route.name)}</h2>
   <p class="lede">${c.route.sub && c.route.sub !== c.route.name ? esc(c.route.sub) : esc(c.route.sourceLabel)}</p>
   ${statsHTML(c)}
   <div class="card-foot" style="margin-top:10px"><span class="pill ${ru.cls}">${esc(ru.label)}</span></div>
   <h3>Profil</h3>${profileSVG(c)}
   <h3>Le parcours</h3>
   <ul class="list">${facts.map(([k, v]) => `<li><span class="k">${k}</span><br>${v}</li>`).join('')}</ul>
   <h3>Y aller</h3>
   <ul class="list"><li>${esc(drive)}</li></ul>
   <div class="btn-row">
     <a class="btn plain" target="_blank" rel="noopener" href="https://maps.apple.com/?daddr=${dest}&dirflg=${car ? 'd' : 'w'}">Ouvrir dans Plans</a>
     <a class="btn plain" target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&destination=${dest}&travelmode=${car ? 'driving' : 'walking'}">Google Maps</a>
   </div>
   <h3>Fiabilité ${c.conf.level.toLowerCase()} ${dots(c.conf.score)}</h3>
   <ul class="list">${c.conf.reasons.map(r => `<li class="${r.startsWith('✓') ? 'yes' : 'no'}">${esc(r.replace(/^[✓✗]\s*/, ''))}</li>`).join('')}
     <li><span class="k">Source</span><br>${esc(c.route.sourceLabel)} — ${esc(c.route.licence)}</li></ul>
   <div class="chiplinks">${(c.route.links || []).map(l => `<a target="_blank" rel="noopener" href="${esc(l.url)}">${esc(l.label)}</a>`).join('')}</div>
   <h3>Avant de partir</h3>
   <ul class="list warns">${warnings(c).map(w => `<li>${esc(w)}</li>`).join('')}${snow}
     <li class="strong"><b>Rien ne garantit que ce parcours est ouvert.</b> Arrêtés, travaux, coupes de bois, éboulements, neige, propriétés privées : vérifie sur place et respecte la signalisation.</li></ul>
   <button id="gpxBtn" class="btn primary gpx">Envoyer le GPX vers Garmin</button>
   <p class="fineprint">Sur iPhone, choisis Garmin Connect dans le menu de partage, ou « Enregistrer dans Fichiers » puis importe-le sur connect.garmin.com, rubrique Parcours.</p>`;
  $('#gpxBtn').onclick = () => exportGPX(c);
  $('#title').textContent = c.route.name;
}

// ================================================================ GPX
function gpxFor(c) {
  const prof = (c.profileOneWay || []).filter(p => p.e != null);
  const eleAt = d => { if (!prof.length) return null; let i = 0; while (i < prof.length - 1 && prof[i + 1].d < d) i++; const a = prof[i], b = prof[i + 1] || a, f = b.d > a.d ? (d - a.d) / (b.d - a.d) : 0; return a.e + (b.e - a.e) * Math.max(0, Math.min(1, f)); };
  const ow = c.course.oneWay, cd = cumDist(ow);
  let pts = ow.map((p, i) => [p[0], p[1], eleAt(cd[i])]);
  if (c.course.kind === 'oab') pts = pts.concat(pts.slice(0, -1).reverse());
  const name = esc(c.route.name);
  const trk = pts.map(p => `<trkpt lat="${p[1].toFixed(6)}" lon="${p[0].toFixed(6)}">${p[2] != null ? `<ele>${p[2].toFixed(1)}</ele>` : ''}</trkpt>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Balise" xmlns="http://www.topografix.com/GPX/1/1">
<metadata><name>${name}</name><desc>${esc(`${c.course.kind === 'loop' ? 'Boucle' : 'Aller-retour'} ${fmtKm(c.km * 1000)}, ${Math.round(c.dplus)} m D+. Source : ${c.route.sourceLabel} (${c.route.licence}). Aucune garantie d'ouverture : vérifier sur place.`)}</desc>
<copyright author="${esc(c.route.licence)}"/></metadata>
<trk><name>${name}</name><type>trail_running</type><trkseg>
${trk}
</trkseg></trk></gpx>`;
}
async function exportGPX(c) {
  const xml = gpxFor(c);
  const fname = 'Balise_' + (c.route.name || 'parcours').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9 _-]+/g, ' ').trim().replace(/\s+/g, '_').slice(0, 60) + '.gpx';
  const file = new File([xml], fname, { type: 'application/gpx+xml' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) { try { await navigator.share({ files: [file], title: c.route.name }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = fname; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
}

// ================================================================ FORMULAIRE
function readAnswers() {
  const seg = n => $(`.seg[data-name="${n}"] .on`).dataset.v;
  return { access: seg('access'), goal: seg('goal'), shape: seg('shape'), terrain: seg('terrain'),
    driveMax: +$('#driveMax').value, walkMax: +$('#walkMax').value, time: +$('#timeTarget').value, dist: +$('#distTarget').value,
    dplusMin: +$('#dplusMin').value || 0, dplusMax: +$('#dplusMax').value || 99999 };
}
function applyAnswers(a) {
  for (const n of ['access', 'goal', 'shape', 'terrain']) if (a[n]) setSeg(n, a[n]);
  for (const [id, k] of [['driveMax', 'driveMax'], ['walkMax', 'walkMax'], ['timeTarget', 'time'], ['distTarget', 'dist'], ['dplusMin', 'dplusMin'], ['dplusMax', 'dplusMax']])
    if (a[k] != null && isFinite(a[k]) && a[k] < 99999) $('#' + id).value = a[k];
  syncOutputs();
}
function setSeg(name, v) {
  const seg = $(`.seg[data-name="${name}"]`); $$('button', seg).forEach(b => b.classList.toggle('on', b.dataset.v === v));
  $$(`[data-show^="${name}="]`).forEach(el => el.hidden = el.dataset.show !== `${name}=${v}`);
}
function syncOutputs() {
  $('#driveOut').value = $('#driveMax').value; $('#walkOut').value = String($('#walkMax').value).replace('.', ',');
  $('#timeOut').value = fmtDur(+$('#timeTarget').value); $('#distOut').value = $('#distTarget').value;
}
function setOrigin(o) {
  S.origin = o; $('#originLabel').textContent = o.label; $('#originLabel').classList.add('set');
  $$('#favs button').forEach(b => b.classList.toggle('on', b.textContent === o.label));
  try { localStorage.setItem('tt-origin', JSON.stringify(o)); } catch {}
}
function initForm() {
  $$('.seg').forEach(seg => seg.addEventListener('click', e => { const b = e.target.closest('button'); if (b) setSeg(seg.dataset.name, b.dataset.v); }));
  $$('input[type=range]').forEach(i => i.addEventListener('input', syncOutputs));
  $('#favs').innerHTML = FAVORITES.map((f, i) => `<button type="button" data-i="${i}">${esc(f.label)}</button>`).join('');
  $('#favs').addEventListener('click', e => { const b = e.target.closest('button'); if (b) setOrigin({ ...FAVORITES[+b.dataset.i] }); });
  try { const a = JSON.parse(localStorage.getItem('tt-answers') || 'null'); if (a) applyAnswers(a); } catch {}
  try { const o = JSON.parse(localStorage.getItem('tt-origin') || 'null'); if (o) setOrigin(o); } catch {}
  syncOutputs();

  $('#geoBtn').onclick = () => {
    if (!navigator.geolocation) return alert('Géolocalisation indisponible.');
    $('#originLabel').textContent = 'Localisation…';
    navigator.geolocation.getCurrentPosition(async p => {
      const o = { lat: p.coords.latitude, lon: p.coords.longitude, label: 'ma position' }; setOrigin(o);
      const lbl = await reverseLabel(o.lat, o.lon); if (lbl) setOrigin({ ...o, label: 'ma position (' + lbl + ')' });
    }, () => { $('#originLabel').textContent = 'Position refusée ou introuvable : tape un lieu.'; }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
  };
  let tmr; const inp = $('#placeInput'), sug = $('#placeSuggest');
  inp.addEventListener('input', () => {
    clearTimeout(tmr); const q = inp.value.trim(); if (q.length < 3) { sug.hidden = true; return; }
    tmr = setTimeout(async () => { try { const list = await geocode(q);
      sug.innerHTML = list.map((p, i) => `<li data-i="${i}">${esc(p.label)}</li>`).join(''); sug.hidden = !list.length;
      $$('li', sug).forEach(li => li.onclick = () => { setOrigin(list[+li.dataset.i]); inp.value = ''; sug.hidden = true; }); } catch { sug.hidden = true; } }, 300);
  });
  $('#form').addEventListener('submit', e => {
    e.preventDefault();
    if (!S.origin) { alert('Choisis d’abord un point de départ : un favori, ta position ou un lieu.'); return; }
    S.answers = readAnswers();
    if (S.answers.dplusMin > S.answers.dplusMax) { alert('Le D+ minimum dépasse le maximum.'); return; }
    try { localStorage.setItem('tt-answers', JSON.stringify(S.answers)); } catch {}
    runSearch().catch(err => { progress(null); $('#resultsSummary').innerHTML = `<div class="warn">Erreur : ${esc(err.message)}</div>`; });
  });
  $('#backBtn').onclick = () => { if (!$('#screen-detail').hidden) showScreen('results'); else { S.gen++; progress(null); showScreen('form'); } };
  $$('.view-toggle button').forEach(b => b.onclick = () => (b.dataset.v === '3d' ? show3D(current) : show2D()));
  $('#flyBtn').onclick = () => (fly ? stopFly() : startFly());
  $('#baseBtn').onclick = () => { const m = S.map3d; if (!m) return; const topo = m.getLayoutProperty('topo', 'visibility') === 'visible';
    m.setLayoutProperty('topo', 'visibility', topo ? 'none' : 'visible'); m.setLayoutProperty('ortho', 'visibility', topo ? 'visible' : 'none'); $('#baseBtn').textContent = topo ? 'Topo' : 'Satellite'; };

  const dlg = $('#settings');
  $('#settingsBtn').onclick = () => {
    $('#paceInput').value = fmtPace(S.settings.pace); $('#refDplusInput').value = S.settings.refDplus;
    for (const k of ['osm', 'pdesi', 'geotrek', 'ain']) $(`#${k}Chk`).checked = S.settings[k];
    dlg.showModal();
  };
  dlg.addEventListener('close', () => {
    const p = parsePace($('#paceInput').value); if (p && p > 150 && p < 1500) S.settings.pace = p;
    const r = +$('#refDplusInput').value; if (isFinite(r) && r >= 0 && r <= 150) S.settings.refDplus = r;
    for (const k of ['osm', 'pdesi', 'geotrek', 'ain']) S.settings[k] = $(`#${k}Chk`).checked;
    saveSettings();
  });
  $('#clearCache').onclick = async () => { await cache.clear(); $('#clearCache').textContent = 'Cache vidé'; };
}

initForm();
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
