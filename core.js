/* core.js — fonctions partagées entre l'application (navigateur) et le script
   de construction de la base (Node, GitHub Actions). Aucune dépendance au DOM. */
'use strict';

const R_EARTH = 6371008.8;
function hav(a, b) { // a,b = [lon,lat]
  const toR = Math.PI / 180;
  const dLat = (b[1] - a[1]) * toR, dLon = (b[0] - a[0]) * toR;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * toR) * Math.cos(b[1] * toR) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.sqrt(s));
}
function lineLen(c) { let d = 0; for (let i = 1; i < c.length; i++) d += hav(c[i - 1], c[i]); return d; }
function cumDist(c) { const out = [0]; for (let i = 1; i < c.length; i++) out.push(out[i - 1] + hav(c[i - 1], c[i])); return out; }

// ---------- polyligne encodée (format Google, précision 1e-5)
function encodePolyline(coords) {
  let lastLat = 0, lastLon = 0, out = '';
  const enc = v => { v = v < 0 ? ~(v << 1) : v << 1; let s = ''; while (v >= 0x20) { s += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; } return s + String.fromCharCode(v + 63); };
  for (const [lon, lat] of coords) {
    const la = Math.round(lat * 1e5), lo = Math.round(lon * 1e5);
    out += enc(la - lastLat) + enc(lo - lastLon); lastLat = la; lastLon = lo;
  }
  return out;
}
function decodePolyline(str) {
  const out = []; let i = 0, lat = 0, lon = 0;
  const dec = () => { let r = 0, s = 0, b; do { b = str.charCodeAt(i++) - 63; r |= (b & 0x1f) << s; s += 5; } while (b >= 0x20); return r & 1 ? ~(r >> 1) : r >> 1; };
  while (i < str.length) { lat += dec(); lon += dec(); out.push([lon / 1e5, lat / 1e5]); }
  return out;
}

