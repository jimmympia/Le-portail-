'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileStore } = require('../store');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portail-rate-limit-'));
  try {
    const now = 1_800_000_000_000;
    const first = fileStore(dir);
    assert.equal(await first.load(), null);
    first.save({ revision: 0, state: {}, accounts: {}, sessions: {}, files: {} });
    await first.flush();

    for (let i = 0; i < 5; i++) {
      assert.equal(await first.consumeRateLimit('parent-message:42', now + i, 600000, 5), true);
    }
    assert.equal(await first.consumeRateLimit('parent-message:42', now + 5, 600000, 5), false);
    await first.flush();

    const restarted = fileStore(dir);
    const restored = await restarted.load();
    assert.ok(restored && restored._rateLimits, 'les tentatives sont enregistrées dans le fichier de données');
    assert.equal(await restarted.consumeRateLimit('parent-message:42', now + 6, 600000, 5), false,
      'la limite reste active après redémarrage');
    assert.equal(await restarted.consumeRateLimit('parent-message:42', now + 600002, 600000, 5), true,
      'un nouvel envoi est permis après expiration de la fenêtre');
    await restarted.flush();
    process.stdout.write('Test réussi : limitation locale persistante après redémarrage et expiration de la fenêtre.\\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
