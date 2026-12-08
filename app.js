/* Trouve ton trail — application web (PWA) sans serveur.
   Sources : OpenStreetMap (Overpass), Département de l'Isère (PDESI Trail),
   Geotrek Parc national des Écrins, IGN Géoplateforme (géocodage, altimétrie,
   itinéraire, isochrone), Open-Meteo (neige). */
'use strict';

// ---------------------------------------------------------------- config
const CFG = {
  overpass: ['https://overpass-api.de/api/interpreter',
             'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
             'https://overpass.kumi.systems/api/interpreter'],
  ign: 'https://data.geopf.fr',
  pdesi: 'https://opendata.isere.fr/api/explore/v2.1/catalog/datasets/pdesi_trail/records',
  geotrek: [{
    key: 'ecrins', name: 'Parc national des Écrins (Geotrek)',
    api: 'https://geotrek-admin.ecrins-parcnational.fr/api/v2',
    portal: 'https://rando.ecrins-parcnational.fr',
    bbox: [5.75, 44.55, 6.65, 45.15], practices: '4,8' // À pied, Trail
  }],
  tolerance: 0.20,
  maxElevationCandidates: 30,
  maxResults: 15,
};

// ---------------------------------------------------------------- state
const S = {
  origin: null,          // {lat, lon, label}
  answers: {},
  results: [],
  gen: 0,
  map: null,
  settings: loadSettings(),
};

function loadSettings() {
  const def = { pace: 400, refDplus: 29, osm: true, pdesi: true, geotrek: true };
  try { return Object.assign(def, JSON.parse(localStorage.getItem('tt-settings') || '{}')); }
  catch { return def; }
}
function saveSettings() { try { localStorage.setItem('tt-settings', JSON.stringify(S.settings)); } catch {} }

// ---------------------------------------------------------------- utils
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const R_EARTH = 6371008.8;
function hav(a, b) { // a,b = [lon,lat]
  const toR = Math.PI / 180;
  const dLat = (b[1] - a[1]) * toR, dLon = (b[0] - a[0]) * toR;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * toR) * Math.cos(b[1] * toR) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.sqrt(s));
}
function lineLen(c) { let d = 0; for (let i = 1; i < c.length; i++) d += hav(c[i - 1], c[i]); return d; }
function cumDist(c) { const out = [0]; for (let i = 1; i < c.length; i++) out.push(out[i - 1] + hav(c[i - 1], c[i])); return out; }
function fmtDur(min) { min = Math.round(min); const h = Math.floor(min / 60), m = min % 60; return h ? `${h} h ${String(m).padStart(2, '0')}` : `${m} min`; }
function fmtKm(m) { return (m / 1000).toFixed(m < 10000 ? 1 : 0).replace('.', ',') + ' km'; }
function fmtPace(sec) { return `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`; }
function parsePace(s) { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s).trim()); return m ? (+m[1]) * 60 + (+m[2]) : null; }
function yearsSince(iso) { return iso ? (Date.now() - new Date(iso).getTime()) / (365.25 * 864e5) : null; }

// rate-limited queue (IGN : 5 requêtes/s max par IP → on reste à ~4/s)
function makeThrottle(minIntervalMs) {
  let last = 0, chain = Promise.resolve();
  return fn => {
    const p = chain.then(async () => {
      const wait = last + minIntervalMs - Date.now();
      if (wait > 0) await sleep(wait);
      last = Date.now();
    });
    chain = p.catch(() => {});
    return p.then(fn);
  };
}
const ignThrottle = makeThrottle(260);

