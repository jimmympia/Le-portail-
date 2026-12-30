'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function harness() {
  const listeners = new Map();
  const calls = { match: [], put: [], fetch: [], deleted: [] };
  const cachedResponse = { source: 'cache' };
  let offline = false;
  const cache = {
    addAll: async () => {},
    put: async (key, value) => { calls.put.push(String(key)); },
  };
  const caches = {
    open: async () => cache,
    keys: async () => ['portail-parents-old', 'unrelated-app-cache', 'portail-parents-2-3-134'],
    delete: async key => { calls.deleted.push(key); return true; },
    match: async key => { calls.match.push(String(key)); return cachedResponse; },
  };
  const self = {
    location: { origin: 'https://portail.test', href: 'https://portail.test/' },
    addEventListener: (name, fn) => listeners.set(name, fn),
    skipWaiting: async () => {},
    clients: { claim: async () => {}, matchAll: async () => [], openWindow: async () => {} },
    registration: { showNotification: async () => {} },
  };
  const fetch = async request => {
    calls.fetch.push(request.url);
    if (offline) throw new Error('offline');
    return { ok: true, type: 'basic', clone() { return this; } };
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../sw.js'), 'utf8'), {
    self, caches, fetch, URL, Promise, Set,
  });
  return { listeners, calls, cachedResponse, setOffline(value) { offline = value; } };
}

function dispatchFetch(h, url, options = {}) {
  let handled = false;
  let response;
  h.listeners.get('fetch')({
    request: { url, method: options.method || 'GET', mode: options.mode || 'cors', toString() { return url; } },
    respondWith(promise) { handled = true; response = promise; },
  });
  return { handled, response };
}

test('le service worker ne met jamais en cache les API ni les routes privées', () => {
  const h = harness();
  for (const url of [
    'https://portail.test/api/parents/me',
    'https://portail.test/private/bulletins/123',
    'https://portail.test/account/financial-summary',
    'https://other.test/index.html',
  ]) {
    assert.equal(dispatchFetch(h, url).handled, false, url);
  }
  assert.deepEqual(h.calls.match, []);
  assert.deepEqual(h.calls.put, []);
});

test('seuls les fichiers statiques de la coque utilisent le cache', async () => {
  const h = harness();
  const result = dispatchFetch(h, 'https://portail.test/manifest.json');
  assert.equal(result.handled, true);
  assert.equal(await result.response, h.cachedResponse);
  assert.deepEqual(h.calls.match, ['https://portail.test/manifest.json']);
  assert.deepEqual(h.calls.fetch, []);
});

test('la navigation utilise le réseau puis retombe sur la coque hors ligne', async () => {
  const h = harness();
  const result = dispatchFetch(h, 'https://portail.test/une-route', { mode: 'navigate' });
  assert.equal(result.handled, true);
  await result.response;
  assert.deepEqual(h.calls.fetch, ['https://portail.test/une-route']);
  assert.deepEqual(h.calls.match, []);

  h.setOffline(true);
  const offline = dispatchFetch(h, 'https://portail.test/une-route', { mode: 'navigate' });
  assert.equal(await offline.response, h.cachedResponse);
  assert.deepEqual(h.calls.match, ['./index.html']);
});

test('activation supprime les anciennes coques sans toucher aux caches tiers', async () => {
  const h = harness();
  const event = { waitUntil(promise) { this.promise = promise; } };
  h.listeners.get('activate')(event);
  await event.promise;
  assert.deepEqual(h.calls.deleted, ['portail-parents-old', 'portail-parents-2-3-134']);
});
