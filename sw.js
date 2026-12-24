const SHELL_CACHE = 'horizon-shell-v4';
const ASSET_CACHE = 'horizon-assets-v1';

const SHELL_URLS = ['/styles.css', '/favicon.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_URLS).catch(() => {})).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== SHELL_CACHE && k !== ASSET_CACHE)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const p = url.pathname;

  // Never cache dynamic API state/system/search endpoints or sw.js itself
  if (p === '/sw.js' || p === '/api/state' || p === '/api/system' || p === '/api/bing' || p === '/api/unsplash' || p === '/api/wallhaven' || p === '/healthz') {
    return;
  }

  // Static images, favicons, wallpapers: Cache-First (instant from disk/memory)
  if (
    p === '/api/favicon' ||
    p === '/api/bing-image' ||
    p.startsWith('/wallpapers/') ||
    p.startsWith('/data/wallpapers/') ||
    p === '/favicon.ico' ||
    p === '/favicon.png' ||
    p === '/apple-touch-icon.png'
  ) {
    event.respondWith(
      caches.open(ASSET_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        if (cached) return cached;
        const resp = await fetch(req);
        if (resp && resp.ok && resp.type === 'basic' && !resp.redirected) {
          cache.put(req, resp.clone()).catch(() => {});
        }
        return resp;
      })
    );
    return;
  }

  // HTML shell (/, /index.html): Network-First so updates appear immediately, fallback to cache offline
  if (p === '/' || p === '/index.html') {
    event.respondWith(
      caches.open(SHELL_CACHE).then(async (cache) => {
        try {
          const resp = await fetch(req, { cache: 'no-cache' });
          if (resp && resp.ok && resp.type === 'basic' && !resp.redirected) {
            cache.put(req, resp.clone()).catch(() => {});
          }
          return resp;
        } catch {
          const cached = await cache.match(req);
          if (cached) return cached;
          throw new Error('Offline');
        }
      })
    );
    return;
  }

  // CSS: Stale-While-Revalidate (fast paint + background refresh)
  if (p === '/styles.css') {
    event.respondWith(
      caches.open(SHELL_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        const networkPromise = fetch(req)
          .then((resp) => {
            if (resp && resp.ok && resp.type === 'basic' && !resp.redirected) {
              cache.put(req, resp.clone()).catch(() => {});
            }
            return resp;
          })
          .catch(() => cached);
        return cached || networkPromise;
      })
    );
  }
});