async function fetchJSON(url, opts = {}, timeoutMs = 30000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { ...opts, signal: ctrl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally { clearTimeout(t); }
}

// ---------------------------------------------------------------- cache (IndexedDB)
const cache = (() => {
  let dbp;
  const db = () => dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('trouve-ton-trail', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const tx = async (mode, fn) => { const d = await db(); return new Promise((res, rej) => { const t = d.transaction('kv', mode); const req = fn(t.objectStore('kv')); t.oncomplete = () => res(req?.result); t.onerror = () => rej(t.error); }); };
  return {
    async get(k, maxAgeMs) { try { const v = await tx('readonly', s => s.get(k)); return v && Date.now() - v.t < maxAgeMs ? v.d : null; } catch { return null; } },
    async set(k, d) { try { await tx('readwrite', s => s.put({ t: Date.now(), d }, k)); } catch {} },
    async clear() { try { await tx('readwrite', s => s.clear()); } catch {} },
  };
})();
const DAY = 864e5;

// ---------------------------------------------------------------- progress UI
function progress(text) {
  const p = $('#progress');
  if (text == null) { p.hidden = true; return; }
  p.hidden = false; $('#progressText').textContent = text;
}

// ================================================================ SOURCES
// ---------- 1. OpenStreetMap via Overpass
async function overpass(query, gen) {
  let lastErr;
  for (let attempt = 0; attempt < 5; attempt++) {
    const url = CFG.overpass[attempt % CFG.overpass.length];
    try {
      if (gen !== S.gen) throw new Error('annulé');
      const r = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(query),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
      const txt = await r.text();
      if (r.ok && txt.trim().startsWith('{')) return JSON.parse(txt);
      lastErr = new Error(`Overpass ${r.status}`);
    } catch (e) { lastErr = e; }
    progress(`OpenStreetMap est chargé, nouvel essai (${attempt + 2}/5)…`);
    await sleep(2500 * (attempt + 1));
  }
  throw lastErr;
}

async function sourceOSM(realOrigin, radiusKm, extraKm, gen) {
  // origine arrondie (~4 km) + marge : les recherches voisines réutilisent le cache
  const origin = { lat: Math.round(realOrigin.lat * 20) / 20, lon: Math.round(realOrigin.lon * 20) / 20 };
  radiusKm += 4; extraKm = Math.ceil(extraKm / 5) * 5;
  const key = `osm:${origin.lat},${origin.lon}:${radiusKm}:${extraKm}`;
  let data = await cache.get(key, 3 * DAY);
  if (!data) {
    const pad = (radiusKm + extraKm) / 111;
    const padLon = pad / Math.cos(origin.lat * Math.PI / 180);
    const bb = [origin.lat - pad, origin.lon - padLon, origin.lat + pad, origin.lon + padLon].map(v => v.toFixed(4)).join(',');
    const q = `[out:json][timeout:90];
rel(around:${Math.round(radiusKm * 1000)},${origin.lat},${origin.lon})["type"="route"]["route"~"^(hiking|foot|running|walking|fitness_trail)$"][!"network:type"]->.r;
.r out geom(${bb}) tags meta;
way(r.r)(${bb});
out tags;`;
    progress('Interrogation d’OpenStreetMap (peut prendre 30 à 60 s)…');
    data = await overpass(q, gen);
    await cache.set(key, data);
  }
  const wayTags = new Map();
  for (const e of data.elements) if (e.type === 'way') wayTags.set(e.id, e.tags || {});
  const routes = [];
  for (const rel of data.elements) {
    if (rel.type !== 'relation') continue;
    const t = rel.tags || {};
    if (t.disused === 'yes' || t.abandoned === 'yes' || t.state === 'proposed') continue;
    const members = (rel.members || []).filter(m => m.type === 'way' && Array.isArray(m.geometry) && !/^(alternative|excursion|approach|platform|connection)$/.test(m.role || ''));
    // la géométrie est découpée à la zone de recherche : les points hors zone valent null → on coupe le tronçon
    const ways = [];
    for (const m of members) {
      let piece = [];
      for (const g of m.geometry) {
        if (g) piece.push([g.lon, g.lat]);
        else { if (piece.length > 1) ways.push({ ref: m.ref, pts: piece }); piece = []; }
      }
      if (piece.length > 1) ways.push({ ref: m.ref, pts: piece });
    }
    if (!ways.length) continue;
    const { main, totalLen, mainLen } = chainWays(ways);
    if (mainLen < 1500) continue;
    const stats = wayStats(ways, wayTags);
    const name = t.name || t.ref || [t.from, t.to].filter(Boolean).join(' → ') || `Itinéraire OSM ${rel.id}`;
    const network = { lwn: 'PR / local', rwn: 'régional', nwn: 'GR / national', iwn: 'international' }[t.network] || null;
    routes.push({
      uid: 'osm-' + rel.id, source: 'osm', sourceLabel: 'OpenStreetMap', id: rel.id, name,
      line: main, fragmented: mainLen < 0.85 * totalLen, isLoop: hav(main[0], main[main.length - 1]) < 200,
      knownDplus: null, stats, tags: t, dataDate: rel.timestamp,
      marked: !!(t['osmc:symbol'] || t.network || t.operator || t.colour),
      markedLabel: t['osmc:symbol'] ? `balisé (${network || 'symbole OSM'})` : network ? `réseau ${network}` : null,
      naturalStart: false,
      links: [{ label: 'Fiche OpenStreetMap', url: `https://www.openstreetmap.org/relation/${rel.id}` },
              { label: 'Waymarked Trails', url: `https://hiking.waymarkedtrails.org/#route?id=${rel.id}` }],
      licence: '© contributeurs OpenStreetMap, ODbL',
    });
  }
  return routes;
}

// relie les tronçons d'une relation en une ligne continue
function chainWays(ways) {
  const TOL = 35;
  let segs = ways.map(w => w.pts.slice());
  const totalLen = segs.reduce((s, c) => s + lineLen(c), 0);
  // 1er passage : dans l'ordre des membres
  const ordered = [];
  let cur = null;
  for (const s of segs) {
    if (!cur) { cur = s; continue; }
    const end = cur[cur.length - 1], start = cur[0];
    if (hav(end, s[0]) < TOL) cur = cur.concat(s.slice(1));
    else if (hav(end, s[s.length - 1]) < TOL) cur = cur.concat(s.slice().reverse().slice(1));
    else if (cur.length && hav(start, s[s.length - 1]) < TOL) cur = s.concat(cur.slice(1));
    else if (hav(start, s[0]) < TOL) cur = s.slice().reverse().concat(cur.slice(1));
    else { ordered.push(cur); cur = s; }
  }
  if (cur) ordered.push(cur);
  // 2e passage : fusion des morceaux restants par extrémités
  segs = ordered;
  let merged = true, guard = 0;
  while (merged && segs.length > 1 && guard++ < 400) {
    merged = false;
    outer: for (let i = 0; i < segs.length; i++) for (let j = 0; j < segs.length; j++) {
      if (i === j) continue;
      const a = segs[i], b = segs[j];
      const aE = a[a.length - 1], bS = b[0], bE = b[b.length - 1];
      let m = null;
      if (hav(aE, bS) < TOL) m = a.concat(b.slice(1));
      else if (hav(aE, bE) < TOL) m = a.concat(b.slice().reverse().slice(1));
      if (m) { segs[i] = m; segs.splice(j, 1); merged = true; break outer; }
    }
  }
  let main = segs[0], mainLen = lineLen(main);
  for (const s of segs) { const l = lineLen(s); if (l > mainLen) { main = s; mainLen = l; } }
  return { main, totalLen, mainLen };
}

const ALPINE = new Set(['demanding_mountain_hiking', 'alpine_hiking', 'demanding_alpine_hiking', 'difficult_alpine_hiking']);
const PAVED = new Set(['asphalt', 'paved', 'concrete', 'paving_stones', 'sett', 'concrete:plates', 'concrete:lanes', 'chipseal']);
const ROLL = new Set(['compacted', 'fine_gravel', 'gravel', 'unpaved', 'dirt', 'earth', 'ground', 'grass']);
const ROCKY = new Set(['rock', 'scree', 'stone', 'pebblestone', 'roots', 'bare_rock']);
const ROADS = new Set(['residential', 'unclassified', 'tertiary', 'secondary', 'primary', 'service', 'living_street', 'road', 'trunk']);

function wayStats(ways, wayTags) {
  const s = { len: 0, paved: 0, track: 0, path: 0, technical: 0, alpine: 0, priv: 0, tagged: 0, steps: 0 };
  for (const w of ways) {
    const L = lineLen(w.pts); const t = wayTags.get(w.ref) || {};
    s.len += L;
    const hw = t.highway || '', sf = t.surface || '';
    if (sf || t.sac_scale || t.tracktype || t.smoothness) s.tagged += L;
    if (PAVED.has(sf) || (ROADS.has(hw) && !sf)) s.paved += L;
    else if (hw === 'track' || (ROLL.has(sf) && hw !== 'path') || /grade[123]/.test(t.tracktype || '')) s.track += L;
    else s.path += L;
    const mtb = parseInt(t['mtb:scale'] || '0', 10);
    if ((t.sac_scale && t.sac_scale !== 'hiking') || ROCKY.has(sf) || /bad|horrible|no/.test(t.trail_visibility || '') ||
        /very_bad|horrible|very_horrible|impassable/.test(t.smoothness || '') || mtb >= 2) s.technical += L;
    if (ALPINE.has(t.sac_scale)) s.alpine += L;
    if (hw === 'steps') s.steps += L;
    if (/^(private|no)$/.test(t.access || '') || /^(private|no)$/.test(t.foot || '')) s.priv += L;
  }
  const f = k => s.len ? s[k] / s.len : 0;
  const r = { paved: f('paved'), track: f('track'), path: f('path'), technical: f('technical'), alpine: f('alpine'), priv: f('priv'), tagged: f('tagged') };
  r.terrain = r.technical > 0.25 ? 'tech' : (r.paved + r.track > 0.6 && r.technical < 0.1) ? 'smooth' : 'mixed';
  return r;
}

// ---------- 2. Département de l'Isère — PDESI Trail (Licence Ouverte 2.0)
async function sourcePDESI() {
  let data = await cache.get('pdesi', 14 * DAY);
  if (!data) {
    data = await fetchJSON(`${CFG.pdesi}?limit=100`);
    await cache.set('pdesi', data);
  }
  const routes = [];
  for (const r of data.results || []) {
    const g = r.geo_shape?.geometry; if (!g) continue;
    const parts = g.type === 'MultiLineString' ? g.coordinates : g.type === 'LineString' ? [g.coordinates] : [];
    const ways = parts.map((p, i) => ({ ref: i, pts: p.map(c => [c[0], c[1]]) })).filter(w => w.pts.length > 1);
    if (!ways.length) continue;
    const { main, totalLen, mainLen } = chainWays(ways);
    routes.push({
      uid: 'pdesi-' + r.id, source: 'pdesi', sourceLabel: 'Département de l’Isère — espace trail', id: r.id,
      name: r.nom_parcours || r.nom_esi, sub: r.nom_esi, line: main,
      fragmented: mainLen < 0.85 * totalLen, isLoop: hav(main[0], main[main.length - 1]) < 300,
      knownDplus: +r.denivele_parcours || null, knownKm: +String(r.distance_parcours).replace(',', '.') || null,
      difficulty: r.difficulte, stats: null, dataDate: '2025-07-03', inscribed: r.date_inscription_pdesi,
      marked: true, markedLabel: 'parcours trail inscrit au PDESI (espace trail)', naturalStart: true, runnable: true,
      links: [{ label: 'Isère Outdoor (topos officiels)', url: 'https://isereoutdoor.fr/' },
              { label: 'Jeu de données (data.gouv.fr)', url: 'https://www.data.gouv.fr/datasets/pdesi-trail' }],
      licence: 'Département de l’Isère, Licence Ouverte 2.0',
    });
  }
  return routes;
}

// ---------- 3. Geotrek (Parc national des Écrins)
async function sourceGeotrek(origin, radiusKm) {
  const pad = radiusKm / 111, padLon = pad / Math.cos(origin.lat * Math.PI / 180);
  const bb = [origin.lon - padLon, origin.lat - pad, origin.lon + padLon, origin.lat + pad];
  const out = [];
  for (const inst of CFG.geotrek) {
    const ib = [Math.max(bb[0], inst.bbox[0]), Math.max(bb[1], inst.bbox[1]), Math.min(bb[2], inst.bbox[2]), Math.min(bb[3], inst.bbox[3])];
    if (ib[0] >= ib[2] || ib[1] >= ib[3]) continue;
    const key = `gt:${inst.key}:${ib.map(v => v.toFixed(2)).join(',')}`;
    let list = await cache.get(key, 3 * DAY);
    if (!list) {
      list = [];
      let url = `${inst.api}/trek/?in_bbox=${ib.map(v => v.toFixed(4)).join(',')}&practices=${inst.practices}&language=fr&page_size=100&fields=id,name,length_2d,ascent,descent,route,practice,difficulty,departure,geometry,gpx,max_elevation,update_datetime,networks,published`;
      for (let i = 0; url && i < 5; i++) { const j = await fetchJSON(url); list.push(...j.results); url = j.next; }
      await cache.set(key, list);
    }
    for (const t of list) {
      if (t.published === false || !t.geometry) continue;
      const g = t.geometry; const line = (g.type === 'LineString' ? g.coordinates : g.coordinates.flat()).map(c => [c[0], c[1], c[2]]);
      if (line.length < 2) continue;
      const name = typeof t.name === 'object' ? (t.name.fr || Object.values(t.name)[0]) : t.name;
      out.push({
        uid: `gt-${inst.key}-${t.id}`, source: 'geotrek', sourceLabel: inst.name, id: t.id, name,
        sub: typeof t.departure === 'object' ? t.departure?.fr : t.departure,
        line, fragmented: false, isLoop: hav(line[0], line[line.length - 1]) < 250,
        knownDplus: t.ascent || null, stats: null, dataDate: t.update_datetime || null,
        marked: true, markedLabel: 'itinéraire géré par le parc', naturalStart: true, hasZ: line.every(c => c[2] != null),
        maxElev: t.max_elevation,
        links: [{ label: 'Fiche sur le portail du parc', url: `${inst.portal}/trek/${t.id}` }, ...(t.gpx ? [{ label: 'GPX officiel', url: t.gpx }] : [])],
        licence: `${inst.name}, Licence Ouverte 2.0`,
      });
    }
  }
  return out;
}

// ================================================================ IGN services
async function geocode(q) {
  const j = await fetchJSON(`${CFG.ign}/geocodage/search?q=${encodeURIComponent(q)}&limit=6`);
  return (j.features || []).map(f => ({ lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1], label: f.properties.label + (f.properties.context ? ` (${f.properties.context.split(',')[0]})` : '') }));
}
async function reverseLabel(lat, lon) {
  try { const j = await fetchJSON(`${CFG.ign}/geocodage/reverse?lon=${lon}&lat=${lat}&limit=1`); return j.features?.[0]?.properties?.city || j.features?.[0]?.properties?.label; } catch { return null; }
}
async function isochrone(origin, minutes) {
  const key = `iso:${origin.lat.toFixed(3)},${origin.lon.toFixed(3)}:${minutes}`;
  let g = await cache.get(key, 30 * DAY);
  if (!g) {
    const j = await ignThrottle(() => fetchJSON(`${CFG.ign}/navigation/isochrone?resource=bdtopo-valhalla&point=${origin.lon},${origin.lat}&costValue=${minutes * 60}&costType=time&timeUnit=second&profile=car&direction=departure&geometryFormat=geojson`, {}, 40000));
    g = j.geometry; await cache.set(key, g);
  }
  return g;
}
function pointInGeom(pt, g) {
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
  const inRing = (p, ring) => { let c = false; for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) { const a = ring[i], b = ring[j]; if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c; };
  return polys.some(poly => inRing(pt, poly[0]) && !poly.slice(1).some(h => inRing(pt, h)));
}
async function driveRoute(origin, dest) {
  const key = `rt:${origin.lat.toFixed(3)},${origin.lon.toFixed(3)}>${dest[1].toFixed(4)},${dest[0].toFixed(4)}`;
  let r = await cache.get(key, 30 * DAY);
  if (!r) {
    const j = await ignThrottle(() => fetchJSON(`${CFG.ign}/navigation/itineraire?resource=bdtopo-osrm&start=${origin.lon},${origin.lat}&end=${dest[0]},${dest[1]}&profile=car&optimization=fastest&timeUnit=minute&distanceUnit=kilometer&getSteps=false&geometryFormat=geojson`));
    const coords = j.geometry?.coordinates || [];
    r = { min: j.duration, km: j.distance, coords, endGap: coords.length ? hav(coords[coords.length - 1], dest) : null };
    await cache.set(key, r);
  }
  return r;
}
async function elevations(pts) {
  const out = [];
  for (let i = 0; i < pts.length; i += 450) {
    const chunk = pts.slice(i, i + 450);
    const j = await ignThrottle(() => fetchJSON(`${CFG.ign}/altimetrie/1.0/calcul/alti/rest/elevation.json`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lon: chunk.map(p => p[0].toFixed(6)).join('|'), lat: chunk.map(p => p[1].toFixed(6)).join('|'), resource: 'ign_rge_alti_wld', zonly: 'true' }),
    }));
    out.push(...j.elevations.map(e => (e < -1000 ? null : e)));
  }
  return out;
}

