// Master VTU service worker: makes the app installable and lets the shell open offline.
// Network-first for everything, so users always get the latest version when online.
// API calls (/api/*) are never cached: balances and orders must always be live.
const CACHE = 'mt-shell-v170';
const SHELL = ['/', '/styles.css', '/app.js', '/manifest.webmanifest', '/icons/icon-192.png', '/vendor/fontawesome/css/all.min.css', '/vendor/fonts/fonts.css'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  // Help pages and the reseller API are separate pages: never cache them as the app shell.
  if (req.method !== 'GET' || url.origin !== self.location.origin || /^\/(api|v1|help)(\/|$)/.test(url.pathname)) return;
  // Only the app itself (/) is kept as the offline page; price pages, unsubscribe etc. are separate pages.
  if (req.mode === 'navigate' && url.pathname !== '/' && url.pathname !== '/index.html') return;
  e.respondWith(
    fetch(req)
      .then(res => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req.mode === 'navigate' ? '/' : req, copy)); }
        return res;
      })
      .catch(() => caches.match(req.mode === 'navigate' ? '/' : req, { ignoreSearch: req.mode !== 'navigate' }).then(r => r || caches.match('/'))),
  );
});

// Push notifications: show them even when the site is closed, and open the right page when tapped.
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: 'Master VTU', body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Master VTU', {
    body: d.body || '', icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', tag: d.tag, data: { url: d.url || '/#app' },
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/#app', self.location.origin).href;
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) if (c.url.startsWith(self.location.origin)) { c.navigate(url).catch(() => {}); return c.focus(); }
    return clients.openWindow(url);
  }));
});
