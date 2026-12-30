'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require('node:path').join(__dirname, '..', 'index.html'), 'utf8');
const match = /<script id="pp-sync-reconcile">([\s\S]*?)<\/script>/.exec(html);
assert.ok(match, 'le moteur de réconciliation doit être présent dans la page');
const window = {};
vm.runInNewContext(match[1], { window, Map, Set, Object, JSON });
const reconcile = window.PPSyncReconcile.reconcile;

test('préserve une modification administrative faite pendant la requête', () => {
  const sent = { parents: [{ id: 1, name: 'Ancien' }], messages: [] };
  const current = { parents: [{ id: 1, name: 'Modifié localement' }], messages: [] };
  const server = { parents: [{ id: 1, name: 'Ancien' }], messages: [] };
  const out = reconcile({ currentState: current, sentState: sent, serverState: server,
    sharedKeys: ['messages'], adminKeys: ['parents'], isAdmin: true, localChanged: true });
  assert.equal(out.state.parents[0].name, 'Modifié localement');
});

test('fusionne les messages reçus et garde les modifications locales de messages', () => {
  const sent = { messages: [{ id: 'm1', body: 'envoyé', read: false }] };
  const current = { messages: [{ id: 'm1', body: 'envoyé', read: true }, { id: 'm2', body: 'nouveau local' }] };
  const server = { messages: [{ id: 'm1', body: 'envoyé', read: false }, { id: 'm3', body: 'nouveau serveur' }] };
  const out = reconcile({ currentState: current, sentState: sent, serverState: server,
    sharedKeys: ['messages'], adminKeys: [], isAdmin: false, localChanged: true });
  assert.deepEqual(JSON.parse(JSON.stringify(out.state.messages)), [
    { id: 'm1', body: 'envoyé', read: true },
    { id: 'm3', body: 'nouveau serveur' },
    { id: 'm2', body: 'nouveau local' }
  ]);
});

test('conserve une suppression locale partagée par un administrateur', () => {
  const sent = { absences: [{ id: 'a1' }, { id: 'a2' }] };
  const current = { absences: [{ id: 'a2' }] };
  const server = { absences: [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }] };
  const out = reconcile({ currentState: current, sentState: sent, serverState: server,
    sharedKeys: ['absences'], adminKeys: [], isAdmin: true, localChanged: true });
  assert.deepEqual(JSON.parse(JSON.stringify(out.state.absences)), [{ id: 'a2' }, { id: 'a3' }]);
});

test('ne supprime jamais un message même si sa suppression locale intervient pendant la requête', () => {
  const sent = { messages: [{ id: 'm1' }] };
  const current = { messages: [] };
  const server = { messages: [{ id: 'm1' }] };
  const out = reconcile({ currentState: current, sentState: sent, serverState: server,
    sharedKeys: ['messages'], adminKeys: [], isAdmin: true, localChanged: true });
  assert.deepEqual(JSON.parse(JSON.stringify(out.state.messages)), [{ id: 'm1' }]);
});

test('signale un conflit serveur sans remplacer le moindre état local', () => {
  const current = { parents: [{ id: 1, name: 'local' }] };
  const out = reconcile({ currentState: current, sentState: { parents: [] },
    serverState: { parents: [{ id: 1, name: 'serveur' }] }, sharedKeys: [],
    adminKeys: ['parents'], isAdmin: true, localChanged: true, serverWins: true });
  assert.equal(out.conflict, true);
  assert.equal(out.state.parents[0].name, 'local');
});
