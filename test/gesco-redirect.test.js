'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const server = fs.readFileSync(require.resolve('../server.js'), 'utf8');
const gescoRoutes = server.split("/api/integrations/gesco/students/search")[1];
assert.ok(gescoRoutes, 'routes GESCO présentes');
const calls = [...gescoRoutes.matchAll(/fetch\(endpoint,\s*\{([\s\S]*?)\}\)/g)];

test('toutes les requêtes GESCO authentifiées refusent les redirections', () => {
  assert.equal(calls.length, 5, 'les cinq requêtes d’intégration GESCO sont couvertes, vérification et correction de lien incluses');
  for (const call of calls) assert.match(call[1], /redirect:\s*'manual'/, 'ne pas transmettre assertion ou secret à une destination redirigée');
});
