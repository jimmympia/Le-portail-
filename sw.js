/* Portail Parents 2.3.132 — coque hors ligne, notifications push, jamais les données privées en cache */
const CACHE = 'portail-parents-2-3-132';
const SHELL = ['./', './index.html', './manifest.json', './icon-192.png', './icon-512.png'];
const SHELL_PATHS = new Set(SHELL.map(path => new URL(path, self.location.href).pathname));
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('portail-parents-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).then(r => {
      if (r && r.ok) {
        const copy = r.clone();
        caches.open(CACHE).then(c => c.put('./index.html', copy)).catch(() => {});
      }
      return r;
    }).catch(() => caches.match('./index.html')));
    return;
  }
  // Seuls les fichiers statiques explicitement listés dans la coque sont mis en cache.
  // Toute autre URL, même hors /api/, reste exclusivement sur le réseau.
  if (!SHELL_PATHS.has(url.pathname)) return;
  e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(r => {
    if (r && r.ok && r.type !== 'opaque') {
      const copy = r.clone();
      caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {});
    }
    return r;
  })));
});

/* ----- Notifications push ----- */
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Portail Parents', {
    body: d.body || '', icon: 'icon-192.png', badge: 'icon-192.png', tag: d.tag || 'pp', renotify: true,
    data: { page: d.page || 'messages' }
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const page = (e.notification.data && e.notification.data.page) || 'messages';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) { if ('focus' in c) { c.postMessage({ type: 'pp-open', page }); return c.focus(); } }
    return self.clients.openWindow('./?open=' + encodeURIComponent(page));
  }));
});
