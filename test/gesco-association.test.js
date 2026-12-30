'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require.resolve('../index.html'), 'utf8');
const start = html.indexOf('function collectChildren(){');
assert.notEqual(start, -1, 'collectChildren doit exister');
const end = html.indexOf('\n}\n', start);
assert.notEqual(end, -1, 'collectChildren doit être une fonction complète');
const source = html.slice(start, end + 3);

function runCollect(yearValue, studentValue = '9001') {
  const calls = [];
  const fields = {
    '.child-name': [{ value: 'Élève Test' }],
    '.child-class': [{ value: '6e A' }],
    '.child-gesco-id': [{ value: studentValue, dataset: { verified: 'true', legacyId: '' } }],
    '.child-gesco-year-id': [{ value: yearValue }]
  };
  const context = {
    document: { querySelectorAll: selector => fields[selector] || [] },
    toast: message => calls.push(message),
    Number,
    String
  };
  const result = vm.runInNewContext(source + '\ncollectChildren();', context);
  return { result, calls };
}

const valid = runCollect('2026');
assert.equal(valid.result.length, 1);
assert.equal(valid.result[0].gescoStudentId, 9001);
assert.equal(typeof valid.result[0].gescoStudentId, 'number',
  'l’identifiant GESCO doit être enregistré comme entier pour la vérification côté serveur');
assert.equal(valid.result[0].gescoSchoolYearId, 2026);
assert.equal(typeof valid.result[0].gescoSchoolYearId, 'number',
  'l’année scolaire doit être enregistrée comme entier pour le contrôle serveur');

const invalid = runCollect('année-invalide');
assert.equal(invalid.result.length, 1);
assert.equal(invalid.result[0].gescoStudentId, undefined,
  'un identifiant GESCO ne doit pas être confirmé sans année scolaire valide');
assert.equal(invalid.calls.length, 1);

const malformedId = runCollect('2026', '9001x');
assert.equal(malformedId.result[0].gescoStudentId, undefined,
  'un identifiant non numérique ne doit pas être enregistré comme rattachement vérifié');
assert.equal(malformedId.calls.length, 1,
  'un identifiant GESCO invalide doit déclencher un message de correction');
console.log('Association GESCO parent-enfant : tests réussis.');

// Les exports CSV doivent neutraliser les cellules pouvant devenir des formules.
const csvStart = html.indexOf('function csvEscape(v){');
assert.notEqual(csvStart, -1, 'csvEscape doit exister');
const csvEnd = html.indexOf('\n}', csvStart);
assert.notEqual(csvEnd, -1, 'csvEscape doit être une fonction complète');
const csvSource = html.slice(csvStart, csvEnd + 2);
const csvEscape = vm.runInNewContext('(' + csvSource.replace('function csvEscape(v)', 'function(v)') + ')');
assert.equal(csvEscape('=1+1'), "'=1+1");
assert.equal(csvEscape('  @SUM(A1:A2)'), "'  @SUM(A1:A2)");
assert.equal(csvEscape('-2+3'), "'-2+3");
assert.equal(csvEscape('+SUM(A1:A2)'), "'+SUM(A1:A2)");
assert.equal(csvEscape(String.fromCharCode(9) + '=1+1'), "'" + String.fromCharCode(9) + '=1+1', 'une tabulation initiale ne doit pas laisser une formule active');
assert.equal(csvEscape(String.fromCharCode(13) + '@SUM(A1:A2)'), '"' + "'" + String.fromCharCode(13) + '@SUM(A1:A2)' + '"', 'un retour chariot initial ne doit pas laisser une formule active');
assert.equal(csvEscape(String.fromCharCode(10) + '=1+1'), '"' + "'" + String.fromCharCode(10) + '=1+1' + '"', 'un saut de ligne initial ne doit pas laisser une formule active');
assert.equal(csvEscape('Nom; avec séparateur'), '"Nom; avec séparateur"');
assert.equal(csvEscape('texte "cité"'), '"texte ""cité"""');
