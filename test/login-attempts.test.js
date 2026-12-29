'use strict';

const assert = require('node:assert/strict');
const { createAttemptStore } = require('../login-attempts');

const attempts = createAttemptStore({ maxKeys: 100, sweepEvery: 10 });
for (let i = 0; i < 150; i++) attempts.recordFailure('random-user-' + i, 60000, 1000);
assert.ok(attempts.size() <= 100, 'le nombre de clés de limitation reste borné');

attempts.recordFailure('expired-user', 1000, 1000);
assert.equal(attempts.isBlocked('expired-user', 1, 1000, 2500), false, 'une clé expirée ne bloque plus la connexion');
assert.equal(attempts.size() <= 100, true);

attempts.recordFailure('known-user', 60000, 3000);
attempts.recordFailure('known-user', 60000, 3001);
assert.equal(attempts.isBlocked('known-user', 2, 60000, 3002), true, 'les échecs successifs sont comptabilisés');
attempts.clear('known-user');
assert.equal(attempts.isBlocked('known-user', 1, 60000, 3003), false, 'une connexion réussie peut effacer le compteur');

process.stdout.write('Tests des compteurs de tentatives réussis.\\n');