// ================================================================ COURSE BUILDING
function nearestIndex(line, p) { let bi = 0, bd = Infinity; for (let i = 0; i < line.length; i++) { const d = hav(line[i], p); if (d < bd) { bd = d; bi = i; } } return { i: bi, d: bd }; }
function cutAt(line, meters) { // garde les `meters` premiers mètres
  const out = [line[0]]; let acc = 0;
  for (let i = 1; i < line.length; i++) {
    const d = hav(line[i - 1], line[i]);
    if (acc + d >= meters) { const f = (meters - acc) / d; const a = line[i - 1], b = line[i];
      out.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] != null && b[2] != null ? a[2] + (b[2] - a[2]) * f : undefined]); return out; }
    acc += d; out.push(line[i]);
  }
  return out;
}
function resample(line, n) {
  const cd = cumDist(line), total = cd[cd.length - 1]; const out = []; let j = 0;
  for (let k = 0; k < n; k++) {
    const s = total * k / (n - 1);
    while (j < cd.length - 2 && cd[j + 1] < s) j++;
    const seg = cd[j + 1] - cd[j] || 1, f = Math.min(1, Math.max(0, (s - cd[j]) / seg));
    const a = line[j], b = line[j + 1] || a;
    out.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] != null && b[2] != null ? a[2] + (b[2] - a[2]) * f : undefined, s]);
  }
  return out;
}