// ---------- simplification Douglas-Peucker (tolérance en mètres)
function simplify(pts, tol) {
  if (pts.length < 3) return pts.slice();
  const lat0 = pts[0][1] * Math.PI / 180, kx = 111320 * Math.cos(lat0), ky = 110540;
  const P = pts.map(p => [p[0] * kx, p[1] * ky]);
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop(); let idx = -1, max = tol;
    const [x1, y1] = P[a], [x2, y2] = P[b], dx = x2 - x1, dy = y2 - y1, L2 = dx * dx + dy * dy;
    for (let i = a + 1; i < b; i++) {
      const [x, y] = P[i];
      let t = L2 ? ((x - x1) * dx + (y - y1) * dy) / L2 : 0; t = Math.max(0, Math.min(1, t));
      const d = Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
      if (d > max) { max = d; idx = i; }
    }
    if (idx > 0) { keep[idx] = 1; stack.push([a, idx], [idx, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

// ---------- relie les tronçons d'une relation / multiligne en une ligne continue
function chainWays(ways) {
  const TOL = 35;
  let segs = ways.map(w => w.pts.slice());
  const totalLen = segs.reduce((s, c) => s + lineLen(c), 0);
  const ordered = []; let cur = null;
  for (const s of segs) {
    if (!cur) { cur = s; continue; }
    const end = cur[cur.length - 1], start = cur[0];
    if (hav(end, s[0]) < TOL) cur = cur.concat(s.slice(1));
    else if (hav(end, s[s.length - 1]) < TOL) cur = cur.concat(s.slice().reverse().slice(1));
    else if (hav(start, s[s.length - 1]) < TOL) cur = s.concat(cur.slice(1));
    else if (hav(start, s[0]) < TOL) cur = s.slice().reverse().concat(cur.slice(1));
    else { ordered.push(cur); cur = s; }
  }
  if (cur) ordered.push(cur);
  segs = ordered;
  let merged = true, guard = 0;
  while (merged && segs.length > 1 && guard++ < 400) {
    merged = false;
    outer: for (let i = 0; i < segs.length; i++) for (let j = 0; j < segs.length; j++) {
      if (i === j) continue;
      const a = segs[i], b = segs[j], aE = a[a.length - 1];
      let m = null;
      if (hav(aE, b[0]) < TOL) m = a.concat(b.slice(1));
      else if (hav(aE, b[b.length - 1]) < TOL) m = a.concat(b.slice().reverse().slice(1));
      if (m) { segs[i] = m; segs.splice(j, 1); merged = true; break outer; }
    }
  }
  let main = segs[0], mainLen = lineLen(main);
  for (const s of segs) { const l = lineLen(s); if (l > mainLen) { main = s; mainLen = l; } }
  return { main, totalLen, mainLen };
}

// ---------- statistiques de terrain à partir des étiquettes OSM
const ALPINE = new Set(['demanding_mountain_hiking', 'alpine_hiking', 'demanding_alpine_hiking', 'difficult_alpine_hiking']);
const PAVED = new Set(['asphalt', 'paved', 'concrete', 'paving_stones', 'sett', 'concrete:plates', 'concrete:lanes', 'chipseal']);
const ROLL = new Set(['compacted', 'fine_gravel', 'gravel', 'unpaved', 'dirt', 'earth', 'ground', 'grass']);
const ROCKY = new Set(['rock', 'scree', 'stone', 'pebblestone', 'roots', 'bare_rock']);
const ROADS = new Set(['residential', 'unclassified', 'tertiary', 'secondary', 'primary', 'service', 'living_street', 'road', 'trunk']);
function wayStats(ways, wayTags) {
  const s = { len: 0, paved: 0, track: 0, path: 0, technical: 0, alpine: 0, priv: 0, tagged: 0 };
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
    if (/^(private|no)$/.test(t.access || '') || /^(private|no)$/.test(t.foot || '')) s.priv += L;
  }
  const f = k => s.len ? +(s[k] / s.len).toFixed(3) : 0;
  const r = { paved: f('paved'), track: f('track'), path: f('path'), technical: f('technical'), alpine: f('alpine'), priv: f('priv'), tagged: f('tagged') };
  r.terrain = r.technical > 0.25 ? 'tech' : (r.paved + r.track > 0.6 && r.technical < 0.1) ? 'smooth' : 'mixed';
  return r;
}

function dplusOf(eles, thr = 3) {
  let up = 0, down = 0, last = null;
  for (const e of eles) { if (e == null) continue; if (last == null) { last = e; continue; }
    if (e - last >= thr) { up += e - last; last = e; } else if (last - e >= thr) { down += last - e; last = e; } }
  return { up, down };
}

// points régulièrement espacés de `step` mètres le long d'une ligne
function samplesEvery(line, step) {
  const cd = cumDist(line), total = cd[cd.length - 1];
  const n = Math.max(2, Math.floor(total / step) + 1); const out = []; let j = 0;
  for (let k = 0; k < n; k++) {
    const s = Math.min(total, k * step);
    while (j < cd.length - 2 && cd[j + 1] < s) j++;
    const seg = cd[j + 1] - cd[j] || 1, f = Math.min(1, Math.max(0, (s - cd[j]) / seg));
    const a = line[j], b = line[j + 1] || a;
    out.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] != null && b[2] != null ? a[2] + (b[2] - a[2]) * f : undefined]);
  }
  return out;
}

// ================================================================ NORMALISATION DES SOURCES
const NETWORK_FR = { lwn: 'PR / local', rwn: 'régional', nwn: 'GR / national', iwn: 'international' };

