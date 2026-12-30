'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const html=fs.readFileSync(require('node:path').join(__dirname,'..','index.html'),'utf8');
const match=/<script id="pp-outbox-storage">([\s\S]*?)<\/script>/.exec(html);
assert.ok(match,'le stockage outbox non destructif doit être présent');
function harness(seed,failWrites){
 const data=new Map(Object.entries(seed||{}));
 const storage={getItem:k=>data.has(k)?data.get(k):null,setItem(k,v){if(failWrites)throw new Error('quota dépassé');data.set(k,String(v));},removeItem:k=>data.delete(k)};
 const window={};vm.runInNewContext(match[1],{window,JSON,Date,Math,Error});
 return {api:window.PPOutboxStorage.create(storage,'queue'),data};
}
test('conserve le 201e élément et tous les suivants',()=>{
 const h=harness();const items=Array.from({length:201},(_,i)=>({id:String(i)}));
 assert.equal(h.api.save(items),true);assert.equal(h.api.load().length,201);assert.equal(h.api.load()[0].id,'0');
});
test('préserve le JSON corrompu et bloque toute écriture destructive',()=>{
 const raw='{"queue":';const h=harness({queue:raw});
 assert.throws(()=>h.api.load(),/illisible/);assert.equal(h.data.get('queue'),raw);
 const backup=[...h.data.keys()].find(k=>k.startsWith('queue.corrupt.'));
 assert.ok(backup);assert.equal(h.data.get(backup),raw);assert.throws(()=>h.api.save([]),/illisible/);
});
test('signale le quota sans confirmer la nouvelle opération',()=>{
 const h=harness({},true);assert.throws(()=>h.api.enqueue('message',{id:7}),/quota dépassé/);assert.equal(h.data.has('queue'),false);
});
test('la file des événements de bulletins ne tronque plus les éléments anciens',()=>{
 const start=html.indexOf('<script id="pp23108-outbox-bulletins">');
 const end=html.indexOf('</script>',start);
 const source=html.slice(start,end);
 assert.ok(start>=0);assert.match(source,/q\.push\(item\)/);
 assert.doesNotMatch(source,/q\.length\s*>\s*300|q\.splice\(0/);
});
test('le module IndexedDB prévoit migration, restauration et copie durable',()=>{
 const start=html.indexOf('<script id="pp-outbox-indexeddb">');
 const end=html.indexOf('</script>',start);
 const source=start>=0&&end>start?[html.slice(start,end)]:null;
 assert.ok(source,'le gestionnaire IndexedDB est intégré');
 assert.match(source[0],/migration-localStorage/);
 assert.match(source[0],/restored/);
 assert.match(source[0],/transaction\(STORE,'readwrite'\)/);
 assert.match(source[0],/updatedAt/);
});
test('le stockage local existant reste le repli en cas de panne IndexedDB',()=>{
 assert.match(html,/Opération conservée dans localStorage, IndexedDB en erreur/);
 assert.match(html,/La file principale reste conservée dans le stockage local du navigateur/);
});
test('une file vide n’est créée que si aucune donnée antérieure n’existe',()=>{
 const h=harness();assert.equal(h.api.load().length,0);h.api.enqueue('message',{id:1});assert.equal(h.api.load().length,1);
});

test('utilise un verrou Web Locks pour éviter deux vidages simultanés entre onglets',()=>{
 const start=html.indexOf('<script id="pp23117-sprint3">');
 const end=html.indexOf('</script>',start);
 assert.ok(start>=0&&end>start,'le gestionnaire de file doit être présent');
 const source=html.slice(start,end);
 assert.match(source,/portail-parents-outbox-flush/);
 assert.match(source,/locks\.request\([^,]+,\s*\{\s*mode:\s*'exclusive'\s*\}/);
 assert.match(source,/if\s*\(!locks\s*\|\|\s*typeof locks\.request !== 'function'\) return localFlush\(silent\)/);
});
