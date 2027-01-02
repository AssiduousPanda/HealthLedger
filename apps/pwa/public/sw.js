// HealthLedger Companion Service Worker (M5b)
// Caches SAME-ORIGIN static app-shell assets only.
// NEVER caches *.supabase.co or any cross-origin API/Storage response.

const SHELL_CACHE = 'hlv2-pwa-shell-v1';
const SHELL_PRECACHE = ['./', './index.html', './manifest.webmanifest', './icon.svg'];
const CACHEABLE_EXT = /\.(?:html|js|css|wasm|mjs|webmanifest|svg|json|woff2?)$/i;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_PRECACHE))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== SHELL_CACHE).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Strictly skip cross-origin requests (e.g. Supabase Auth, PostgREST, Storage)
  if (url.origin !== self.location.origin) return;

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const clone = res.clone();
            void caches.open(SHELL_CACHE).then((c) => c.put('./index.html', clone));
          }
          return res;
        })
        .catch(() => caches.match('./index.html').then((m) => m || caches.match('./'))),
    );
    return;
  }

  if (!CACHEABLE_EXT.test(url.pathname)) return;

  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res.ok && res.type === 'basic') {
          const clone = res.clone();
          void caches.open(SHELL_CACHE).then((c) => c.put(req, clone));
        }
        return res;
      });
    }),
  );
});