function routesFromOverpass(data) {
  const wayTags = new Map();
  for (const e of data.elements) if (e.type === 'way') wayTags.set(e.id, e.tags || {});
  const routes = [];
  for (const rel of data.elements) {
    if (rel.type !== 'relation') continue;
    const t = rel.tags || {};
    if (t.disused === 'yes' || t.abandoned === 'yes' || t.state === 'proposed' || t['network:type'] === 'node_network') continue;
    const members = (rel.members || []).filter(m => m.type === 'way' && Array.isArray(m.geometry) && !/^(alternative|excursion|approach|platform|connection)$/.test(m.role || ''));
    const ways = [];
    for (const m of members) { // géométrie découpée à la zone : les points hors zone valent null
      let piece = [];
      for (const g of m.geometry) { if (g) piece.push([g.lon, g.lat]); else { if (piece.length > 1) ways.push({ ref: m.ref, pts: piece }); piece = []; } }
      if (piece.length > 1) ways.push({ ref: m.ref, pts: piece });
    }
    if (!ways.length) continue;
    const { main, totalLen, mainLen } = chainWays(ways);
    if (mainLen < 1500) continue;
    const network = NETWORK_FR[t.network] || null;
    routes.push({
      uid: 'osm-' + rel.id, source: 'osm', sourceLabel: 'OpenStreetMap', id: rel.id,
      name: t.name || t.ref || [t.from, t.to].filter(Boolean).join(' → ') || `Itinéraire OSM ${rel.id}`,
      line: main, fragmented: mainLen < 0.85 * totalLen, isLoop: hav(main[0], main[main.length - 1]) < 200,
      knownDplus: null, stats: wayStats(ways, wayTags), dataDate: rel.timestamp,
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

function routesFromPDESI(data) {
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
      knownDplus: +r.denivele_parcours || null, difficulty: r.difficulte, stats: null, dataDate: '2025-07-03',
      marked: true, markedLabel: 'parcours trail inscrit au PDESI (espace trail)', naturalStart: true, runnable: true,
      links: [{ label: 'Isère Outdoor (topos officiels)', url: 'https://isereoutdoor.fr/' },
              { label: 'Jeu de données (data.gouv.fr)', url: 'https://www.data.gouv.fr/datasets/pdesi-trail' }],
      licence: 'Département de l’Isère, Licence Ouverte 2.0',
    });
  }
  return routes;
}

const GEOTREK = [
  { key: 'ecrins', name: 'Parc national des Écrins (Geotrek)', api: 'https://geotrek-admin.ecrins-parcnational.fr/api/v2',
    portal: 'https://rando.ecrins-parcnational.fr', bbox: [5.75, 44.55, 6.65, 45.15], practices: '4,8', trailPractice: 8,
    licence: 'Parc national des Écrins, Licence Ouverte 2.0' },
  { key: 'hautjura', name: 'Parc naturel régional du Haut-Jura (Geotrek)', api: 'https://randoadmin.parc-haut-jura.fr/api/v2',
    portal: 'https://randonature.parc-haut-jura.fr', bbox: [5.45, 46.05, 6.35, 46.85], practices: '1,8', trailPractice: 8,
    licence: 'PNR du Haut-Jura (API publique, licence non précisée : usage personnel)' },
];
function routesFromGeotrek(inst, list) {
  const out = [];
  for (const t of list) {
    if (t.published === false || !t.geometry) continue;
    const g = t.geometry; const line = (g.type === 'LineString' ? g.coordinates : g.coordinates.flat()).map(c => [c[0], c[1], c[2]]);
    if (line.length < 2 || lineLen(line) < 1500) continue;
    const name = typeof t.name === 'object' ? (t.name.fr || Object.values(t.name)[0]) : t.name;
    const dep = typeof t.departure === 'object' ? t.departure?.fr : t.departure;
    out.push({
      uid: `gt-${inst.key}-${t.id}`, source: 'geotrek', sourceLabel: inst.name, id: t.id, name, sub: dep || null,
      line, fragmented: false, isLoop: hav(line[0], line[line.length - 1]) < 250,
      knownDplus: t.ascent || null, stats: null, dataDate: t.update_datetime || null,
      marked: true, markedLabel: 'itinéraire géré par le parc', naturalStart: true,
      runnable: t.practice === inst.trailPractice || undefined,
      links: [{ label: 'Fiche sur le portail du parc', url: `${inst.portal}/trek/${t.id}` }, ...(t.gpx ? [{ label: 'GPX officiel', url: t.gpx }] : [])],
      licence: inst.licence,
    });
  }
  return out;
}
const GEOTREK_FIELDS = 'id,name,length_2d,ascent,descent,route,practice,difficulty,departure,geometry,gpx,update_datetime,published';

// Département de l'Ain — PDIPR (ArcGIS, Licence Ouverte 2.0)
const AIN = { url: 'https://geodata.ain.fr/server/rest/services/Hosted/externe_BDR_RD_AXE/FeatureServer/101/query', bbox: [4.7, 45.6, 6.2, 46.55] };
function routesFromAin(fc) {
  const out = [];
  for (const f of fc.features || []) {
    const p = f.properties || {}, g = f.geometry; if (!g || p.g_diffusion === 'NON') continue;
    const parts = g.type === 'MultiLineString' ? g.coordinates : [g.coordinates];
    const ways = parts.map((c, i) => ({ ref: i, pts: c.map(x => [x[0], x[1]]) })).filter(w => w.pts.length > 1);
    if (!ways.length) continue;
    const { main, totalLen, mainLen } = chainWays(ways);
    if (mainLen < 1500) continue;
    const goudron = typeof p.g_prc_goudron === 'number' ? p.g_prc_goudron : null;
    out.push({
      uid: 'ain-' + (p.globalid || p.objectid), source: 'ain', sourceLabel: 'Département de l’Ain — PDIPR', id: p.objectid,
      name: p.g_nom_iti || String(p.nom || '').replace(/_/g, ' '), sub: p.g_pt_dep ? `Départ : ${p.g_pt_dep}${p.g_com_dep ? ' (' + p.g_com_dep + ')' : ''}` : null,
      line: main, fragmented: mainLen < 0.85 * totalLen, isLoop: hav(main[0], main[main.length - 1]) < 250,
      knownDplus: p.deniv_num || null, difficulty: p.g_niveau, dataDate: '2026-02-05',
      stats: goudron != null ? { paved: goudron, track: 0, path: 1 - goudron, technical: 0, alpine: 0, priv: 0, tagged: 0, terrain: goudron > 0.5 ? 'smooth' : 'mixed', partial: true } : null,
      snowNote: /neige/i.test(p.g_contrainte || '') ? 'Itinéraire signalé « contrainte neige » par le Département.' : null,
      marked: !!p.g_balisage, markedLabel: p.g_balisage ? `balisé (${p.g_balisage})` : null, naturalStart: true,
      links: [{ label: 'Jeu de données (data.gouv.fr)', url: 'https://www.data.gouv.fr/datasets/pdipr-itineraire' }],
      licence: 'Département de l’Ain, Licence Ouverte 2.0',
    });
  }
  return out;
}

// requête Overpass pour une zone (cercle) avec géométrie découpée au cadre
function overpassQuery(lat, lon, radiusKm, clipKm) {
  const pad = clipKm / 111, padLon = pad / Math.cos(lat * Math.PI / 180);
  const bb = [lat - pad, lon - padLon, lat + pad, lon + padLon].map(v => v.toFixed(4)).join(',');
  return `[out:json][timeout:180];
rel(around:${Math.round(radiusKm * 1000)},${lat},${lon})["type"="route"]["route"~"^(hiking|foot|running|walking|fitness_trail)$"][!"network:type"]->.r;
.r out geom(${bb}) tags meta;
way(r.r)(${bb});
out tags;`;
}

if (typeof module !== 'undefined') module.exports = { hav, lineLen, cumDist, encodePolyline, decodePolyline, simplify, chainWays, wayStats, dplusOf, samplesEvery, routesFromOverpass, routesFromPDESI, routesFromGeotrek, routesFromAin, GEOTREK, GEOTREK_FIELDS, AIN, overpassQuery };
