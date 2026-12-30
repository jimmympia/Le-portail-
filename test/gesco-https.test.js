'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const server = fs.readFileSync(require.resolve('../server.js'), 'utf8');
const gescoRoutes = server.split('/api/integrations/gesco/students/search')[1];
assert.ok(gescoRoutes, 'routes GESCO présentes');
const checks = [...gescoRoutes.matchAll(/need\(endpoint\.protocol === 'https:' \|\| \(endpoint\.protocol === 'http:' && \['localhost', '127\.0\.0\.1', '\[::1\]'\]\.includes\(endpoint\.hostname\)\), 503, 'GESCO doit utiliser HTTPS hors développement local'\)/g)];

test('les intégrations GESCO exigent HTTPS sauf sur loopback local', () => {
  assert.equal(checks.length, 5, 'les cinq intégrations GESCO, dont la correction admin, sont couvertes');
  assert.doesNotMatch(gescoRoutes, /\['http:', 'https:'\]\.includes\(endpoint\.protocol\)/,
    'HTTP ne doit pas être autorisé pour une adresse distante');
});
console.log('HTTPS GESCO : test de sécurité réussi.');
