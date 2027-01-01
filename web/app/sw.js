const version = 'readwan-CACHE_HASH';
const shell = PRECACHE_LIST;
self.addEventListener('install', (event) =>
  event.waitUntil(
    (async () => {
      const cache = await caches.open(version);
      for (let i = 0; i < shell.length; i += 16) await cache.addAll(shell.slice(i, i + 16));
      await self.skipWaiting();
    })(),
  ),
);
self.addEventListener('activate', (event) =>
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys())
        if (key.startsWith('readwan-') && key !== version) await caches.delete(key);
      await self.clients.claim();
    })(),
  ),
);
self.addEventListener('fetch', (event) => {
  const request = event.request,
    url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  if (shell.includes(url.pathname))
    event.respondWith(
      caches.match(url.pathname, { cacheName: version }).then((hit) => hit || fetch(request)),
    );
  else if (url.pathname.startsWith('/assets/demo/') && !url.search && request.mode !== 'navigate') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(version);
        const hit = await cache.match(request);
        if (hit) return hit;
        const reply = await fetch(request);
        if (reply.status === 200 && !reply.redirected)
          await cache.put(request, reply.clone()).catch(() => {});
        return reply;
      })(),
    );
  } else if (request.mode === 'navigate' && !url.pathname.startsWith('/render-epub/')) {
    event.respondWith(
      (async () => {
        let reply;
        if (navigator.onLine)
          try {
            reply = await fetch(request);
            // A proxy in front of a stopped server answers in its place.
            if (reply.status < 500 || reply.status > 599) return reply;
          } catch {}
        const page = await caches.match('/assets/offline.txt', { cacheName: version });
        if (!page) return reply ?? Response.error();
        return new Response(page.body, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      })(),
    );
  }
});
self.addEventListener('push', (event) => {
  const { title, body, tag, url } = event.data.json();
  event.waitUntil(self.registration.showNotification(title, {
    body, tag, icon: '/assets/icon-192.png', data: { url: typeof url === 'string' && url.startsWith('/') ? url : '/#library' },
  }));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const url = new URL(event.notification.data?.url || '/#library', location.origin);
    const target = url.origin === location.origin ? url.href : '/#library';
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const current = windows.find(client => client.frameType === 'top-level');
    if (!current) return self.clients.openWindow(target);
    const opened = await current.navigate(target);
    return (opened ?? current).focus();
  })());
});
const chapters = new Map();
self.addEventListener('message', (event) => {
  const { path, bytes, type } = event.data ?? {};
  if (path === 'lock') {
    chapters.clear();
    return;
  }
  if (!/^\/render-epub\/[0-9a-f-]{36}$/.test(path) || !(bytes instanceof ArrayBuffer)) return;
  chapters.set(path, { bytes, type });
  setTimeout(() => chapters.delete(path), 15000);
  event.ports[0].postMessage(true);
});
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== location.origin || !chapters.has(url.pathname) || event.request.destination !== 'iframe')
    return;
  const { bytes, type } = chapters.get(url.pathname);
  chapters.delete(url.pathname);
  event.respondWith(
    new Response(bytes, {
      headers: {
        'Content-Type': type === 'text/html' ? 'text/html; charset=utf-8' : 'application/xhtml+xml',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': PUBLICATION_CSP,
      },
    }),
  );
});