/* Construit le « parcours à courir » à partir d'un itinéraire :
   - boucle : départ naturel (voiture) ou point le plus proche (à pied)
   - linéaire : aller-retour depuis l'extrémité la plus proche, demi-tour à mi-distance visée */
function buildCourse(route, ans, targetKm) {
  const o = [S.origin.lon, S.origin.lat];
  const line = route.line;
  const total = lineLen(line);
  if (route.isLoop) {
    if (ans.shape === 'oab') return null;
    let l = line, startDist = hav(line[0], o);
    if (ans.access === 'foot' || !route.naturalStart) {
      const { i, d } = nearestIndex(line, o);
      if (ans.access === 'foot' && d < startDist) { l = line.slice(i).concat(line.slice(1, i + 1)); startDist = d; }
    }
    return { kind: 'loop', out: l, oneWay: l, lengthM: total, startDist, truncated: false };
  }
  if (ans.shape === 'loop') return null;
  // linéaire → aller-retour
  const dA = hav(line[0], o), dB = hav(line[line.length - 1], o);
  let dir = dA <= dB ? line : line.slice().reverse(), startDist = Math.min(dA, dB);
  if (ans.access === 'foot') {
    const { i, d } = nearestIndex(line, o);
    if (d + 300 < startDist) { // départ au milieu, vers le côté le plus long
      const before = line.slice(0, i + 1).reverse(), after = line.slice(i);
      dir = lineLen(after) >= lineLen(before) ? after : before; startDist = d;
    }
  }
  const dirLen = lineLen(dir);
  const half = targetKm * 1000 / 2;
  const oneWay = dirLen > half * 1.05 ? cutAt(dir, half) : dir;
  const ow = lineLen(oneWay);
  return { kind: 'oab', oneWay, out: oneWay.concat(oneWay.slice(0, -1).reverse()), lengthM: 2 * ow, startDist, truncated: oneWay !== dir, turnAt: ow };
}

function dplusOf(eles, thr = 3) {
  let up = 0, down = 0, last = null;
  for (const e of eles) { if (e == null) continue; if (last == null) { last = e; continue; }
    if (e - last >= thr) { up += e - last; last = e; } else if (last - e >= thr) { down += last - e; last = e; } }
  return { up, down };
}

function estTimeMin(km, dplus, terrain) {
  const st = S.settings; // allure par km-effort calée sur la référence
  const paceKE = st.pace / (1 + st.refDplus / 100);
  let sec = paceKE * (km + dplus / 100);
  if (terrain === 'tech') sec *= 1.08;
  return sec / 60;
}

