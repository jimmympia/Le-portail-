'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const push = require('../push');

function b64uDecode(value) {
  return Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4), 'base64');
}

(async () => {
  // Endpoint validation: HTTPS provider hosts/subdomains only outside test mode.
  assert.equal(push.endpointAllowed('https://fcm.googleapis.com/fcm/send/demo', false), true);
  assert.equal(push.endpointAllowed('https://updates.push.services.mozilla.com/wpush/v2/demo', false), true);
  assert.equal(push.endpointAllowed('http://fcm.googleapis.com/send/demo', false), false);
  assert.equal(push.endpointAllowed('https://googleapis.com.attacker.test/push', false), false);
  assert.equal(push.endpointAllowed('https://attacker.test/push', false), false);
  assert.equal(push.endpointAllowed('not a URL', false), false);
  assert.equal(push.endpointAllowed('http://localhost:8080/push', true), true);

  // Payload encryption/decryption round-trip with real browser-like ECDH keys.
  const ua = crypto.createECDH('prime256v1');
  ua.generateKeys();
  const auth = crypto.randomBytes(16);
  const subscription = { p256dh: push.b64u(ua.getPublicKey()), auth: push.b64u(auth) };
  const payload = JSON.stringify({ title: 'Test', body: 'Notification privée', tag: 'pp-test' });
  const encrypted = push.encryptPayload(payload, subscription.p256dh, subscription.auth);
  assert.notEqual(encrypted.toString('utf8'), payload, 'le contenu est chiffré');
  assert.equal(push.decryptPayload(encrypted, push.b64u(ua.getPrivateKey()), subscription.p256dh, subscription.auth), payload);

  // VAPID JWT must carry the correct push-service audience, expiry and valid ES256 signature.
  const vapid = push.generateVapid();
  const endpoint = 'https://fcm.googleapis.com/fcm/send/example';
  const now = 1_800_000_000_000;
  const authorization = push.vapidHeader(vapid, endpoint, 'mailto:security@example.org', now);
  const token = authorization.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.ok(token, 'en-tête VAPID conforme');
  const parts = token[1].split('.');
  const header = JSON.parse(b64uDecode(parts[0]));
  const claims = JSON.parse(b64uDecode(parts[1]));
  assert.deepEqual(header, { typ: 'JWT', alg: 'ES256' });
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  assert.equal(claims.exp, Math.floor(now / 1000) + 12 * 3600);
  assert.equal(claims.sub, 'mailto:security@example.org');
  const publicKey = crypto.createPublicKey(vapid.privateKeyPem);
  assert.equal(crypto.verify('sha256', Buffer.from(parts[0] + '.' + parts[1]), { key: publicKey, dsaEncoding: 'ieee-p1363' }, b64uDecode(parts[2])), true);

  process.stdout.write('Tests push réussis : endpoints, chiffrement, déchiffrement et signature VAPID.\\n');
})().catch(err => { console.error(err); process.exitCode = 1; });
