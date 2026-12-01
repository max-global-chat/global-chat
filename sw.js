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
var CACHE = 'global-chat-v3';
var SHELL = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-512-maskable.png',
  '/icons/apple-touch-icon-180.png',
  '/icons/favicon-32.png',
  '/og-image.jpg',
  /* E2EE: the Signal WASM module + its JS glue, so encryption works
     offline too (the module script fetches them same-origin). */
  '/signal_wasm.js',
  '/signal_wasm_bg.wasm'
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
        return caches.match('/index.html');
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

/* Web Push (see the Notifications section in index.html): a push
   event carries a payload the push service already decrypted for
   this device (the sender encrypted it to this subscription's
   p256dh key). Only a payload that validates for this group
   (g === 'max-global-chat-v1', string from/preview) shows a
   notification; anything else — data-less, wrong group, malformed
   — is ignored silently: no notification, no error. The tag
   collapses repeats so a flood shows the latest with a count,
   same as the in-page notifications. */
var PUSH_GROUP = 'max-global-chat-v1';
var pushCount = 0;
self.addEventListener('push', function (e) {
  var data = null;
  try { if (e.data) data = e.data.json(); } catch (err) { data = null; }
  if (!data || data.g !== PUSH_GROUP || typeof data.from !== 'string' || typeof data.preview !== 'string') return;
  pushCount++;
  var title = (typeof data.t === 'string' && data.t) ? data.t : 'Global Chat';
  var body = pushCount > 1
    ? (pushCount + ' new messages · ' + data.from + ': ' + data.preview)
    : (data.from + ': ' + data.preview);
  var show = self.registration.showNotification(title, {
    body: body, tag: 'gc-group',
    icon: '/icons/icon-192.png', badge: '/icons/favicon-32.png'
  });
  if (e.waitUntil) e.waitUntil(show);
});

/* Tapping a notification focuses the app if it is open, or opens
   it if it is not — same behaviour for Layer 1 (in-page) and
   Layer 2 (push) notifications, since both use the same tag. */
self.addEventListener('notificationclick', function (e) {
  if (e.notification && e.notification.close) e.notification.close();
  pushCount = 0;
  var open = self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) {
      if (list[i].url && list[i].url.indexOf(self.location.origin) === 0) {
        if (list[i].focus) return list[i].focus();
      }
    }
    if (self.clients.openWindow) return self.clients.openWindow('/');
  });
  if (e.waitUntil) e.waitUntil(open);
});