// ================================================================ SEARCH
async function runSearch() {
  const gen = ++S.gen;
  const ans = S.answers;
  showScreen('results');
  $('#results').innerHTML = ''; $('#resultsSummary').textContent = '';
  renderSeeAlso();
  const st = S.settings;
  const radiusKm = ans.access === 'car' ? ans.radius : ans.walkMax;
  const targetKm = ans.goal === 'dist' ? ans.dist : (ans.time * 60 / st.pace); // durée → distance approx.
  const tol = CFG.tolerance;
  const notes = [];

  // 1) sources en parallèle
  progress('Recherche des parcours…');
  const jobs = [];
  if (st.osm) jobs.push(sourceOSM(S.origin, Math.min(radiusKm, 50), Math.ceil(targetKm / 2) + 2, gen).catch(e => { notes.push('OpenStreetMap indisponible pour le moment (' + e.message + '). Réessaie dans quelques minutes.'); return []; }));
  if (st.pdesi) jobs.push(sourcePDESI().catch(e => { notes.push('Source Isère indisponible (' + e.message + ').'); return []; }));
  if (st.geotrek) jobs.push(sourceGeotrek(S.origin, radiusKm).catch(e => { notes.push('Source Geotrek indisponible (' + e.message + ').'); return []; }));
  let iso = null;
  if (ans.access === 'car') jobs.push(isochrone(S.origin, ans.driveMax).then(g => { iso = g; return []; }).catch(() => { notes.push('Temps de trajet : calcul de zone indisponible, filtre sur le rayon seulement.'); return []; }));
  const all = (await Promise.all(jobs)).flat();
  if (gen !== S.gen) return;

  // 2) construction des parcours + préfiltre
  progress(`${all.length} itinéraires trouvés, filtrage…`);
  let cands = [];
  const seen = new Set();
  for (const r of all) {
    if (seen.has(r.uid)) continue; seen.add(r.uid);
    const c = buildCourse(r, ans, targetKm);
    if (!c) continue;
    if (c.startDist > radiusKm * 1000) continue;
    const km = c.lengthM / 1000;
    if (ans.goal === 'dist' && Math.abs(km - ans.dist) > ans.dist * tol) continue;
    const dGuess = r.knownDplus && !c.truncated && c.kind === 'loop' ? r.knownDplus : km * st.refDplus;
    const tGuess = estTimeMin(km, dGuess);
    if (ans.goal === 'time' && Math.abs(tGuess - ans.time) > ans.time * 0.45) continue;
    const startPt = c.out[0];
    if (iso && !pointInGeom(startPt, iso)) continue;
    cands.push({ route: r, course: c, km, startPt, prelim: Math.abs((ans.goal === 'dist' ? km / ans.dist : tGuess / ans.time) - 1) });
  }
  cands.sort((a, b) => a.prelim - b.prelim);
  cands = cands.slice(0, CFG.maxElevationCandidates);

  // 3) altitude réelle (IGN RGE ALTI) sur le parcours retenu
  let done = 0;
  await Promise.all(cands.map(async c => {
    try {
      const n = Math.max(40, Math.min(400, Math.round(c.course.oneWay.length > 1 ? lineLen(c.course.oneWay) / 60 : 40)));
      const pts = resample(c.course.oneWay, n);
      let eles;
      if (c.route.hasZ) eles = pts.map(p => p[2]);
      else eles = await elevations(pts);
      c.profileOneWay = pts.map((p, i) => ({ d: p[3], e: eles[i], lon: p[0], lat: p[1] }));
      const { up, down } = dplusOf(eles);
      c.dplus = c.course.kind === 'oab' ? up + down : up;
      const valid = eles.filter(e => e != null);
      c.maxAlt = valid.length ? Math.max(...valid) : null;
      c.minAlt = valid.length ? Math.min(...valid) : null;
      const hi = c.profileOneWay.reduce((b, p) => (p.e != null && (b == null || p.e > b.e) ? p : b), null);
      c.highPt = hi ? [hi.lon, hi.lat] : null;
    } catch { c.dplus = c.route.knownDplus ?? null; }
    done++; if (gen === S.gen) progress(`Calcul du dénivelé (${done}/${cands.length})…`);
  }));
  if (gen !== S.gen) return;

  // 4) filtres stricts + score
  const terrainOf = c => c.route.stats?.terrain || (c.route.source === 'pdesi' ? 'trail' : 'unknown');
  const res = [];
  for (const c of cands) {
    if (c.dplus == null) continue;
    if (c.dplus < ans.dplusMin - 50 || c.dplus > ans.dplusMax + 50) continue;
    const terr = terrainOf(c);
    c.terrain = terr;
    c.timeMin = estTimeMin(c.km, c.dplus, terr);
    if (ans.goal === 'time' && Math.abs(c.timeMin - ans.time) > ans.time * tol) continue;
    if (ans.terrain !== 'any' && ['smooth', 'tech'].includes(terr) && terr !== ans.terrain) continue;
    if (ans.terrain === 'smooth' && terr === 'mixed' && (c.route.stats?.technical || 0) > 0.2) continue;
    c.conf = confidence(c);
    const goalErr = ans.goal === 'dist' ? Math.abs(c.km / ans.dist - 1) : Math.abs(c.timeMin / ans.time - 1);
    let score = 100 - goalErr * 120 + c.conf.score * 6 - (c.course.startDist / 1000) * (ans.access === 'foot' ? 6 : 0.6);
    if (ans.terrain !== 'any') score += terr === ans.terrain ? 10 : -8;
    if (c.route.stats?.alpine > 0.15) score -= 15;
    if (c.route.fragmented) score -= 8;
    c.score = score;
    res.push(c);
  }
  res.sort((a, b) => b.score - a.score);
  S.results = res.slice(0, CFG.maxResults);
  progress(null);

  const sum = `${S.results.length} parcours retenus sur ${all.length} itinéraires examinés autour de ${S.origin.label}.`;
  $('#resultsSummary').innerHTML = esc(sum) + (notes.length ? `<div class="warn small">${notes.map(esc).join('<br>')}</div>` : '') +
    (S.results.length ? '' : `<p>Aucun parcours ne correspond. Essaie d'élargir le rayon, la tolérance de D+ ou le format « Indifférent ».</p>`);
  renderResults();

  // 5) temps de trajet réel pour les résultats affichés
  if (ans.access === 'car') {
    for (const c of S.results) {
      if (gen !== S.gen) return;
      try { c.drive = await driveRoute(S.origin, c.startPt); } catch { c.drive = null; }
      updateCard(c);
    }
  }
}

function confidence(c) {
  const r = c.route, reasons = [];
  let score = 0;
  if (r.marked) { score++; reasons.push('✓ ' + (r.markedLabel || 'balisé')); } else reasons.push('✗ balisage non renseigné');
  if (r.stats) {
    if (r.stats.tagged >= 0.6) { score++; reasons.push(`✓ surface renseignée sur ${Math.round(r.stats.tagged * 100)} % du tracé`); }
    else reasons.push(`✗ surface renseignée sur ${Math.round(r.stats.tagged * 100)} % seulement`);
  } else if (r.source === 'pdesi') { score++; reasons.push('✓ parcours conçu pour le trail'); }
  else if (r.source === 'geotrek') { score++; reasons.push('✓ fiche officielle du parc'); }
  const age = yearsSince(r.dataDate);
  if (age != null && age < 3) { score++; reasons.push(`✓ donnée mise à jour le ${new Date(r.dataDate).toLocaleDateString('fr-FR')}`); }
  else if (age != null) reasons.push(`✗ donnée datée du ${new Date(r.dataDate).toLocaleDateString('fr-FR')}`);
  else reasons.push('✗ date de mise à jour inconnue');
  if (r.fragmented) { score = Math.max(0, score - 1); reasons.push('✗ tracé fragmenté dans la source (vérifie la continuité)'); }
  const level = score >= 3 ? 'Élevée' : score === 2 ? 'Moyenne' : 'Faible';
  return { score, level, reasons };
}

function runnability(c) {
  const s = c.route.stats;
  if (c.route.source === 'pdesi') return { label: 'Courable (parcours trail officiel)', cls: 'ok' };
  if (!s) return { label: 'Courabilité non renseignée (fiche de randonnée)', cls: 'mid' };
  if (s.alpine > 0.15) return { label: 'Peu courable : passages alpins (T4+) sur ' + Math.round(s.alpine * 100) + ' %', cls: 'bad' };
  if (s.alpine > 0) return { label: 'Courable avec passages exposés à marcher', cls: 'mid' };
  if (s.technical > 0.4) return { label: 'Courable, très technique', cls: 'mid' };
  return { label: 'Courable', cls: 'ok' };
}

function terrainLabel(t) {
  return { smooth: 'Roulant', tech: 'Technique', mixed: 'Mixte', trail: 'Sentier trail', unknown: 'Terrain non renseigné' }[t] || t;
}

function warnings(c) {
  const w = [];
  const m = new Date().getMonth() + 1;
  if (c.maxAlt != null && c.maxAlt > 1000 && (m >= 11 || m <= 4)) w.push(`❄️ Point haut à ${Math.round(c.maxAlt)} m : neige ou verglas probables en cette saison.`);
  if (m >= 9 || m <= 2) w.push('🦌 Saison de chasse : battues possibles (souvent mercredi et week-end), suis les panneaux.');
  if (c.route.stats?.priv > 0) w.push(`🚧 ${Math.max(1, Math.round(c.route.stats.priv * 100))} % du tracé sur des voies marquées privées ou interdites dans OSM.`);
  if (c.route.stats?.alpine > 0) w.push('⛰️ Passages de montagne exigeants (échelle CAS T3 ou plus).');
  if (c.route.fragmented) w.push('🧩 Le tracé est fragmenté dans la source : certaines portions peuvent manquer.');
  if (c.course.truncated) w.push(`↩️ Aller-retour : demi-tour au km ${(c.course.turnAt / 1000).toFixed(1).replace('.', ',')} de l’itinéraire.`);
  return w;
}

