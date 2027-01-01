const ICON_CACHE = 'fesline-icons-v1';
const ASSET_CACHE = 'fesline-assets-v1';
const MANIFEST_CACHE = 'fesline-manifest-v1';
const KEEP_CACHES = new Set([ICON_CACHE, ASSET_CACHE, MANIFEST_CACHE]);

const BRAND_ICONS = [
  '/favicon.ico',
  '/favicon-16x16.png',
  '/favicon-32x32.png',
  '/apple-touch-icon.png',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-192-maskable.png',
  '/icon-512-maskable.png',
];

const ICON_SET = new Set(BRAND_ICONS);

const OFFLINE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="theme-color" content="#061938" />
  <title>Fesline — Offline</title>
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      min-height: 100vh;
      width: 100%;
      background: radial-gradient(circle at 50% 38%, #0c2b59 0%, #061938 58%, #020b1f 100%);
      color: #f8fafc;
      font-family: "Times New Roman", Times, Georgia, serif;
      display: flex;
      align-items: center;
      justify-content: center;
      text-align: center;
    }
    .card {
      padding: 2rem 1.75rem;
      max-width: 360px;
      width: calc(100% - 2rem);
      border-radius: 1.25rem;
      background: rgba(15, 23, 42, 0.72);
      border: 1px solid rgba(56, 189, 248, 0.28);
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
    }
    img {
      width: 88px;
      height: 88px;
      border-radius: 20px;
      display: block;
      margin: 0 auto 1rem;
      box-shadow: 0 10px 28px rgba(0, 180, 255, 0.22);
    }
    h1 { margin: 0 0 0.5rem; font-size: 1.35rem; letter-spacing: 0.04em; }
    p { margin: 0 0 1.25rem; font-size: 0.92rem; color: #cbd5e1; line-height: 1.5; }
    button {
      border: 1px solid rgba(56, 189, 248, 0.55);
      background: #0e7490;
      color: #ffffff;
      font-family: inherit;
      font-size: 0.95rem;
      font-weight: 700;
      padding: 0.65rem 1.4rem;
      border-radius: 0.7rem;
      cursor: pointer;
    }
    button:hover { background: #0891b2; }
  </style>
</head>
<body>
  <div class="card">
    <img src="/icon-192.png" alt="Fesline" width="88" height="88" />
    <h1>Fesline</h1>
    <p>You appear to be offline. Reconnect to the internet and retry to load the latest version.</p>
    <button type="button" onclick="window.location.reload()">Retry</button>
  </div>
</body>
</html>`;

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const iconCache = await caches.open(ICON_CACHE);
        await Promise.allSettled(
          BRAND_ICONS.map(async (url) => {
            const resp = await fetch(url, { cache: 'reload' });
            if (resp && resp.ok && resp.type === 'basic') {
              await iconCache.put(url, resp);
            }
          })
        );
      } catch {
        // Ignore transient precache errors so SW installation still succeeds
      }
      try {
        const manifestCache = await caches.open(MANIFEST_CACHE);
        const manifestResp = await fetch('/site.webmanifest', { cache: 'reload' });
        if (manifestResp && manifestResp.ok) {
          await manifestCache.put('/site.webmanifest', manifestResp);
        }
      } catch {}
    })()
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const keys = await caches.keys();
        await Promise.all(
          keys.map((key) => {
            if (key.startsWith('fesline-') && !KEEP_CACHES.has(key)) {
              return caches.delete(key);
            }
            return Promise.resolve(false);
          })
        );
      } catch {}
      await self.clients.claim();
    })()
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (data.type === 'CLEAR_CACHES') {
    event.waitUntil(
      caches.keys().then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('fesline-'))
            .map((key) => caches.delete(key))
        )
      )
    );
  }
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // Strictly ignore cross-origin requests, API routes, Vite dev internals, and external storage
  if (url.origin !== self.location.origin) return;
  const path = url.pathname;
  if (
    path.startsWith('/api/') ||
    path === '/api' ||
    path.startsWith('/@') ||
    path.startsWith('/src/') ||
    path.startsWith('/node_modules/') ||
    path === '/sw.js'
  ) {
    return;
  }

  // 1. Brand icons & favicons: stale-while-revalidate for instant logo rendering
  if (ICON_SET.has(path)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(ICON_CACHE);
        const cached = await cache.match(path);
        const networkPromise = fetch(request)
          .then((resp) => {
            if (resp && resp.ok && resp.type === 'basic') {
              cache.put(path, resp.clone()).catch(() => {});
            }
            return resp;
          })
          .catch(() => null);
        if (cached) {
          event.waitUntil(networkPromise);
          return cached;
        }
        const netResp = await networkPromise;
        if (netResp) return netResp;
        return new Response('', { status: 404 });
      })()
    );
    return;
  }

  // 2. Web app manifest: network-first so icon/manifest updates propagate promptly
  if (path === '/site.webmanifest') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(MANIFEST_CACHE);
        try {
          const netResp = await fetch(request, { cache: 'no-cache' });
          if (netResp && netResp.ok) {
            cache.put(path, netResp.clone()).catch(() => {});
          }
          return netResp;
        } catch {
          const cached = await cache.match(path);
          return cached || new Response('{}', {
            status: 503,
            headers: { 'Content-Type': 'application/manifest+json; charset=utf-8' },
          });
        }
      })()
    );
    return;
  }

  // 3. Page navigations / reloads: always network-first with no-store so stale HTML never references old chunks
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          return await fetch(request, { cache: 'no-store' });
        } catch {
          return new Response(OFFLINE_HTML, {
            status: 503,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
            },
          });
        }
      })()
    );
    return;
  }

  // 4. Content-hashed Vite production assets: cache-first, never cache HTML fallback responses
  if (path.startsWith('/assets/')) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(ASSET_CACHE);
        const cached = await cache.match(request);
        if (cached) return cached;
        try {
          const netResp = await fetch(request);
          const contentType = (netResp.headers.get('content-type') || '').toLowerCase();
          if (
            netResp &&
            netResp.ok &&
            netResp.type === 'basic' &&
            !contentType.includes('text/html')
          ) {
            cache.put(request, netResp.clone()).catch(() => {});
          }
          return netResp;
        } catch {
          return cached || new Response('', { status: 504 });
        }
      })()
    );
  }
});
