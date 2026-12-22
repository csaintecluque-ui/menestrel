// Ménestrel — service worker : garde l'appli elle-même sur l'iPhone pour qu'elle s'ouvre sans réseau.
// (La musique hors ligne est gérée à part, par la page.) Change VERSION à chaque mise en ligne.
const VERSION = 'menestrel-app-0.2.0';
const SHELL = [
  './', './index.html', './manifest.webmanifest', './css/app.css',
  './js/main.js', './js/auth.js', './js/drive.js', './js/db.js', './js/audiocache.js', './js/library.js',
  './js/id3.js', './js/player.js', './js/icons.js', './js/demo.js', './js/config.js', './js/store.js', './js/eq.js',
  './js/names.js', './js/tidy.js',
  './icons/favicon.svg', './icons/favicon-app.svg', './icons/seal-menestrel.svg', './icons/favicon-32.png', './icons/seal.svg', './icons/icon-192.png', './icons/icon-512.png', './icons/apple-touch-icon.png',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('menestrel-app-') && k !== VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return; // Google Drive, connexion Google : jamais interceptés
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const key = req.mode === 'navigate' ? './index.html' : req;
    const hit = await cache.match(key, { ignoreSearch: req.mode === 'navigate' });
    const network = fetch(req).then(res => {
      if (res.ok && res.type === 'basic') cache.put(key, res.clone());
      return res;
    }).catch(() => null);
    if (hit) { e.waitUntil(network); return hit; }
    return (await network) || new Response('Hors ligne', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  })());
});
