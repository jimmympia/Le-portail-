'use strict';

process.env.PORT = '39187';
process.env.DATA_DIR = require('path').join(require('os').tmpdir(), 'portail-functional-' + process.pid);
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD = 'TestAdmin!2026';
process.env.FIRST_LOGIN_PHONE = 'false';
process.env.PUSH_ENABLED = 'false';
process.env.BACKUP_EVERY_MS = '86400000';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { start, server, _db } = require('../server');

const base = 'http://127.0.0.1:' + process.env.PORT;

function assertGescoAssertion(token) {
  const parts = String(token).split('.');
  assert.equal(parts.length, 3, 'une assertion GESCO doit être un JWT à trois parties');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  assert.equal(header.alg, 'HS256', 'l’assertion GESCO doit utiliser HS256');
  const expectedSignature = crypto.createHmac('sha256', process.env.PORTAL_GESCO_SHARED_SECRET)
    .update(parts[0] + '.' + parts[1]).digest('base64url');
  assert.equal(parts[2], expectedSignature, 'la signature doit être vérifiable avec le secret partagé');
  assert.match(claims.jti || '', /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    'chaque assertion doit avoir un identifiant unique');
  const now = Math.floor(Date.now() / 1000);
  assert.ok(Number.isInteger(claims.iat) && claims.iat <= now + 2, 'la date d’émission doit être valide');
  assert.ok(Number.isInteger(claims.exp) && claims.exp > now && claims.exp - claims.iat <= 90,
    'l’assertion doit expirer dans un délai maximal de 90 secondes');
  return claims;
}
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
    const health = await request('/api/health');
    assert.equal(health.ok, true, 'le contrôle de santé doit confirmer que le serveur est prêt');
    assert.equal(health.service, 'portail-parents-server');
    assert.match(String(health.version || ''), /^[0-9]+[.][0-9]+[.][0-9]+$/, 'la version du service doit être exposée');

    const landingResponse = await fetch(base + '/');
    assert.equal(landingResponse.status, 200, 'la racine publique doit servir l’interface');
    assert.ok((landingResponse.headers.get('content-type') || '').includes('text/html'), 'la racine doit servir du HTML');
    const landingHtml = await landingResponse.text();
    assert.match(landingHtml, /<html[^>]*lang=["']fr["']/i, 'l’interface doit déclarer le français');
    assert.match(landingHtml, /<title>Portail Parents/i, 'la page servie doit être le Portail Parents');

    const manifestResponse = await fetch(base + '/manifest.json');
    assert.equal(manifestResponse.status, 200, 'le manifeste PWA doit être accessible');
    const manifest = await manifestResponse.json();
    assert.match(String(manifest.name || ''), /Portail/i, 'le manifeste doit identifier le Portail');

    const serviceWorkerResponse = await fetch(base + '/sw.js');
    assert.equal(serviceWorkerResponse.status, 200, 'le service worker PWA doit être accessible');
    assert.match(serviceWorkerResponse.headers.get('content-type') || '', /javascript/i);

    const corsProbe = await fetch(base + '/api/health', { headers: { origin: 'https://site-inconnu.example' } });
    assert.equal(corsProbe.headers.get('access-control-allow-origin'), null,
      'une origine inconnue ne doit pas recevoir une autorisation CORS par défaut');

    // Un lien symbolique dans public/ ne doit jamais exposer un fichier extérieur.
    const fs = require('node:fs');
    const path = require('node:path');
    const os = require('node:os');
    const publicDir = path.join(__dirname, '..', 'public');
    if (fs.existsSync(publicDir)) {
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'portail-static-'));
      const outsideFile = path.join(outsideDir, 'private.txt');
      const linkPath = path.join(publicDir, '.test-outside-link.txt');
      fs.writeFileSync(outsideFile, 'PRIVATE_STATIC_SENTINEL');
      try {
        fs.symlinkSync(outsideFile, linkPath);
        const escaped = await fetch(base + '/.test-outside-link.txt');
        assert.equal(escaped.status, 404, 'un lien symbolique ne doit pas exposer un fichier hors de public/');
        assert.doesNotMatch(await escaped.text(), /PRIVATE_STATIC_SENTINEL/);
      } finally {
        try { fs.unlinkSync(linkPath); } catch {}
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }
    }

    const adminLogin = await request('/api/auth/login', 'POST', { username: 'admin', password: 'TestAdmin!2026' });
    const admin = adminLogin.token;

    // Des IP distinctes isolent le compteur global du compteur par adresse IP.
    for (let i = 0; i < 14; i++) {
      const failedLogin = await fetch(base + '/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.' + (i + 1) },
        body: JSON.stringify({ username: 'admin', password: 'incorrect-test-code' })
      });
      assert.equal(failedLogin.status, 401);
    }
    await request('/api/auth/login', 'POST', { username: 'admin', password: 'TestAdmin!2026' });
    const failedAfterSuccess = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.99' },
      body: JSON.stringify({ username: 'admin', password: 'incorrect-test-code' })
    });
    assert.equal(failedAfterSuccess.status, 401, 'successful login clears the username-wide failure counter');

    await request('/api/sync', 'POST', {
      baseRevision: 0,
      state: {
        parents: [{ id: 101, name: 'Parent Test', phone: '699000101', children: [{ name: 'Élève Test', className: '6e', gescoStudentId: 9001, gescoSchoolYearId: 2026 }] }, { id: 102, name: 'Autre Parent', phone: '699000102', children: [{ name: 'Autre Élève', className: '5e', gescoStudentId: 9002, gescoSchoolYearId: 2026 }] }],
        classes: [{ id: 1, name: '6e' }, { id: 2, name: '5e' }],
        staff: [{ id: 201, name: 'Vice Test', phone: '699000201', role: 'vice' }],
        messages: [], bulletinRequests: [], bulletins: [], bulletinHistory: [],
        grades: [], absences: [], annonces: [
          { id: 'ann-all', title: 'Annonce générale', body: 'Tous les parents', target: 'Tous', byAcc: 'admin' },
          { id: 'ann-6e', title: 'Annonce 6e', body: 'Classe 6e', target: '6e', byAcc: 'admin' },
          { id: 'ann-5e', title: 'Annonce 5e', body: 'Classe 5e', target: '5e', byAcc: 'admin' }
        ], profileRequests: []
      }
    }, admin);

    const parentSetup = await request('/api/auth/setup', 'POST', { username: 'Parent Test', pin: '7391' });
    const parent = parentSetup.token;
    const otherParentSetup = await request('/api/auth/setup', 'POST', { username: 'Autre Parent', pin: '8462' });
    const otherParent = otherParentSetup.token;
    // Les données scolaires locales d'un enfant lié à GESCO restent masquées
    // tant que le lien exact n'a pas été vérifié positivement par l'administration.
    _db().state.grades = [
      { id: 'gesco-gated-verified', student: 'Élève Test', className: '6e', score: 15 },
      { id: 'gesco-gated-unchecked', student: 'Autre Élève', className: '5e', score: 12 }
    ];
    const firstParent = _db().state.parents.find(item => String(item.id) === '101');
    _db().state.parentLinkAudit = [{
      id: 'verified-9001', action: 'checked', parentId: '101',
      childRef: '101:' + require('node:crypto').createHash('sha256').update('eleve test|6e|0').digest('hex').slice(0, 20),
      studentId: 9001, schoolYearId: 2026, reconciliationStatus: 'verified',
      at: new Date().toISOString()
    }];
    const verifiedParentView = await request('/api/sync', 'POST', { baseRevision: _db().revision, state: {} }, parent);
    assert.deepEqual(verifiedParentView.state.grades.map(item => item.id), ['gesco-gated-verified'],
      'un parent ne reçoit les notes que de son enfant lié et vérifié');
    const uncheckedParentView = await request('/api/sync', 'POST', { baseRevision: verifiedParentView.revision, state: {} }, otherParent);
    assert.deepEqual(uncheckedParentView.state.grades, [],
      'un rattachement GESCO non vérifié ne donne pas accès aux notes locales');
    const verifiedChildRef = _db().state.parentLinkAudit[0].childRef;
    _db().state.parentLinkAudit.push({
      id: 'unlink-after-verify', action: 'unlinked', parentId: '101', childRef: verifiedChildRef,
      studentId: null, schoolYearId: null, at: new Date(Date.now() + 1000).toISOString()
    });
    const afterUnlinkView = await request('/api/sync', 'POST', { baseRevision: uncheckedParentView.revision, state: {} }, parent);
    assert.deepEqual(afterUnlinkView.state.grades, [],
      'un retrait du lien invalide immédiatement une ancienne vérification positive');
    const staleBulletinRequest = await request('/api/sync', 'POST', {
      baseRevision: afterUnlinkView.revision,
      state: { bulletinRequests: [{ id: 'stale-link-request', parentId: 101, className: '6e', sequence: '1', status: 'requested' }] }
    }, parent);
    assert.ok(!staleBulletinRequest.state.bulletinRequests.some(item => item.id === 'stale-link-request'),
      'un parent ne peut pas demander un bulletin pour un enfant dont le lien GESCO a été retiré');
    _db().state.parentLinkAudit.push({
      id: 'recheck-after-relink', action: 'checked', parentId: '101', childRef: verifiedChildRef,
      studentId: 9001, schoolYearId: 2026, reconciliationStatus: 'verified',
      at: new Date(Date.now() + 2000).toISOString()
    });
    const afterRecheckView = await request('/api/sync', 'POST', { baseRevision: afterUnlinkView.revision, state: {} }, parent);
    assert.deepEqual(afterRecheckView.state.grades.map(item => item.id), ['gesco-gated-verified'],
      'seule une nouvelle vérification positive rétablit l’accès après rattachement');

    // Un événement ultérieur autre qu'une vérification positive doit invalider l'ancien contrôle,
    // même si des champs de vérification historiques sont encore présents.
    _db().state.parentLinkAudit.push({
      id: 'admin-change-after-verify', action: 'admin-corrected', parentId: '101', childRef: verifiedChildRef,
      studentId: 9001, schoolYearId: 2026, reconciliationStatus: 'verified',
      at: new Date(Date.now() + 2500).toISOString()
    });
    const afterAdminChangeView = await request('/api/sync', 'POST', { baseRevision: _db().revision, state: {} }, parent);
    assert.deepEqual(afterAdminChangeView.state.grades, [],
      'un événement administratif ultérieur invalide une ancienne vérification, même si son statut historique est vérifié');
    _db().state.parentLinkAudit.push({
      id: 'recheck-after-admin-change', action: 'checked', parentId: '101', childRef: verifiedChildRef,
      studentId: 9001, schoolYearId: 2026, reconciliationStatus: 'verified',
      at: new Date(Date.now() + 3000).toISOString()
    });
    const afterAdminRecheckView = await request('/api/sync', 'POST', { baseRevision: _db().revision, state: {} }, parent);
    assert.deepEqual(afterAdminRecheckView.state.grades.map(item => item.id), ['gesco-gated-verified'],
      'une nouvelle vérification positive rétablit l’accès après correction administrative');

    // Un enfant non vérifié ne doit pas recevoir de notification/accès justificatif,
    // même si son frère ou sa sœur vérifié(e) est dans la même classe.
    const parentWithSibling = _db().state.parents.find(item => String(item.id) === '101');
    parentWithSibling.children.push({
      name: 'Second Élève Test', className: '6e',
      gescoStudentId: 9003, gescoSchoolYearId: 2026
    });
    const secondSiblingRef = '101:' + crypto.createHash('sha256')
      .update('second eleve test|6e|0').digest('hex').slice(0, 20);
    _db().state.parentLinkAudit.push({
      id: 'sibling-unchecked', action: 'checked', parentId: '101', childRef: secondSiblingRef,
      studentId: 9003, schoolYearId: 2026, reconciliationStatus: 'mismatch',
      at: new Date(Date.now() + 3000).toISOString()
    });
    const firstChildRef = '101:' + crypto.createHash('sha256')
      .update('eleve test|6e|0').digest('hex').slice(0, 20);
    _db().state.parentLinkAudit.push({
      id: 'bulletin-test-fresh-check', action: 'checked', parentId: '101', childRef: firstChildRef,
      studentId: 9001, schoolYearId: 2026, reconciliationStatus: 'verified',
      at: new Date(Date.now() + 4000).toISOString()
    });

    // Les appels parentaux vers GESCO exigent une vérification positive et récente du lien.
    process.env.GESCO_API_URL = 'https://gesco.test';
    process.env.PORTAL_GESCO_SHARED_SECRET = 'test-secret-for-portal-gesco-integration-32-bytes-minimum';
    const parentDataFetch = global.fetch;
    let parentBulletinUpstreamCalls = 0;
    global.fetch = async (url, options) => {
      if (String(url).startsWith(base)) return parentDataFetch(url, options);
      const endpoint = new URL(String(url));
      assert.equal(endpoint.pathname, '/api/integrations/portal/students/9001/report-cards/sequences/2');
      assert.equal(endpoint.searchParams.get('schoolYearId'), '2026');
      const authorization = options?.headers?.authorization || options?.headers?.Authorization || '';
      const claims = assertGescoAssertion(String(authorization).replace(/^Bearer /, ''));
      assert.equal(claims.student_id, 9001);
      assert.equal(claims.school_year_id, 2026);
      assert.equal(claims.sequence_number, 2);
      assert.equal(claims.scope, 'report-cards:sequence:read');
      assert.ok(claims.exp > claims.iat && claims.exp - claims.iat <= 90);
      parentBulletinUpstreamCalls++;
      return new Response(JSON.stringify({
        reportCard: { snapshotId: 7001, student: { id: 9001 }, period: { sequenceNumber: 2 }, average: 16 }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    try {
      const publishedBulletin = await fetch(base + '/api/integrations/gesco/children/9001/report-cards/sequences/2', {
        headers: { authorization: 'Bearer ' + parent }
      });
      assert.equal(publishedBulletin.status, 200, 'un enfant lié et vérifié peut consulter un bulletin');
      assert.equal((await publishedBulletin.json()).reportCard.period.sequenceNumber, 2);

      for (const path of [
        '/api/integrations/gesco/children/9003/report-cards/sequences/2',
        '/api/integrations/gesco/children/9003/financial-account',
        '/api/integrations/gesco/children/9003/timetable',
        '/api/integrations/gesco/children/9003/teacher-contacts'
      ]) {
        const denied = await fetch(base + path, { headers: { authorization: 'Bearer ' + parent } });
        assert.equal(denied.status, 403, 'un enfant non vérifié ne doit pas accéder à ' + path);
      }
      assert.equal(parentBulletinUpstreamCalls, 1,
        'aucune requête GESCO ne doit être envoyée pour un enfant non vérifié');
    } finally {
      global.fetch = parentDataFetch;
      delete process.env.GESCO_API_URL;
      delete process.env.PORTAL_GESCO_SHARED_SECRET;
    }
    const siblingPdfData = 'data:application/pdf;base64,' + Buffer.from('%PDF-1.4\\nJustificatif enfant').toString('base64');
    const verifiedSiblingAttachment = await request('/api/attachments', 'POST', { name: 'justificatif-enfant-verifie.pdf', data: siblingPdfData }, admin);
    const unverifiedSiblingAttachment = await request('/api/attachments', 'POST', { name: 'justificatif-enfant-non-verifie.pdf', data: siblingPdfData }, admin);
    _db().state.absences = [
      { id: 'absence-verified-sibling', student: 'Élève Test', className: '6e', justification: { attach: { fileId: verifiedSiblingAttachment.id } } },
      { id: 'absence-unverified-sibling', student: 'Second Élève Test', className: '6e', justification: { attach: { fileId: unverifiedSiblingAttachment.id } } }
    ];
    const parentAccount = _db().accounts['parent:101'];
    const siblingAbsenceView = await request('/api/sync', 'POST', { baseRevision: _db().revision, state: {} }, parent);
    assert.deepEqual(siblingAbsenceView.state.absences.map(item => item.id), ['absence-verified-sibling'],
      'la synchronisation parentale ne divulgue pas l’absence du frère ou de la sœur non vérifié(e)');
    const siblingAbsenceBefore = JSON.stringify(_db().state.absences[1].justification);
    const siblingAbsenceWrite = await request('/api/sync', 'POST', {
      baseRevision: _db().revision,
      state: { absences: [{ id: 'absence-unverified-sibling', justification: { text: 'Modification non autorisée' }, status: 'justified' }] }
    }, parent);
    assert.equal(JSON.stringify(_db().state.absences[1].justification), siblingAbsenceBefore,
      'un parent ne peut pas modifier le justificatif d’un frère ou d’une sœur non vérifié(e), même dans la même classe');
    assert.equal(siblingAbsenceWrite.state.absences.find(item => item.id === 'absence-unverified-sibling'), undefined,
      'la réponse parentale ne révèle pas l’absence non éligible');
    assert.equal(require('../server')._test.absenceFor(parentAccount, _db().state.absences[0]), true,
      'le parent reste éligible à l’absence de son enfant vérifié');
    assert.equal(require('../server')._test.absenceFor(parentAccount, _db().state.absences[1]), false,
      'le parent ne reçoit pas de notification pour le frère/la sœur dont le lien est non vérifié');
    const allowedSiblingAttachment = await fetch(base + '/api/attachments/' + verifiedSiblingAttachment.id, {
      headers: { authorization: 'Bearer ' + parent }
    });
    assert.equal(allowedSiblingAttachment.status, 200,
      'le parent conserve l’accès au justificatif de son enfant vérifié');
    const deniedSiblingAttachment = await fetch(base + '/api/attachments/' + unverifiedSiblingAttachment.id, {
      headers: { authorization: 'Bearer ' + parent }
    });
    assert.equal(deniedSiblingAttachment.status, 404,
      'un enfant non vérifié ne permet pas de récupérer le justificatif même si un frère/une sœur de la même classe est vérifié');
    parentWithSibling.children.pop(); // le scénario de fratrie reste isolé des tests suivants
    _db().state.parentLinkAudit = _db().state.parentLinkAudit.filter(item => item.id !== 'sibling-unchecked');
    // Un endpoint push ne doit être rattaché qu’à un seul compte ; un compte garde au plus cinq appareils.
    const pushCrypto = require('node:crypto');
    const pushSubscription = (n) => {
      const ecdh = pushCrypto.createECDH('prime256v1');
      ecdh.generateKeys();
      return { endpoint: 'https://fcm.googleapis.com/fcm/send/test-device-' + n, keys: { p256dh: require('../push').b64u(ecdh.getPublicKey()), auth: require('../push').b64u(pushCrypto.randomBytes(16)) } };
    };
    const sharedDevice = pushSubscription('shared');
    await request('/api/push/subscribe', 'POST', { subscription: sharedDevice }, parent);
    await request('/api/push/subscribe', 'POST', { subscription: sharedDevice }, otherParent);
    assert.equal((_db().push['parent:101'] || []).some(x => x.endpoint === sharedDevice.endpoint), false, 'un endpoint partagé est retiré de son ancien compte');
    assert.equal((_db().push['parent:102'] || []).filter(x => x.endpoint === sharedDevice.endpoint).length, 1, 'un endpoint est enregistré une seule fois pour le nouveau compte');
    for (let i = 1; i <= 6; i++) await request('/api/push/subscribe', 'POST', { subscription: pushSubscription('device-' + i) }, parent);
    assert.equal(_db().push['parent:101'].length, 5, 'un compte conserve au maximum cinq appareils push');

    const viceSetup = await request('/api/auth/setup', 'POST', { username: 'Vice Test', pin: '9573' });
    const vice = viceSetup.token;
    const announcementWrite = await request('/api/sync', 'POST', {
      baseRevision: 1,
      state: { annonces: [
        { id: 'ann-valid-supervisor', title: 'Annonce valide', body: 'Information pour la 6e', target: '6e', byAcc: 'admin', by: 'Usurpateur' },
        { id: 'ann-invalid-class', title: 'Annonce invalide', body: 'Classe inconnue', target: 'Classe fantôme' },
        { id: 'ann-empty-title', title: '   ', body: 'Titre vide', target: 'Tous' }
      ] }
    }, vice);
    assert.ok(announcementWrite.state.annonces.some(x => x.id === 'ann-valid-supervisor' && x.byAcc === 'staff:201' && x.by === 'Vice-principal'), 'l’identité de l’auteur d’une annonce est imposée par le serveur');
    assert.ok(!announcementWrite.state.annonces.some(x => ['ann-invalid-class', 'ann-empty-title'].includes(x.id)), 'une annonce visant une classe inconnue ou sans titre est refusée');
    const invalidAnnouncementUpdate = await request('/api/sync', 'POST', {
      baseRevision: announcementWrite.revision,
      state: { annonces: [{ id: 'ann-valid-supervisor', title: 'Annonce modifiée', body: 'Tentative de cible invalide', target: 'Classe fantôme' }] }
    }, vice);
    assert.equal(invalidAnnouncementUpdate.state.annonces.find(x => x.id === 'ann-valid-supervisor').target, '6e', 'une modification ne peut pas affecter une annonce à une classe inexistante');
    const parentAnnouncements = await request('/api/sync', 'POST', { baseRevision: 1, state: {} }, parent);
    const otherParentAnnouncements = await request('/api/sync', 'POST', { baseRevision: 1, state: {} }, otherParent);
    assert.deepEqual(parentAnnouncements.state.annonces.map(x => x.id).sort(), ['ann-6e', 'ann-all', 'ann-valid-supervisor'], 'un parent ne reçoit que les annonces générales et celles de ses classes');
    assert.deepEqual(otherParentAnnouncements.state.annonces.map(x => x.id).sort(), ['ann-5e', 'ann-all'], 'un autre parent ne reçoit pas les annonces réservées à la classe voisine');

    // Une modification administrative est visible à la synchronisation, sans être traitée comme une nouvelle annonce.
    const adminAnnouncementEdit = await request('/api/sync', 'POST', {
      baseRevision: announcementWrite.revision,
      state: { annonces: [
        { id: 'ann-all', title: 'Annonce générale mise à jour', body: 'Texte actualisé', target: 'Tous' },
        { id: 'ann-6e', title: 'Annonce 6e', body: 'Classe 6e', target: '6e' },
        { id: 'ann-5e', title: 'Annonce 5e', body: 'Classe 5e', target: '5e' },
        { id: 'ann-valid-supervisor', title: 'Annonce valide', body: 'Information pour la 6e', target: '6e', byAcc: 'staff:201' }
      ] }
    }, admin);
    const parentAfterAnnouncementEdit = await request('/api/sync', 'POST', { baseRevision: adminAnnouncementEdit.revision, state: {} }, parent);
    assert.equal(parentAfterAnnouncementEdit.state.annonces.find(x => x.id === 'ann-all').title, 'Annonce générale mise à jour', 'une modification administrative est visible au parent concerné');

    // Une ancienne synchronisation administrateur ne peut pas supprimer une annonce plus récente.
    const staleAnnouncementDelete = await request('/api/sync', 'POST', {
      baseRevision: announcementWrite.revision,
      state: { annonces: [{ id: 'ann-6e', title: 'Annonce 6e', body: 'Classe 6e', target: '6e' }] }
    }, admin);
    assert.ok(staleAnnouncementDelete.state.annonces.some(x => x.id === 'ann-all'), 'une synchronisation obsolète ne supprime pas une annonce plus récente');

    // Une suppression explicite et fraîche retire l’annonce des vues parentales.
    const freshAnnouncementDelete = await request('/api/sync', 'POST', {
      baseRevision: staleAnnouncementDelete.revision,
      state: { annonces: [
        { id: 'ann-6e', title: 'Annonce 6e', body: 'Classe 6e', target: '6e' },
        { id: 'ann-5e', title: 'Annonce 5e', body: 'Classe 5e', target: '5e' },
        { id: 'ann-valid-supervisor', title: 'Annonce valide', body: 'Information pour la 6e', target: '6e', byAcc: 'staff:201' }
      ] }
    }, admin);
    const parentAfterAnnouncementDelete = await request('/api/sync', 'POST', { baseRevision: freshAnnouncementDelete.revision, state: {} }, parent);
    const otherParentAfterAnnouncementDelete = await request('/api/sync', 'POST', { baseRevision: freshAnnouncementDelete.revision, state: {} }, otherParent);
    assert.ok(!parentAfterAnnouncementDelete.state.annonces.some(x => x.id === 'ann-all'), 'une annonce supprimée ne réapparaît plus dans la vue parentale');
    assert.ok(!otherParentAfterAnnouncementDelete.state.annonces.some(x => x.id === 'ann-all'), 'une annonce générale supprimée disparaît pour toutes les familles');

    // Vérifie les trois ressources GESCO accessibles au parent via une assertion courte.
    process.env.GESCO_API_URL = 'https://gesco.test';
    process.env.PORTAL_GESCO_SHARED_SECRET = 'test-secret-for-portal-gesco-integration-32-bytes-minimum';
    const originalFetch = global.fetch;
    const upstreamCalls = [];
    const resources = {
      'report-card-sequence-2': {
        scope: 'report-cards:sequence:read',
        response: { reportCard: { student: { id: 9001, lastName: 'Élève', firstNames: 'Test' }, period: { type: 'sequence', sequenceNumber: 2, title: 'Séquence 2' }, average: 14.25, rank: 3, subjectResults: [{ subject: 'Mathématiques', average: 15 }] } }
      },
      'teacher-contacts': {
        scope: 'teacher-contacts:class:read',
        response: { className: '6e A', teachers: [{ name: 'Enseignant Test', subject: 'Mathématiques', phone: '699000001', email: 'enseignant@example.test' }] }
      },
      'financial-account': {
        scope: 'finance:student-account:read',
        response: { student: { id: 9001, name: 'Élève Test' }, charges: [], payments: [], totals: { charged: 0, paid: 0, balance: 0 } }
      },
      'timetable': {
        scope: 'timetable:student:read',
        response: { className: '6e A', entries: [{ day: 'Lundi', startTime: '08:00', endTime: '09:00', subject: 'Mathématiques' }] }
      }
    };
    global.fetch = async (url, options) => {
      if (String(url).startsWith(base)) return originalFetch(url, options);
      const parsed = new URL(url);
      if (parsed.pathname.endsWith('/report-cards/sequences/1')) {
        assert.equal(parsed.searchParams.get('schoolYearId'), '2026');
        const token = String(options.headers.authorization || options.headers.Authorization || '').replace(/^Bearer /, '');
        const claims = assertGescoAssertion(token);
        assert.equal(claims.student_id, 9001);
        assert.equal(claims.sequence_number, 1);
        assert.equal(claims.scope, 'report-cards:sequence:read');
        return new Response(JSON.stringify({ error: 'PUBLISHED_SEQUENCE_NOT_FOUND' }), { status: 404, headers: { 'content-type': 'application/json' } });
      }
      const resource = Object.keys(resources).find(key => key === 'report-card-sequence-2'
        ? parsed.pathname.endsWith('/report-cards/sequences/2')
        : parsed.pathname.endsWith('/' + key));
      assert.ok(resource, 'la route GESCO doit correspondre à une ressource autorisée');
      const expectedPath = resource === 'report-card-sequence-2'
        ? '/api/integrations/portal/students/9001/report-cards/sequences/2'
        : '/api/integrations/portal/students/9001/' + resource;
      assert.equal(parsed.pathname, expectedPath);
      assert.equal(parsed.searchParams.get('schoolYearId'), '2026');
      const token = String(options.headers.authorization || options.headers.Authorization || '').replace(/^Bearer /, '');
      const claims = assertGescoAssertion(token);
      assert.equal(claims.iss, 'le-portail');
      assert.equal(claims.aud, 'gesco');
      assert.equal(claims.sub, '101');
      assert.equal(claims.student_id, 9001);
      assert.equal(claims.scope, resources[resource].scope);
      assert.ok(claims.exp - claims.iat <= 90);
      upstreamCalls.push(resource);
      return new Response(JSON.stringify(resources[resource].response), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    };
    try {
      const bulletin = await request('/api/integrations/gesco/children/9001/report-cards/sequences/2', 'GET', undefined, parent);
      assert.equal(bulletin.reportCard.period.sequenceNumber, 2);
      assert.equal(bulletin.reportCard.average, 14.25);
      const unpublishedBulletin = await fetch(base + '/api/integrations/gesco/children/9001/report-cards/sequences/1', {
        headers: { authorization: 'Bearer ' + parent }
      });
      assert.equal(unpublishedBulletin.status, 404, 'un bulletin GESCO non publié doit rester inaccessible au parent');
      assert.match((await unpublishedBulletin.json()).error, /pas encore publié|disponible/i);
      const contacts = await request('/api/integrations/gesco/children/9001/teacher-contacts', 'GET', undefined, parent);
      assert.equal(contacts.teacherContacts.className, '6e A');
      assert.equal(contacts.teacherContacts.teachers[0].name, 'Enseignant Test');
      const finance = await request('/api/integrations/gesco/children/9001/financial-account', 'GET', undefined, parent);
      assert.equal(finance.financialAccount.student.id, 9001);
      assert.equal(finance.financialAccount.totals.balance, 0);
      const timetable = await request('/api/integrations/gesco/children/9001/timetable', 'GET', undefined, parent);
      assert.equal(timetable.timetable.entries[0].subject, 'Mathématiques');
      const denied = await fetch(base + '/api/integrations/gesco/children/9002/teacher-contacts', {
        headers: { authorization: 'Bearer ' + parent }
      });
      assert.equal(denied.status, 403, 'un parent ne peut pas consulter les données GESCO d’un autre enfant');
      const deniedBulletin = await fetch(base + '/api/integrations/gesco/children/9002/report-cards/sequences/2', {
        headers: { authorization: 'Bearer ' + parent }
      });
      assert.equal(deniedBulletin.status, 403, 'un parent ne peut pas consulter le bulletin GESCO d’un autre enfant');
      assert.equal(upstreamCalls.length, 4, 'GESCO est appelé uniquement pour les quatre ressources autorisées');

      // Une année scolaire doit être un entier positif, jamais une chaîne coercible.
      const linkedChild = _db().state.parents.find(item => item.id === 101).children[0];
      const validSchoolYearId = linkedChild.gescoSchoolYearId;
      linkedChild.gescoSchoolYearId = '2026';
      const invalidYearBulletin = await fetch(base + '/api/integrations/gesco/children/9001/report-cards/sequences/2', {
        headers: { authorization: 'Bearer ' + parent }
      });
      assert.equal(invalidYearBulletin.status, 403, 'une année scolaire texte est refusée pour les bulletins');
      const invalidYearFinance = await fetch(base + '/api/integrations/gesco/children/9001/financial-account', {
        headers: { authorization: 'Bearer ' + parent }
      });
      assert.equal(invalidYearFinance.status, 403, 'une année scolaire texte est refusée pour les comptes financiers');
      linkedChild.gescoSchoolYearId = 0;
      const missingYearTimetable = await fetch(base + '/api/integrations/gesco/children/9001/timetable', {
        headers: { authorization: 'Bearer ' + parent }
      });
      assert.equal(missingYearTimetable.status, 403, 'une année scolaire nulle est refusée');
      linkedChild.gescoSchoolYearId = validSchoolYearId;
      assert.equal(upstreamCalls.length, 4, 'aucun appel GESCO ne part avec une année scolaire invalide');
    } finally {
      global.fetch = originalFetch;
      delete process.env.GESCO_API_URL;
      delete process.env.PORTAL_GESCO_SHARED_SECRET;
    }

    const sent = {
      id: 'functional-message-1', parentId: 101,
      senderRole: 'parent', senderId: 'parent:101',
      recipientRole: 'admin', recipientId: null,
      from: 'Parent Test', to: 'Administration',
      subject: 'Demande de renseignement', body: 'Message original',
      createdAt: new Date().toISOString(), read: false
    };
    const forgedPrivate = {
      id: 'forged-private-message', parentId: 101,
      senderRole: 'teacher', senderId: 'teacher:88',
      recipientRole: 'admin', recipientId: null,
      from: 'Enseignant inconnu', to: 'Administration',
      subject: 'Message non destiné au parent', body: 'Contenu privé'
    };
    await request('/api/sync', 'POST', { baseRevision: 1, state: { messages: [forgedPrivate] } }, admin);
    const parentSync = await request('/api/sync', 'POST', { baseRevision: 1, state: { messages: [sent] } }, parent);
    assert.equal(parentSync.state.messages.length, 1, 'le parent retrouve son message sans recevoir un message tiers');
    assert.ok(!parentSync.state.messages.some(message => message.id === 'forged-private-message'), 'le parentId seul ne donne plus accès à un message envoyé par un tiers');
    assert.equal(parentSync.state.messageAudit, undefined, 'le journal reste invisible au parent');
    const parentTamper = Object.assign({}, sent, { body: 'Modification parent', subject: 'Objet modifié', read: true });
    const parentRead = await request('/api/sync', 'POST', { baseRevision: parentSync.revision, state: { messages: [parentTamper] } }, parent);
    assert.equal(parentRead.state.messages[0].body, 'Message original', 'le parent ne peut pas modifier le contenu');
    assert.equal(parentRead.state.messages[0].subject, 'Demande de renseignement', 'le parent ne peut pas modifier l’objet');
    assert.equal(parentRead.state.messages[0].read, true, 'le parent peut marquer le message comme lu');

    const pdfData = 'data:application/pdf;base64,' + Buffer.from('%PDF-1.4\nAttachment test').toString('base64');
    const uploaded = await request('/api/attachments', 'POST', { name: 'justificatif.pdf', data: pdfData }, parent);
    assert.ok(uploaded.id, 'la pièce jointe reçoit un identifiant serveur');
    const attachedMessage = Object.assign({}, sent, {
      id: 'functional-message-attachment', subject: 'Document joint', body: 'Veuillez consulter le document.',
      attach: { fileId: uploaded.id, name: uploaded.name, size: uploaded.size, type: uploaded.mime }
    });
    const directSend = await request('/api/messages', 'POST', { message: attachedMessage }, parent);
    assert.equal(directSend.message.attach.fileId, uploaded.id, 'la pièce jointe serveur est associée au message');
    const ownFile = await fetch(base + '/api/attachments/' + uploaded.id, { headers: { authorization: 'Bearer ' + parent } });
    assert.equal(ownFile.status, 200, 'le parent expéditeur peut récupérer sa pièce jointe');
    const otherFile = await fetch(base + '/api/attachments/' + uploaded.id, { headers: { authorization: 'Bearer ' + otherParent } });
    assert.equal(otherFile.status, 404, 'un autre parent ne peut pas récupérer la pièce jointe');
    const forged = Object.assign({}, sent, { id: 'forged-attachment', subject: 'Fichier tiers', body: 'Test', attach: { fileId: uploaded.id, name: uploaded.name, size: uploaded.size, type: uploaded.mime } });
    const forgedResponse = await fetch(base + '/api/messages', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + otherParent },
      body: JSON.stringify({ message: Object.assign({}, forged, { parentId: 102, senderId: 'parent:102', from: 'Autre Parent' }) })
    });
    assert.equal(forgedResponse.status, 403, 'un parent ne peut pas rattacher le fichier privé d’un autre parent');
    const adminFile = await fetch(base + '/api/attachments/' + uploaded.id, { headers: { authorization: 'Bearer ' + admin } });
    assert.equal(adminFile.status, 200, 'l’administration peut récupérer la pièce jointe');

    for (let n = 0; n < 3; n++) {
      const message = Object.assign({}, sent, { id: 'rate-limit-' + n, subject: 'Message ' + n, body: 'Message de test ' + n });
      await request('/api/messages', 'POST', { message }, parent);
    }
    const blocked = await fetch(base + '/api/messages', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + parent },
      body: JSON.stringify({ message: Object.assign({}, sent, { id: 'rate-limit-blocked', subject: 'Sixième message', body: 'Doit être refusé' }) })
    });
    assert.equal(blocked.status, 429, 'le sixième message dans la fenêtre est bloqué');

    const adminPull = await request('/api/sync', 'POST', { baseRevision: 1, state: { messages: [sent] } }, admin);
    assert.equal(adminPull.state.messages.length, 6, 'l’administration reçoit tous les messages autorisés, y compris le message de test');
    assert.ok(adminPull.state.messages.some(x => x.id === 'forged-private-message'), 'le message tiers reste visible à son destinataire administratif');
    assert.ok(adminPull.state.messages.some(x => x.id === 'functional-message-1'), 'le message initial est présent');
    assert.ok(Array.isArray(adminPull.state.messageAudit), 'le journal est visible à l’administration');
    assert.ok(adminPull.state.messageAudit.some(x => x.event === 'message_created'), 'la création est journalisée');
    assert.ok(adminPull.state.messageAudit.some(x => x.event === 'message_read'), 'la lecture est journalisée');
    assert.ok(adminPull.state.messageAudit.some(x => x.messageId === 'functional-message-attachment' && x.event === 'message_created'), 'un envoi direct est journalisé');

    const tampered = Object.assign({}, sent, { body: 'Message falsifié', subject: 'Objet falsifié', from: 'Usurpateur' });
    const protectedSync = await request('/api/sync', 'POST', {
      baseRevision: adminPull.revision,
      state: { messages: [tampered] }
    }, admin);
    assert.equal(protectedSync.state.messages.find(x => x.id === sent.id).body, 'Message original', 'le contenu est immuable');
    assert.equal(protectedSync.state.messages.find(x => x.id === sent.id).subject, 'Demande de renseignement', 'l’objet est immuable');
    assert.equal(protectedSync.state.messages.find(x => x.id === sent.id).from, 'Parent Test', 'l’expéditeur est immuable');

    const deleteSync = await request('/api/sync', 'POST', {
      baseRevision: protectedSync.revision,
      state: { messages: [] }
    }, admin);
    assert.equal(deleteSync.state.messages.length, 6, 'une synchronisation sans message ne supprime aucun message');

    const finalParent = await request('/api/sync', 'POST', { baseRevision: deleteSync.revision, state: { messages: [sent] } }, parent);
    assert.equal(finalParent.state.messages.find(x => x.id === sent.id).body, 'Message original', 'le parent retrouve le message intact');

    // Les modifications de rattachement GESCO sont journalisées côté serveur et invisibles aux parents.
    const changedParents = JSON.parse(JSON.stringify(adminPull.state.parents));
    const auditParent = changedParents.find(item => String(item.id) === '101');
    assert.ok(auditParent && auditParent.children && auditParent.children[0], 'le parent de test possède un enfant');
    auditParent.children[0].gescoStudentId = 9003;
    auditParent.children[0].gescoSchoolYearId = 2027;
    const changedLinkSync = await request('/api/sync', 'POST', { baseRevision: finalParent.revision, state: { parents: changedParents } }, admin);
    assert.ok(changedLinkSync.state.parentLinkAudit.some(item => item.parentId === '101' && item.action === 'changed' && item.previousStudentId === '9001' && item.studentId === '9003'), 'le changement de lien GESCO est audité');
    assert.ok(changedLinkSync.state.gescoLinkSummary, 'la synthèse GESCO est fournie à l’administration');
    assert.equal(changedLinkSync.state.gescoLinkSummary.linked, 2, 'la synthèse compte les deux liens GESCO actifs');
    assert.equal(changedLinkSync.state.gescoLinkSummary.unchecked, 2, 'les liens sans contrôle courant restent à vérifier');
    assert.equal(changedLinkSync.state.gescoLinkDetails.find(item => item.parentId === '101' && item.childIndex === 0).status, 'unchecked',
      'le détail du rattachement modifié est marqué à vérifier');
    const parentAuditView = await request('/api/sync', 'POST', { baseRevision: changedLinkSync.revision, state: { messages: [sent] } }, parent);
    assert.equal(parentAuditView.state.parentLinkAudit, undefined, 'le journal des rattachements reste invisible au parent');
    assert.equal(parentAuditView.state.gescoLinkSummary, undefined, 'la synthèse GESCO reste réservée à l’administration');
    assert.equal(parentAuditView.state.gescoLinkDetails, undefined, 'les statuts détaillés GESCO restent réservés à l’administration');

    // Un ancien identifiant GESCO ne reste pas accessible après modification du rattachement.
    process.env.GESCO_API_URL = 'https://gesco.test';
    process.env.PORTAL_GESCO_SHARED_SECRET = 'test-secret-for-portal-gesco-integration-32-bytes-minimum';
    const staleLinkFetch = global.fetch;
    let staleLinkUpstreamCalls = 0;
    global.fetch = async (url, options) => {
      if (String(url).startsWith(base)) return staleLinkFetch(url, options);
      staleLinkUpstreamCalls++;
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    };
    try {
      const staleBulletin = await fetch(base + '/api/integrations/gesco/children/9001/report-cards/sequences/2', {
        headers: { authorization: 'Bearer ' + parent }
      });
      assert.equal(staleBulletin.status, 403, 'un ancien rattachement GESCO révoqué ne permet plus de consulter les bulletins');
      const staleFinance = await fetch(base + '/api/integrations/gesco/children/9001/financial-account', {
        headers: { authorization: 'Bearer ' + parent }
      });
      assert.equal(staleFinance.status, 403, 'un ancien rattachement GESCO révoqué ne permet plus de consulter les finances');
      const staleContacts = await fetch(base + '/api/integrations/gesco/children/9001/teacher-contacts', { headers: { authorization: 'Bearer ' + parent } });
      assert.equal(staleContacts.status, 403, 'un ancien rattachement GESCO révoqué ne permet plus de consulter les contacts enseignants');
      const staleTimetable = await fetch(base + '/api/integrations/gesco/children/9001/timetable', { headers: { authorization: 'Bearer ' + parent } });
      assert.equal(staleTimetable.status, 403, 'un ancien rattachement GESCO révoqué ne permet plus de consulter l’emploi du temps');
      assert.equal(staleLinkUpstreamCalls, 0, 'aucune requête GESCO ne part avec un ancien rattachement');
    } finally {
      global.fetch = staleLinkFetch;
      delete process.env.GESCO_API_URL;
      delete process.env.PORTAL_GESCO_SHARED_SECRET;
    }

    // Vérification ponctuelle et sécurisée du lien GESCO réservée à l'administration.
    process.env.GESCO_API_URL = 'https://gesco.test';
    process.env.PORTAL_GESCO_SHARED_SECRET = 'test-secret-for-portal-gesco-integration-32-bytes-minimum';
    const reconciliationFetch = global.fetch;
    let reconciliationCalls = 0;
    global.fetch = async (url, options) => {
      if (String(url).startsWith(base)) return reconciliationFetch(url, options);
      const parsed = new URL(url);
      const requestedStudentId = Number(parsed.pathname.match(/students\/(\d+)\/link-status$/)[1]);
      const requestedSchoolYearId = Number(parsed.searchParams.get('schoolYearId'));
      const claims = JSON.parse(Buffer.from(String(options.headers.authorization || options.headers.Authorization).replace(/^Bearer /, '').split('.')[1], 'base64url').toString('utf8'));
      assert.equal(claims.student_id, requestedStudentId);
      assert.equal(claims.school_year_id, requestedSchoolYearId);
      assert.equal(claims.scope, 'student-link:status:read');
      assert.ok(claims.exp - claims.iat <= 90);
      reconciliationCalls++;
      const mismatch = reconciliationCalls === 2;
      return new Response(JSON.stringify({
        studentId: requestedStudentId, checkedSchoolYearId: requestedSchoolYearId, studentExists: true, studentActive: true,
        linkedEnrollmentExists: true, linkedEnrollmentStatus: 'enrolled',
        linkedSchoolYearStatus: 'active', linkedSchoolYear: String(requestedSchoolYearId), linkedClassName: '5e',
        currentActiveEnrollment: mismatch ? { schoolYearId: 2028, schoolYear: '2028-2029', className: '4e' } : { schoolYearId: requestedSchoolYearId, schoolYear: String(requestedSchoolYearId), className: '5e' },
        matchesCurrentActiveEnrollment: !mismatch
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    try {
      const repairWithoutConfirmation = await fetch(base + '/api/admin/gesco-links/repair', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + admin },
        body: JSON.stringify({ parentId: '101', childIndex: 0, studentId: 9004, schoolYearId: 2028 })
      });
      assert.equal(repairWithoutConfirmation.status, 400, 'la correction exige une confirmation explicite');
      assert.equal(reconciliationCalls, 0, 'une correction non confirmée ne contacte pas GESCO');
      const unchangedBeforeRepair = _db().state.parents.find(item => String(item.id) === '101').children[0];
      assert.equal(unchangedBeforeRepair.gescoStudentId, 9003, 'une correction non confirmée ne modifie pas le lien');
      assert.equal(unchangedBeforeRepair.gescoSchoolYearId, 2027, 'une correction non confirmée ne modifie pas l’année');
      const checked = await request('/api/admin/gesco-links/check', 'POST', { parentId: '101', childIndex: 0 }, admin);
      assert.equal(checked.status, 'verified');
      assert.equal(checked.check.currentActiveEnrollment.schoolYearId, 2027);
      assert.ok(_db().state.parentLinkAudit.some(item => item.action === 'checked' && item.parentId === '101' && item.reconciliationStatus === 'verified'), 'la vérification est journalisée');
      const parentDeniedCheck = await fetch(base + '/api/admin/gesco-links/check', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + parent },
        body: JSON.stringify({ parentId: '101', childIndex: 0 })
      });
      assert.equal(parentDeniedCheck.status, 403, 'un parent ne peut pas lancer la réconciliation');
      const adminMismatch = await request('/api/admin/gesco-links/check', 'POST', { parentId: '101', childIndex: 0 }, admin);
      assert.equal(adminMismatch.status, 'mismatch', 'un écart GESCO est détecté sans modifier le lien');
      assert.equal(adminMismatch.reason, 'year_changed',
        'un changement d’année scolaire est identifié précisément');
      assert.equal(adminMismatch.reasonLabel, 'Changement d’année scolaire détecté');
      const mismatchAudit = _db().state.parentLinkAudit.find(item =>
        item.action === 'checked' && item.parentId === '101' && item.reconciliationStatus === 'mismatch');
      assert.equal(mismatchAudit.reconciliationReason, 'year_changed',
        'le motif du changement d’année est conservé dans le journal');
      assert.equal(mismatchAudit.currentSchoolYearId, 2028);
      assert.equal(reconciliationCalls, 2, 'seule l’administration déclenche les vérifications GESCO');
      const unchangedLink = _db().state.parents.find(item => String(item.id) === '101').children[0];
      assert.equal(unchangedLink.gescoStudentId, 9003, 'la réconciliation ne modifie pas le lien élève');
      assert.equal(unchangedLink.gescoSchoolYearId, 2027, 'la réconciliation ne modifie pas l’année liée');
      const repaired = await request('/api/admin/gesco-links/repair', 'POST', { parentId: '101', childIndex: 0, studentId: 9004, schoolYearId: 2028, confirmation: 'CORRIGER LE RATTACHEMENT' }, admin);
      assert.equal(repaired.ok, true, 'la correction explicitement confirmée et validée par GESCO aboutit');
      assert.equal(repaired.previousStudentId, 9003, 'l’ancien ID est retourné et auditable');
      const correctedChild = _db().state.parents.find(item => String(item.id) === '101').children[0];
      assert.equal(correctedChild.gescoStudentId, 9004, 'le nouvel ID vérifié est enregistré');
      assert.equal(correctedChild.gescoSchoolYearId, 2028, 'la nouvelle année vérifiée est enregistrée');
      assert.ok(_db().state.parentLinkAudit.some(item => item.action === 'admin-corrected' && item.parentId === '101' && item.previousStudentId === 9003 && item.studentId === 9004), 'la correction admin est auditée avec ancien et nouveau lien');
      // Avec plusieurs enfants, l'audit doit pointer vers l'enfant réellement corrigé.
      _db().state.parents.push({
        id: 303,
        children: [
          { name: 'Premier Test', className: '6e', gescoStudentId: 9301, gescoSchoolYearId: 2027 },
          { name: 'Second Test', className: '5e', gescoStudentId: 9302, gescoSchoolYearId: 2027 }
        ]
      });
      const secondChildRepair = await request('/api/admin/gesco-links/repair', 'POST', {
        parentId: '303', childIndex: 1, studentId: 9303, schoolYearId: 2028,
        confirmation: 'CORRIGER LE RATTACHEMENT'
      }, admin);
      assert.equal(secondChildRepair.ok, true, 'le deuxième enfant peut être corrigé après vérification GESCO');
      const expectedSecondChildRef = '303:' + crypto.createHash('sha256')
        .update('second test|5e|0').digest('hex').slice(0, 20);
      const secondChildAudit = _db().state.parentLinkAudit.find(item =>
        item.action === 'admin-corrected' && item.parentId === '303' && item.studentId === 9303);
      assert.equal(secondChildAudit.childRef, expectedSecondChildRef,
        'le journal identifie le deuxième enfant corrigé et non le premier enfant du parent');
      assert.equal(_db().state.parents.find(item => String(item.id) === '303').children[0].gescoStudentId, 9301,
        'la correction du deuxième enfant ne modifie pas le premier');
      const checkedSecondChild = await request('/api/admin/gesco-links/check', 'POST', {
        parentId: '303', childIndex: 1
      }, admin);
      assert.equal(checkedSecondChild.status, 'verified',
        'la vérification GESCO du deuxième enfant aboutit indépendamment');
      const secondChildCheckAudit = _db().state.parentLinkAudit.find(item =>
        item.action === 'checked' && item.parentId === '303' && item.studentId === 9303);
      assert.equal(secondChildCheckAudit.childRef, expectedSecondChildRef,
        'le journal de vérification identifie le deuxième enfant et non le premier');


    } finally {
      global.fetch = reconciliationFetch;
      delete process.env.GESCO_API_URL;
      delete process.env.PORTAL_GESCO_SHARED_SECRET;
    }

    const unlinkedParents = JSON.parse(JSON.stringify(changedParents));
    delete unlinkedParents.find(item => String(item.id) === '101').children[0].gescoStudentId;
    delete unlinkedParents.find(item => String(item.id) === '101').children[0].gescoSchoolYearId;
    const unlinkedSync = await request('/api/sync', 'POST', { baseRevision: parentAuditView.revision, state: { parents: unlinkedParents } }, admin);
    assert.ok(unlinkedSync.state.parentLinkAudit.some(item => item.parentId === '101' && item.action === 'unlinked' && item.previousStudentId === '9004'), 'le retrait du lien GESCO corrigé est audité');
    // Le changement de code révoque les autres appareils sans déconnecter l'appareil courant.
    const secondParentLogin = await request('/api/auth/login', 'POST', { username: 'Parent Test', password: '7391' });
    const changedPin = await request('/api/auth/password', 'POST', { currentPassword: '7391', newPassword: '7392' }, parent);
    assert.equal(changedPin.ok, true);
    const currentSessionStillWorks = await request('/api/sync', 'POST', { baseRevision: unlinkedSync.revision, state: { messages: [sent] } }, parent);
    assert.ok(currentSessionStillWorks.state.messages.some(item => item.id === sent.id), 'la session qui change le code reste active');
    const revokedSession = await fetch(base + '/api/sync', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + secondParentLogin.token },
      body: JSON.stringify({ baseRevision: currentSessionStillWorks.revision, state: { messages: [sent] } })
    });
    assert.equal(revokedSession.status, 401, 'les autres sessions du compte sont révoquées après changement du code');
    const newPinLogin = await request('/api/auth/login', 'POST', { username: 'Parent Test', password: '7392' });
    assert.ok(newPinLogin.token, 'le nouveau code permet une nouvelle connexion');

    // Vérification des droits propres à chaque fonction de direction.
    await request('/api/sync', 'POST', {
      baseRevision: _db().revision,
      state: {
        staff: [
          { id: 77, name: 'Comptable Test', role: 'comptable', phone: '699000077' },
          { id: 78, name: 'Vice Test', role: 'vice', phone: '699000078' },
          { id: 79, name: 'Prefet Test', role: 'prefet', phone: '699000079' },
          { id: 80, name: 'Surveillant Test', role: 'surveillant', phone: '699000080' }
        ],
        teachers: [{ id: 88, name: 'Enseignant Test', subjects: ['Mathématiques'], classes: ['6e'] }],
        students: [{ id: 900, name: 'Élève Test', className: '6e' }],
        grades: [{ id: 'role-grade', student: 'Élève Test', className: '6e', subject: 'Mathématiques', score: 12 }],
        absences: [{ id: 'role-absence', student: 'Élève Test', className: '6e', date: '2026-12-01' }],
        bulletins: [{ id: 'role-bulletin', kind: 'class', className: '6e', sequence: 1 }]
      }
    }, admin);
    const staffProfiles = [
      { username: 'Comptable Test', role: 'comptable' },
      { username: 'Vice Test', role: 'vice' },
      { username: 'Prefet Test', role: 'prefet' },
      { username: 'Surveillant Test', role: 'surveillant' }
    ];
    for (const profile of staffProfiles) {
      const setup = await request('/api/auth/setup', 'POST', { username: profile.username, pin: '9573' });
      assert.ok(setup.token, 'le compte ' + profile.username + ' peut être activé');
      const snapshot = await request('/api/sync', 'POST', { baseRevision: _db().revision, state: {} }, setup.token);
      assert.equal(snapshot.state.supervisor.staffRole, profile.role, 'le rôle ' + profile.role + ' est conservé');
      const gradeBefore = _db().state.grades.find(item => item.id === 'role-grade');
      const absenceBefore = _db().state.absences.find(item => item.id === 'role-absence');
      const bulletinBefore = _db().state.bulletins.find(item => item.id === 'role-bulletin');
      await request('/api/sync', 'POST', { baseRevision: _db().revision, state: {
        grades: [{ id: 'role-grade', className: '6e', score: 20 }],
        absences: [{ id: 'role-absence', className: '6e', status: 'justified' }],
        bulletins: [{ id: 'role-bulletin', kind: 'class', className: '6e', sequence: 1, name: 'Nom falsifié', available: true }],
        bulletinHistory: [{ id: 'forged-history-' + profile.role, teacherId: 88, parentId: 101, forwardedBy: 88, action: 'opened' }]
      } }, setup.token);
      assert.equal(_db().state.grades.find(item => item.id === 'role-grade').score, gradeBefore.score, 'les profils de direction ne modifient pas les notes');
      assert.ok(_db().state.grades.some(item => item.id === 'role-grade'), 'les profils de direction ne suppriment pas les notes');
      assert.ok(!_db().state.bulletinHistory.some(item => item.id === 'forged-history-' + profile.role), 'un profil de direction ne peut pas fabriquer un historique de bulletin');
      if (profile.role === 'surveillant') assert.equal(_db().state.absences.find(item => item.id === 'role-absence').status, 'justified', 'le surveillant général suit les absences');
      else assert.equal(_db().state.absences.find(item => item.id === 'role-absence').status, absenceBefore.status, 'les autres profils ne modifient pas les absences');
      if (profile.role === 'vice' || profile.role === 'prefet') {
        const updatedBulletin = _db().state.bulletins.find(item => item.id === 'role-bulletin');
        assert.equal(updatedBulletin.available, true, 'vice-principal et préfet peuvent rendre le bulletin disponible');
        assert.equal(updatedBulletin.name, bulletinBefore.name, 'les métadonnées du bulletin restent protégées');
      } else assert.equal(_db().state.bulletins.find(item => item.id === 'role-bulletin').available, bulletinBefore.available, 'ce profil ne modifie pas les bulletins');
      if (profile.role === 'comptable') {
        assert.deepEqual(snapshot.state.parents, [], 'le comptable ne reçoit pas la liste des parents');
        assert.deepEqual(snapshot.state.students, [], 'le comptable ne reçoit pas la liste des élèves');
        assert.deepEqual(snapshot.state.teachers, [], 'le comptable ne reçoit pas la liste des enseignants');
        assert.deepEqual(snapshot.state.grades, [], 'le comptable ne reçoit pas les notes');
        assert.deepEqual(snapshot.state.absences, [], 'le comptable ne reçoit pas les absences');
        assert.deepEqual(snapshot.state.bulletins, [], 'le comptable ne reçoit pas les bulletins');
      } else {
        assert.ok(snapshot.state.teachers.length > 0, 'le profil ' + profile.role + ' consulte les enseignants');
        assert.ok(snapshot.state.students.length > 0, 'le profil ' + profile.role + ' consulte les élèves');
        assert.equal(snapshot.state.grades.length, 1, 'le profil ' + profile.role + ' consulte les notes');
        assert.equal(snapshot.state.absences.length, 1, 'le profil ' + profile.role + ' consulte les absences');
        if (profile.role === 'vice' || profile.role === 'prefet') assert.equal(snapshot.state.bulletins.length, 1, 'le profil ' + profile.role + ' consulte les bulletins de classe');
        if (profile.role === 'surveillant') {
          assert.deepEqual(snapshot.state.bulletins, [], 'le surveillant général ne reçoit pas les bulletins');
        }
      }
    }

    // La suppression d'un compte provisionné retire aussi ses abonnements push : ils ne doivent pas ressurgir si son identifiant est réutilisé.
    _db().push['parent:102'] = [{ endpoint: 'https://push.example.test/old-parent-device', keys: { p256dh: 'old', auth: 'old' } }];
    await request('/api/sync', 'POST', { baseRevision: _db().revision, state: {
      parents: [{ id: 101, name: 'Parent Test', phone: '699000101', children: [{ name: 'Élève Test', className: '6e', gescoStudentId: 9001, gescoSchoolYearId: 2026 }] }]
    } }, admin);
    assert.equal(_db().accounts['parent:102'], undefined, 'le compte retiré du référentiel est supprimé');
    assert.equal(_db().push['parent:102'], undefined, 'les abonnements push de l’ancien compte sont supprimés avec lui');

    process.stdout.write('Tests fonctionnels réussis : authentification, envoi parent, pièces jointes privées, limitation des envois, journal d’audit, immutabilité et non-suppression des messages.\n');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
})().catch(err => {
  console.error(err);
  try { server.close(); } catch (_) {}
  process.exitCode = 1;
});
