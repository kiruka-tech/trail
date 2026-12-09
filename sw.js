// Service worker : met en cache l'interface (pas les données des API).
const VERSION = 'balise-v12';
const SHELL = ['./', 'index.html', 'style.css?v=12', 'core.js?v=12', 'app.js?v=12', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/apple-touch-icon.png', 'icons/logo.svg',
  'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.css', 'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js'];

self.addEventListener('install', e => { e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  const isShell = e.request.method === 'GET' && (url.origin === location.origin || url.hostname === 'cdn.jsdelivr.net');
  if (!isShell) return; // API : toujours en direct
  // réseau d'abord (pour recevoir les mises à jour), cache en secours hors ligne
  e.respondWith(fetch(e.request).then(r => { const copy = r.clone(); caches.open(VERSION).then(c => c.put(e.request, copy)); return r; })
    .catch(() => caches.match(e.request)));
});