// ================================================================ RENDER
function showScreen(name) {
  for (const s of ['form', 'results', 'detail']) $('#screen-' + s).hidden = s !== name;
  $('#backBtn').hidden = name === 'form';
  $('#title').textContent = name === 'detail' ? 'Parcours' : name === 'results' ? 'Résultats' : 'Trouve ton trail';
  window.scrollTo(0, 0);
}

function renderResults() {
  const ul = $('#results'); ul.innerHTML = '';
  S.results.forEach((c, idx) => {
    const li = document.createElement('li');
    li.className = 'result'; li.dataset.idx = idx; li.id = 'card-' + idx;
    li.innerHTML = cardHTML(c);
    li.addEventListener('click', () => openDetail(idx));
    ul.appendChild(li);
  });
}
function cardHTML(c) {
  const ru = runnability(c);
  const kind = c.course.kind === 'loop' ? '🔁 Boucle' : '↔︎ Aller-retour';
  const access = S.answers.access === 'car'
    ? (c.drive ? `🚗 ${Math.round(c.drive.min)} min (${Math.round(c.drive.km)} km)` : `🚗 ~${Math.round(c.course.startDist / 1000)} km à vol d’oiseau`)
    : `👟 départ à ${fmtKm(c.course.startDist)}`;
  return `<div class="r-head"><b>${esc(c.route.name)}</b><span class="badge src-${c.route.source}">${esc(c.route.source === 'osm' ? 'OSM' : c.route.source === 'pdesi' ? 'Isère' : 'Geotrek')}</span></div>
  <div class="r-stats"><span>${fmtKm(c.km * 1000)}</span><span>${Math.round(c.dplus)} m D+</span><span>⏱ ${fmtDur(c.timeMin)}</span><span>${kind}</span></div>
  <div class="r-meta"><span>${access}</span><span>${terrainLabel(c.terrain)}</span><span class="conf conf-${c.conf.score}">Confiance ${c.conf.level.toLowerCase()}</span></div>
  <div class="r-run ${ru.cls}">${esc(ru.label)}</div>`;
}
function updateCard(c) {
  const idx = S.results.indexOf(c); const el = $('#card-' + idx);
  if (el) el.innerHTML = cardHTML(c);
}

function renderSeeAlso() {
  const o = S.origin;
  $('#seeAlso').innerHTML = `<h2>Voir aussi (liens externes)</h2>
  <p class="hint">Ces sites n’ont pas d’accès ouvert pour une application : ils ne sont pas interrogés automatiquement.</p>
  <div class="links">
   <a target="_blank" rel="noopener" href="https://hiking.waymarkedtrails.org/#?map=12/${o.lat.toFixed(4)}/${o.lon.toFixed(4)}">Waymarked Trails (carte des sentiers balisés)</a>
   <a target="_blank" rel="noopener" href="https://isereoutdoor.fr/">Isère Outdoor</a>
   <a target="_blank" rel="noopener" href="https://rando.parc-du-vercors.fr/">Vercors Rando (Geotrek)</a>
   <a target="_blank" rel="noopener" href="https://www.visorando.com/">Visorando</a>
   <a target="_blank" rel="noopener" href="https://www.komoot.com/fr-fr/discover">Komoot</a>
   <a target="_blank" rel="noopener" href="https://fr.wikiloc.com/">Wikiloc</a>
   <a target="_blank" rel="noopener" href="https://www.outdooractive.com/fr/">Outdooractive</a>
  </div>`;
}

let mapLayers = [];
function ensureMap() {
  if (S.map) return S.map;
  const ign = L.tileLayer('https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/png',
    { maxZoom: 19, attribution: '© IGN Géoplateforme' });
  const otm = L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', { maxZoom: 17, subdomains: 'abc', attribution: '© OpenTopoMap (CC-BY-SA) · © OSM' });
  const osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© contributeurs OpenStreetMap' });
  const wmt = L.tileLayer('https://tile.waymarkedtrails.org/hiking/{z}/{x}/{y}.png', { maxZoom: 18, opacity: 0.7, attribution: '© Waymarked Trails' });
  S.map = L.map('map', { layers: [otm], zoomControl: true });
  L.control.layers({ 'Topo (OpenTopoMap)': otm, 'Plan IGN': ign, 'OSM': osm }, { 'Sentiers balisés': wmt }, { collapsed: true }).addTo(S.map);
  L.control.scale({ imperial: false }).addTo(S.map);
  return S.map;
}

async function openDetail(idx) {
  const c = S.results[idx];
  showScreen('detail');
  const map = ensureMap();
  setTimeout(() => map.invalidateSize(), 50);
  mapLayers.forEach(l => map.removeLayer(l)); mapLayers = [];
  const ll = p => [p[1], p[0]];
  const course = L.polyline(c.course.out.map(ll), { color: '#d9480f', weight: 5, opacity: 0.9 }).addTo(map);
  mapLayers.push(course);
  mapLayers.push(L.circleMarker(ll(c.startPt), { radius: 9, color: '#fff', weight: 3, fillColor: '#2b8a3e', fillOpacity: 1 }).addTo(map).bindTooltip('Départ'));
  if (c.course.kind === 'oab') mapLayers.push(L.circleMarker(ll(c.course.oneWay[c.course.oneWay.length - 1]), { radius: 7, color: '#fff', weight: 2, fillColor: '#d9480f', fillOpacity: 1 }).addTo(map).bindTooltip('Demi-tour'));
  mapLayers.push(L.circleMarker([S.origin.lat, S.origin.lon], { radius: 6, color: '#1c7ed6', fillOpacity: 1 }).addTo(map).bindTooltip('Toi'));
  map.fitBounds(course.getBounds(), { padding: [20, 20] });

  renderDetail(c);
  // trajet jusqu'au départ
  if (S.answers.access === 'car') {
    try {
      c.drive = c.drive || await driveRoute(S.origin, c.startPt);
      if (c.drive.coords?.length) { const l = L.polyline(c.drive.coords.map(ll), { color: '#1c7ed6', weight: 3, dashArray: '6 6' }).addTo(map); mapLayers.push(l); }
    } catch { c.drive = null; }
  }
  // neige modélisée au point haut (Open-Meteo, indicatif)
  if (c.highPt && c.maxAlt != null) {
    try {
      const j = await fetchJSON(`https://api.open-meteo.com/v1/forecast?latitude=${c.highPt[1].toFixed(4)}&longitude=${c.highPt[0].toFixed(4)}&elevation=${Math.round(c.maxAlt)}&current=snow_depth,temperature_2m&daily=snowfall_sum&forecast_days=3&timezone=Europe%2FParis`);
      c.snow = { depth: j.current?.snow_depth, temp: j.current?.temperature_2m, fall: j.daily?.snowfall_sum };
    } catch { c.snow = null; }
  }
  if (S.results[idx] === c && !$('#screen-detail').hidden) renderDetail(c);
}

