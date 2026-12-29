'use strict';

process.env.PORT = '39187';
process.env.DATA_DIR = require('path').join(require('os').tmpdir(), 'portail-functional-' + process.pid);
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'TestAdmin!2026';
process.env.FIRST_LOGIN_PHONE = 'false';
process.env.PUSH_ENABLED = 'false';
process.env.BACKUP_EVERY_MS = '86400000';

const assert = require('node:assert/strict');
const { start, server, _db } = require('../server');

const base = 'http://127.0.0.1:' + process.env.PORT;
async function request(path, method, body, token) {
  const res = await fetch(base + path, {
    method: method || 'GET',
    headers: Object.assign({ 'content-type': 'application/json' }, token ? { authorization: 'Bearer ' + token } : {}),
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await res.json();
  if (!res.ok) throw new Error(path + ' → ' + res.status + ': ' + JSON.stringify(data));
  return data;
}

(async () => {
  await start();
  try {
    await request('/api/health');
    const adminLogin = await request('/api/auth/login', 'POST', { username: 'admin', password: 'TestAdmin!2026' });
    const admin = adminLogin.token;

    await request('/api/sync', 'POST', {
      baseRevision: 0,
      state: {
        parents: [{ id: 101, name: 'Parent Test', phone: '699000101', children: [{ name: 'Élève Test', className: '6e' }] }],
        messages: [], bulletinRequests: [], bulletins: [], bulletinHistory: [],
        grades: [], absences: [], annonces: [], profileRequests: []
      }
    }, admin);

    const parentSetup = await request('/api/auth/setup', 'POST', { username: 'Parent Test', pin: '7391' });
    const parent = parentSetup.token;

    const sent = {
      id: 'functional-message-1', parentId: 101,
      senderRole: 'parent', senderId: 'parent:101',
      recipientRole: 'admin', recipientId: null,
      from: 'Parent Test', to: 'Administration',
      subject: 'Demande de renseignement', body: 'Message original',
      createdAt: new Date().toISOString(), read: false
    };
    const parentSync = await request('/api/sync', 'POST', { baseRevision: 1, state: { messages: [sent] } }, parent);
    assert.equal(parentSync.state.messages.length, 1, 'le parent retrouve son message');
    assert.equal(parentSync.state.messageAudit, undefined, 'le journal reste invisible au parent');
    const parentTamper = Object.assign({}, sent, { body: 'Modification parent', subject: 'Objet modifié', read: true });
    const parentRead = await request('/api/sync', 'POST', { baseRevision: parentSync.revision, state: { messages: [parentTamper] } }, parent);
    assert.equal(parentRead.state.messages[0].body, 'Message original', 'le parent ne peut pas modifier le contenu');
    assert.equal(parentRead.state.messages[0].subject, 'Demande de renseignement', 'le parent ne peut pas modifier l’objet');
    assert.equal(parentRead.state.messages[0].read, true, 'le parent peut marquer le message comme lu');

    const adminPull = await request('/api/sync', 'POST', { baseRevision: 1, state: { messages: [sent] } }, admin);
    assert.equal(adminPull.state.messages.length, 1, 'l’administration reçoit le message');
    assert.ok(Array.isArray(adminPull.state.messageAudit), 'le journal est visible à l’administration');
    assert.ok(adminPull.state.messageAudit.some(x => x.event === 'message_created'), 'la création est journalisée');
    assert.ok(adminPull.state.messageAudit.some(x => x.event === 'message_read'), 'la lecture est journalisée');

    const tampered = Object.assign({}, sent, { body: 'Message falsifié', subject: 'Objet falsifié', from: 'Usurpateur' });
    const protectedSync = await request('/api/sync', 'POST', {
      baseRevision: adminPull.revision,
      state: { messages: [tampered] }
    }, admin);
    assert.equal(protectedSync.state.messages[0].body, 'Message original', 'le contenu est immuable');
    assert.equal(protectedSync.state.messages[0].subject, 'Demande de renseignement', 'l’objet est immuable');
    assert.equal(protectedSync.state.messages[0].from, 'Parent Test', 'l’expéditeur est immuable');

    const deleteSync = await request('/api/sync', 'POST', {
      baseRevision: protectedSync.revision,
      state: { messages: [] }
    }, admin);
    assert.equal(deleteSync.state.messages.length, 1, 'une synchronisation sans message ne le supprime pas');

    const finalParent = await request('/api/sync', 'POST', { baseRevision: deleteSync.revision, state: { messages: [sent] } }, parent);
    assert.equal(finalParent.state.messages[0].body, 'Message original', 'le parent retrouve le message intact');
    process.stdout.write('Tests fonctionnels réussis : authentification, envoi parent, confidentialité du journal, immutabilité et non-suppression des messages.\n');
  } finally {
    await new Promise(resolve => server.close(resolve));
    process.exit(0);
  }
})().catch(err => {
  console.error(err);
  try { server.close(); } catch (_) {}
  process.exit(1);
});
