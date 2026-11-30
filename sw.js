/* Global Chat service worker.
   What it does: precache the app SHELL (the single HTML page, manifest
   and icons) so the app opens instantly on repeat visits, even with a
   slow or absent connection. The shell is the only thing cached.
   What it NEVER caches: live chat data. Nostr relays, MQTT brokers and
   Blossom are all cross-origin and are passed through untouched, and
   non-GET requests are never intercepted. The HTML shell itself is
   network-first (never cache-first), so a new deploy reaches everyone
   on their next visit instead of serving a stale copy forever.
   Bump CACHE when the shell changes; activate() deletes every older
   cache, and skipWaiting + clients.claim() make the new worker take
   over without waiting for all tabs to close. */
var CACHE = 'global-chat-v1';
var SHELL = [
  '/global-chat/',
  '/global-chat/index.html',
  '/global-chat/manifest.webmanifest',
  '/global-chat/icons/icon-192.png',
  '/global-chat/icons/icon-512.png',
  '/global-chat/icons/icon-512-maskable.png',
  '/global-chat/icons/apple-touch-icon-180.png',
  '/global-chat/icons/favicon-32.png',
  '/global-chat/og-image.jpg'
];

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.open(CACHE).then(function (c) { return c.addAll(SHELL); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k !== CACHE; })
        .map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (e) {
  if (e.request.method !== 'GET') return;              /* POST etc: network-only */
  var url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;     /* cross-origin (Nostr/MQTT/Blossom): network-only, never cached */
  if (e.request.mode === 'navigate') {
    /* HTML shell: network-first, cached copy only as a fallback. */
    e.respondWith(
      fetch(e.request).then(function (r) {
        if (r && r.ok) {
          var copy = r.clone();
          caches.open(CACHE).then(function (c) { c.put(e.request, copy); });
        }
        return r;
      }).catch(function () {
        return caches.match('/global-chat/index.html');
      })
    );
    return;
  }
  /* Versioned same-origin static assets (icons, manifest, image): cache-first. */
  e.respondWith(
    caches.match(e.request).then(function (hit) {
      return hit || fetch(e.request);
    })
  );
});