function profileSVG(c) {
  let prof = c.profileOneWay; if (!prof?.length) return '';
  if (c.course.kind === 'oab') { const L = prof[prof.length - 1].d; prof = prof.concat(prof.slice(0, -1).reverse().map(p => ({ ...p, d: 2 * L - p.d }))); }
  const pts = prof.filter(p => p.e != null); if (pts.length < 2) return '';
  const W = 340, H = 110, P = 26;
  const maxD = pts[pts.length - 1].d, minE = Math.min(...pts.map(p => p.e)), maxE = Math.max(...pts.map(p => p.e));
  const x = d => P + (d / maxD) * (W - P - 6), y = e => H - 16 - ((e - minE) / Math.max(1, maxE - minE)) * (H - 30);
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.d).toFixed(1)},${y(p.e).toFixed(1)}`).join('');
  const area = path + `L${x(maxD)},${H - 16}L${x(0)},${H - 16}Z`;
  return `<svg viewBox="0 0 ${W} ${H}" class="profile" role="img" aria-label="Profil altimétrique">
   <path d="${area}" fill="#ffd8a8" opacity=".7"/><path d="${path}" fill="none" stroke="#d9480f" stroke-width="2"/>
   <text x="2" y="${y(maxE) + 4}" font-size="10">${Math.round(maxE)} m</text><text x="2" y="${H - 18}" font-size="10">${Math.round(minE)} m</text>
   <text x="${W - 6}" y="${H - 3}" font-size="10" text-anchor="end">${fmtKm(maxD)}</text></svg>`;
}

function renderDetail(c) {
  const ru = runnability(c), st = c.route.stats;
  const drive = c.drive ? `🚗 ${Math.round(c.drive.min)} min, ${Math.round(c.drive.km)} km${c.drive.endGap > 300 ? ` — le départ est à ~${fmtKm(c.drive.endGap)} de la route la plus proche` : ''}` :
    S.answers.access === 'car' ? '🚗 Calcul du trajet…' : `👟 ${fmtKm(c.course.startDist)} à vol d’oiseau`;
  const dest = `${c.startPt[1].toFixed(5)},${c.startPt[0].toFixed(5)}`;
  const snow = c.snow ? `<li>❄️ Modèle Open-Meteo au point haut (${Math.round(c.maxAlt)} m) : ${c.snow.depth != null ? Math.round(c.snow.depth * 100) + ' cm de neige' : 'neige inconnue'}, ${c.snow.temp != null ? Math.round(c.snow.temp) + ' °C' : ''}${c.snow.fall ? `, chutes prévues sur 3 jours : ${c.snow.fall.map(v => Math.round(v)).join(' / ')} cm` : ''}. Indicatif, ne remplace pas un bulletin.</li>` : '';
  const surf = st ? `<p class="small">Revêtement (OSM) : bitume ${Math.round(st.paved * 100)} % · piste ${Math.round(st.track * 100)} % · sentier ${Math.round(st.path * 100)} % · technique ${Math.round(st.technical * 100)} %</p>` : '';
  $('#detail').innerHTML = `
   <h2>${esc(c.route.name)}</h2>
   ${c.route.sub && c.route.sub !== c.route.name ? `<p class="muted">${esc(c.route.sub)}</p>` : ''}
   <div class="r-stats big"><span>${fmtKm(c.km * 1000)}</span><span>${Math.round(c.dplus)} m D+</span><span>⏱ ${fmtDur(c.timeMin * 0.92)} – ${fmtDur(c.timeMin * 1.1)}</span></div>
   <p class="small muted">${c.course.kind === 'loop' ? 'Boucle' : 'Aller-retour'} · ${terrainLabel(c.terrain)} · altitude ${c.minAlt != null ? Math.round(c.minAlt) : '?'}–${c.maxAlt != null ? Math.round(c.maxAlt) : '?'} m · allure ${fmtPace(S.settings.pace)}/km réf.${c.route.knownDplus && c.course.kind === 'loop' ? ` · D+ annoncé par la source : ${c.route.knownDplus} m` : ''}${c.route.difficulty ? ` · difficulté : ${esc(c.route.difficulty)}` : ''}</p>
   ${profileSVG(c)}
   <div class="r-run ${ru.cls}">${esc(ru.label)}</div>
   ${surf}
   <h3>Accès au départ</h3>
   <p>${drive}</p>
   <div class="row wrap">
     <a class="btn secondary" target="_blank" rel="noopener" href="https://maps.apple.com/?daddr=${dest}&dirflg=${S.answers.access === 'car' ? 'd' : 'w'}">Plans</a>
     <a class="btn secondary" target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&destination=${dest}&travelmode=${S.answers.access === 'car' ? 'driving' : 'walking'}">Google Maps</a>
   </div>
   <h3>Source et confiance : ${c.conf.level}</h3>
   <p class="small">Source : <b>${esc(c.route.sourceLabel)}</b> (${esc(c.route.licence)})</p>
   <ul class="small reasons">${c.conf.reasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul>
   <div class="row wrap">${c.route.links.map(l => `<a class="btn ghost" target="_blank" rel="noopener" href="${esc(l.url)}">${esc(l.label)}</a>`).join('')}</div>
   <h3>Avant de partir</h3>
   <ul class="warns">${warnings(c).map(w => `<li>${esc(w)}</li>`).join('')}${snow}
     <li><b>Aucune garantie que ce parcours soit ouvert ou praticable.</b> Fermetures (arrêtés, travaux, coupes de bois, éboulements), neige, propriétés privées : vérifie sur place et respecte la signalisation.</li></ul>
   <button id="gpxBtn" class="btn primary big">⬇︎ Exporter le GPX (Garmin)</button>
   <p class="hint">Sur iPhone : « Partager » → Garmin Connect, ou « Enregistrer dans Fichiers » puis import sur connect.garmin.com → Entraînement → Parcours → Importer.</p>`;
  $('#gpxBtn').onclick = () => exportGPX(c);
}

// ================================================================ GPX
function gpxFor(c) {
  // altitude interpolée depuis le profil échantillonné
  const prof = (c.profileOneWay || []).filter(p => p.e != null);
  const eleAt = d => { if (!prof.length) return null; let i = 0; while (i < prof.length - 1 && prof[i + 1].d < d) i++;
    const a = prof[i], b = prof[i + 1] || a; const f = b.d > a.d ? (d - a.d) / (b.d - a.d) : 0; return a.e + (b.e - a.e) * Math.max(0, Math.min(1, f)); };
  const ow = c.course.oneWay, cd = cumDist(ow);
  let pts = ow.map((p, i) => [p[0], p[1], eleAt(cd[i])]);
  if (c.course.kind === 'oab') pts = pts.concat(pts.slice(0, -1).reverse());
  const name = esc(c.route.name);
  const trk = pts.map(p => `<trkpt lat="${p[1].toFixed(6)}" lon="${p[0].toFixed(6)}">${p[2] != null ? `<ele>${p[2].toFixed(1)}</ele>` : ''}</trkpt>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Trouve ton trail" xmlns="http://www.topografix.com/GPX/1/1">
<metadata><name>${name}</name><desc>${esc(`${c.course.kind === 'loop' ? 'Boucle' : 'Aller-retour'} ${fmtKm(c.km * 1000)}, ${Math.round(c.dplus)} m D+. Source : ${c.route.sourceLabel} (${c.route.licence}). Aucune garantie d'ouverture : vérifier sur place.`)}</desc>
<copyright author="${esc(c.route.licence)}"/></metadata>
<trk><name>${name}</name><type>trail_running</type><trkseg>
${trk}
</trkseg></trk></gpx>`;
}
async function exportGPX(c) {
  const xml = gpxFor(c);
  const fname = (c.route.name || 'parcours').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9 _-]+/g, ' ').trim().replace(/\s+/g, '_').slice(0, 60) + '.gpx';
  const file = new File([xml], fname, { type: 'application/gpx+xml' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: c.route.name }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = fname; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
}

// ================================================================ FORM
function readAnswers() {
  const seg = n => $(`.seg[data-name="${n}"] .on`).dataset.v;
  return {
    access: seg('access'), goal: seg('goal'), shape: seg('shape'), terrain: seg('terrain'),
    radius: +$('#radius').value, driveMax: +$('#driveMax').value, walkMax: +$('#walkMax').value,
    time: +$('#timeTarget').value, dist: +$('#distTarget').value,
    dplusMin: +$('#dplusMin').value || 0, dplusMax: +$('#dplusMax').value || 99999,
  };
}
function applyAnswers(a) {
  for (const n of ['access', 'goal', 'shape', 'terrain']) if (a[n]) setSeg(n, a[n]);
  for (const [id, k] of [['radius', 'radius'], ['driveMax', 'driveMax'], ['walkMax', 'walkMax'], ['timeTarget', 'time'], ['distTarget', 'dist'], ['dplusMin', 'dplusMin'], ['dplusMax', 'dplusMax']])
    if (a[k] != null && isFinite(a[k]) && a[k] < 99999) $('#' + id).value = a[k];
  syncOutputs();
}
function setSeg(name, v) {
  const seg = $(`.seg[data-name="${name}"]`);
  $$('button', seg).forEach(b => b.classList.toggle('on', b.dataset.v === v));
  $$(`[data-show^="${name}="]`).forEach(el => el.hidden = el.dataset.show !== `${name}=${v}`);
}
function syncOutputs() {
  $('#radiusOut').value = $('#radius').value; $('#driveOut').value = $('#driveMax').value;
  $('#walkOut').value = String($('#walkMax').value).replace('.', ',');
  $('#timeOut').value = fmtDur(+$('#timeTarget').value); $('#distOut').value = $('#distTarget').value;
}
function setOrigin(o) {
  S.origin = o;
  $('#originLabel').textContent = '📌 ' + o.label;
  try { localStorage.setItem('tt-origin', JSON.stringify(o)); } catch {}
}

function initForm() {
  $$('.seg').forEach(seg => seg.addEventListener('click', e => { const b = e.target.closest('button'); if (b) setSeg(seg.dataset.name, b.dataset.v); }));
  $$('input[type=range]').forEach(i => i.addEventListener('input', syncOutputs));
  try { const a = JSON.parse(localStorage.getItem('tt-answers') || 'null'); if (a) applyAnswers(a); } catch {}
  try { const o = JSON.parse(localStorage.getItem('tt-origin') || 'null'); if (o) setOrigin(o); } catch {}
  syncOutputs();

  $('#geoBtn').onclick = () => {
    if (!navigator.geolocation) return alert('Géolocalisation indisponible.');
    $('#originLabel').textContent = 'Localisation…';
    navigator.geolocation.getCurrentPosition(async p => {
      const o = { lat: p.coords.latitude, lon: p.coords.longitude, label: 'ma position' };
      setOrigin(o);
      const lbl = await reverseLabel(o.lat, o.lon); if (lbl) setOrigin({ ...o, label: 'ma position (' + lbl + ')' });
    }, err => { $('#originLabel').textContent = 'Position refusée ou introuvable : tape un lieu.'; }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
  };

  let tmr; const inp = $('#placeInput'), sug = $('#placeSuggest');
  inp.addEventListener('input', () => {
    clearTimeout(tmr); const q = inp.value.trim();
    if (q.length < 3) { sug.hidden = true; return; }
    tmr = setTimeout(async () => {
      try {
        const list = await geocode(q);
        sug.innerHTML = list.map((p, i) => `<li data-i="${i}">${esc(p.label)}</li>`).join('');
        sug.hidden = !list.length;
        $$('li', sug).forEach(li => li.onclick = () => { setOrigin(list[+li.dataset.i]); inp.value = ''; sug.hidden = true; });
      } catch { sug.hidden = true; }
    }, 300);
  });

  $('#form').addEventListener('submit', e => {
    e.preventDefault();
    if (!S.origin) { alert('Choisis d’abord un point de départ (position ou lieu).'); return; }
    S.answers = readAnswers();
    if (S.answers.dplusMin > S.answers.dplusMax) { alert('Le D+ minimum dépasse le maximum.'); return; }
    try { localStorage.setItem('tt-answers', JSON.stringify(S.answers)); } catch {}
    runSearch().catch(err => { progress(null); $('#resultsSummary').innerHTML = `<div class="warn">Erreur : ${esc(err.message)}</div>`; });
  });

  $('#backBtn').onclick = () => { if (!$('#screen-detail').hidden) showScreen('results'); else { S.gen++; progress(null); showScreen('form'); } };

  // réglages
  const dlg = $('#settings');
  $('#settingsBtn').onclick = () => {
    $('#paceInput').value = fmtPace(S.settings.pace); $('#refDplusInput').value = S.settings.refDplus;
    $('#osmChk').checked = S.settings.osm; $('#pdesiChk').checked = S.settings.pdesi; $('#geotrekChk').checked = S.settings.geotrek;
    dlg.showModal();
  };
  dlg.addEventListener('close', () => {
    const p = parsePace($('#paceInput').value); if (p && p > 150 && p < 1500) S.settings.pace = p;
    const r = +$('#refDplusInput').value; if (isFinite(r) && r >= 0 && r <= 150) S.settings.refDplus = r;
    S.settings.osm = $('#osmChk').checked; S.settings.pdesi = $('#pdesiChk').checked; S.settings.geotrek = $('#geotrekChk').checked;
    saveSettings();
  });
  $('#clearCache').onclick = async () => { await cache.clear(); $('#clearCache').textContent = 'Cache vidé ✓'; };
}

initForm();
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
