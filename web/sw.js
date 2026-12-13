/* KIE service worker: makes the app installable and lets it open with no connection.
   App files: served from cache instantly and refreshed in the background.
   API calls: always go to the network (the app falls back to on-device data itself). */
const CACHE = 'kie-v6';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'audio.js', 'offline.js', 'local.js', 'phone-agent.js', 'voice-id.js', 'manifest.json',
  'logo.png', 'favicon.ico', 'icons/favicon-64.png', 'icons/icon-192.png', 'icons/icon-512.png',
  'icons/maskable-512.png', 'icons/apple-touch-icon.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('kie-v') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;

  // Page navigations: try the network briefly, otherwise the cached app.
  if (req.mode === 'navigate') {
    e.respondWith(
      Promise.race([fetch(req), new Promise((_, rej) => setTimeout(rej, 3500))])
        .then((r) => { const copy = r.clone(); caches.open(CACHE).then((c) => c.put('./', copy)); return r; })
        .catch(() => caches.match('./').then((r) => r || caches.match('index.html')))
    );
    return;
  }

  // Other app files: stale-while-revalidate.
  e.respondWith(caches.open(CACHE).then(async (cache) => {
    const cached = await cache.match(req);
    const fresh = fetch(req).then((r) => { if (r.ok) cache.put(req, r.clone()); return r; }).catch(() => cached);
    return cached || fresh;
  }));
});
