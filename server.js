'use strict';
/* Portail Parents — serveur central (CST Manjo). Aucune dépendance obligatoire (pg seulement avec DATABASE_URL). */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { createStore } = require('./store');
const push = require('./push');
const { createAttemptStore } = require('./login-attempts');

const VERSION = '1.2.0';
const SERVICE = 'portail-parents-server';
const PORT = Number(process.env.PORT) || 3000;
const MAX_BODY = (Number(process.env.MAX_BODY_MB) || 30) * 1024 * 1024;
const SESSION_TTL = 12 * 3600;                        // secondes (le client attend 43200)
const ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
/* Fichiers de l'application : dossier public/ s'il existe, sinon directement à la racine (liste blanche). */
const HAS_PUBLIC = fs.existsSync(path.join(__dirname, 'public'));
const PUBLIC_DIR = HAS_PUBLIC ? path.join(__dirname, 'public') : __dirname;
const ROOT_ALLOWED = new Set(['index.html', 'manifest.json', 'sw.js', 'icon-192.png', 'icon-512.png']);

/* ---------- jeux de clés synchronisées ---------- */
const ARRAY_ADMIN = ['teachers', 'parents', 'classes', 'subjects', 'sequences', 'templates', 'events', 'students', 'staff'];
const OBJECT_ADMIN = ['classPrincipals', 'supervisor', 'profiles', 'smsSettings', 'whatsappSettings', 'school', 'messageCases'];
const SHARED = ['messages', 'bulletins', 'bulletinRequests', 'bulletinHistory', 'grades', 'absences', 'annonces', 'profileRequests'];
/* Personnel de direction : droits de chaque fonction (surveillant = compte historique). vie : 'write' (saisie) ou 'read' (lecture) */
const STAFF_ROLES = {
  surveillant: { label: 'Surveillant général', vie: 'write', notes: true, bulletins: false, annonces: false },
  vice: { label: 'Vice-principal', vie: 'read', notes: true, bulletins: true, annonces: true },
  prefet: { label: 'Préfet des études', vie: 'read', notes: true, bulletins: true, annonces: true },
  comptable: { label: 'Comptable', vie: false, notes: false, bulletins: false, annonces: true }
};
const capsOf = acc => STAFF_ROLES[(acc && acc.staffRole) || 'surveillant'] || STAFF_ROLES.surveillant;
const MAX_ATTACH = (Number(process.env.MAX_ATTACH_MB) || 6) * 1024 * 1024;
const MAX_RECORDS = 60000;
const MAX_FILE = (Number(process.env.MAX_FILE_MB) || 10) * 1024 * 1024;
const PUSH_ON = process.env.PUSH_ENABLED !== 'false';
const PUSH_ALLOW_ANY = process.env.PUSH_ALLOW_ANY === 'true';      // tests uniquement
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:admin@cst-manjo.cm';
const BACKUP_EVERY = Number(process.env.BACKUP_EVERY_MS) || (Number(process.env.BACKUP_EVERY_HOURS) || 24) * 3600 * 1000;
const BACKUP_KEEP = Number(process.env.BACKUP_KEEP) || 30;

/* ---------- utilitaires ---------- */
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const norm = s => String(s == null ? '' : s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const digits = s => String(s == null ? '' : s).replace(/\D/g, '');
const phoneKey = s => { const d = digits(s); return d.length >= 8 ? d.slice(-9) : ''; };
const same = (a, b) => { const c = o => { const x = Object.assign({}, o); delete x._rev; return JSON.stringify(x); }; return c(a) === c(b); };
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const isObj = o => o && typeof o === 'object' && !Array.isArray(o);

function hashPw(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { scheme: 'scrypt', salt, hash: crypto.scryptSync(String(pw), salt, 32).toString('hex') };
}
function verifyCred(cred, pw) {
  pw = String(pw == null ? '' : pw);
  if (!cred || !pw) return false;
  if (cred.scheme === 'scrypt') return safeEq(crypto.scryptSync(pw, cred.salt, 32).toString('hex'), cred.hash);
  if (cred.scheme === 'cst-sha256') {      // même hachage que l'application (compatibilité avec les comptes existants)
    return [pw, pw.replace(/\s/g, '')].some(c => safeEq(sha256('CST|' + c + '|Manjo'), cred.hash));
  }
  if (cred.scheme === 'phone') { const k = phoneKey(pw); return !!k && k === cred.hash; }
  if (cred.scheme === 'plain') return [pw, pw.replace(/\s/g, '')].some(c => safeEq(c, cred.hash));
  return false;
}

/* ---------- base en mémoire ---------- */
const store = createStore();
let db = null;
function freshDb() { return { revision: 0, adminRevision: 0, state: {}, accounts: {}, sessions: {}, notifs: {}, files: {}, push: {}, vapid: null, lastBackupAt: 0, createdAt: new Date().toISOString() }; }
const persist = () => store.save(db);

/* ---------- comptes ---------- */
/* Première connexion : les parents, enseignants et le surveillant s'identifient par leur NOM et choisissent eux-mêmes un code à 4 chiffres.
   FIRST_LOGIN_PHONE=false désactive la vérification du numéro de téléphone enregistré lors de ce premier choix. */
const FIRST_LOGIN_PHONE = process.env.FIRST_LOGIN_PHONE !== 'false';
const nameTokens = s => norm(s).replace(/[^a-z0-9 ]/g, ' ').split(' ').filter(Boolean);
function nameMatches(acc, typed) {
  const t = nameTokens(typed);
  if (!t.length) return false;
  return (acc.names || []).some(n => {
    const a = nameTokens(n);
    if (!a.length) return false;
    return t.every(x => a.includes(x)) || a.every(x => t.includes(x));
  });
}
const weakPin = pin => /^(\d)\1{3}$/.test(pin) || ['1234', '4321', '0123', '3210', '1212', '2580', '0852', '1122'].includes(pin);
function provision(kind, rec) {
  if (!rec || rec.id == null) return null;
  const staff = kind === 'staff';
  const id = kind + ':' + rec.id;
  let acc = db.accounts[id], created = false;
  if (!acc) { acc = db.accounts[id] = { id, role: staff ? 'supervisor' : kind, refId: rec.id, cred: null, pending: true }; created = true; }
  acc.role = staff ? 'supervisor' : kind;
  acc.staffRole = staff ? (STAFF_ROLES[rec.role] ? rec.role : 'vice') : (kind === 'supervisor' ? 'surveillant' : undefined);
  acc.label = acc.staffRole ? STAFF_ROLES[acc.staffRole].label : undefined;
  acc.name = rec.name || acc.name || kind;
  acc.names = (kind === 'supervisor' ? [rec.name, rec.username || 'surveillant', 'surveillant'] : [rec.name]).filter(Boolean);
  acc.phoneKey = phoneKey(rec.phone);
  acc.active = rec.active !== false;
  acc.pending = !acc.cred;
  return { created, account: acc };
}
function autoProvision() {
  const st = db.state, keep = new Set(['admin']);
  (st.teachers || []).forEach(t => { const r = provision('teacher', t); if (r) keep.add(r.account.id); });
  (st.parents || []).forEach(p => { const r = provision('parent', p); if (r) keep.add(r.account.id); });
  if (isObj(st.supervisor) && st.supervisor.id != null) { const r = provision('supervisor', st.supervisor); if (r) keep.add(r.account.id); }
  (st.staff || []).forEach(x => { const r = provision('staff', x); if (r) keep.add(r.account.id); });
  for (const id of Object.keys(db.accounts)) if (!keep.has(id)) { delete db.accounts[id]; delete db.notifs[id]; delete db.push[id]; }
  for (const [h, s] of Object.entries(db.sessions)) if (!db.accounts[s.acc]) delete db.sessions[h];
}
function findAccounts(typed, phone) {
  const u = norm(typed);
  if (['admin', norm(process.env.ADMIN_USERNAME || 'admin')].includes(u)) return db.accounts.admin ? [db.accounts.admin] : [];
  let c = Object.values(db.accounts).filter(a => a.role !== 'admin' && nameMatches(a, typed));
  const pk = phoneKey(phone);
  if (pk) c = c.filter(a => a.phoneKey === pk);
  return c;
}
function migrateAccounts() {
  for (const a of Object.values(db.accounts)) {
    if (a.role === 'admin') continue;
    if (!a.names) a.names = [a.name].filter(Boolean);
    if (a.phoneKey === undefined) a.phoneKey = ((a.usernames || []).find(x => String(x).startsWith('tel:')) || '').slice(4);
    a.pending = !a.cred;
  }
  if (process.env.RESET_ALL_ACCESS === 'true') {
    for (const a of Object.values(db.accounts)) if (a.role !== 'admin') { a.cred = null; a.pending = true; }
    db.sessions = Object.fromEntries(Object.entries(db.sessions).filter(([, s]) => (db.accounts[s.acc] || {}).role === 'admin'));
    console.log('[ACCÈS] Tous les comptes (hors administrateur) devront choisir un nouveau code à 4 chiffres.');
  }
}

function ensureAdmin() {
  const username = norm(process.env.ADMIN_USERNAME || 'admin');
  let acc = db.accounts.admin;
  const pw = process.env.ADMIN_PASSWORD;
  if (!acc || (pw && process.env.RESET_ADMIN === 'true')) {
    let pass = pw;
    if (!pass) { pass = crypto.randomBytes(9).toString('base64url'); console.log('\n[ADMIN] Aucun ADMIN_PASSWORD défini. Mot de passe généré (à noter, affiché une seule fois) : ' + pass + '\n'); }
    db.accounts.admin = { id: 'admin', role: 'admin', refId: 'admin', name: 'Administration', usernames: [...new Set(['admin', username])], active: true, cred: hashPw(pass), srcHash: null };
    persist();
  }
}

/* ---------- sessions et limitation de débit ---------- */
const attempts = createAttemptStore();
async function allowParentMessage(acc) {
  return store.consumeRateLimit('parent-message:' + String(acc.id), Date.now(), 10 * 60 * 1000, 5);
}
function tooMany(key, max = 8, win = 10 * 60 * 1000) { return attempts.isBlocked(key, max, win); }
function noteFail(key, win = 10 * 60 * 1000) { attempts.recordFailure(key, win); }
function newSession(acc) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  for (const [h, s] of Object.entries(db.sessions)) if (s.exp < now) delete db.sessions[h];
  db.sessions[sha256(token)] = { acc: acc.id, exp: now + SESSION_TTL * 1000 };
  return token;
}
function authenticate(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!m) return null;
  const s = db.sessions[sha256(m[1])];
  if (!s || s.exp < Date.now()) return null;
  const acc = db.accounts[s.acc];
  return acc && acc.active ? acc : null;
}
function publicUser(acc) {
  return { id: acc.role === 'admin' ? 'admin' : acc.refId, role: acc.role, username: (acc.names || acc.usernames || [])[0] || acc.id, name: acc.name, staffRole: acc.staffRole, label: acc.label };
}

/* ---------- contexte d'un utilisateur ---------- */
function ctxFor(acc) {
  const st = db.state, ctx = { acc, role: acc.role, ref: acc.refId, classes: [], me: null };
  const cls = new Set();
  if (acc.role === 'teacher') {
    const t = (st.teachers || []).find(x => String(x.id) === String(acc.refId)); ctx.me = t || null;
    if (t) { (t.classes || []).forEach(c => cls.add(norm(c))); if (t.principalClass) cls.add(norm(t.principalClass)); }
    Object.entries(st.classPrincipals || {}).forEach(([c, tid]) => { if (String(tid) === String(acc.refId)) cls.add(norm(c)); });
  } else if (acc.role === 'parent') {
    const p = (st.parents || []).find(x => String(x.id) === String(acc.refId)); ctx.me = p || null;
    if (p) { (p.children || []).forEach(c => { if (c) cls.add(norm(typeof c === 'object' ? (c.className || c.classe || c.class) : '')); }); if (p.className) cls.add(norm(p.className)); }
    cls.delete('');
  } else if (acc.role === 'supervisor') {
    ctx.me = String(acc.id).indexOf('staff:') === 0 ? ((st.staff || []).find(x => String(x.id) === String(acc.refId)) || null) : (isObj(st.supervisor) ? st.supervisor : null);
    ctx.label = acc.label || 'Surveillant général'; ctx.caps = capsOf(acc);
  }
  ctx.classes = [...cls];
  return ctx;
}
const inClasses = (ctx, c) => ctx.classes.includes(norm(c));

function parentChildEligible(parent, child, childIndex) {
  if (!isObj(child)) return false;
  const linked = child.gescoStudentId != null || child.gescoSchoolYearId != null;
  if (!linked) return true;
  if (!Number.isSafeInteger(child.gescoStudentId) || child.gescoStudentId <= 0 ||
      !Number.isSafeInteger(child.gescoSchoolYearId) || child.gescoSchoolYearId <= 0) return false;
  const childRef = parentLinkChildRef(parent, childIndex);
  if (!childRef) return false;
  let latest = null;
  for (const event of Array.isArray(db.state.parentLinkAudit) ? db.state.parentLinkAudit : []) {
    if (event && event.childRef === childRef) latest = event;
  }
  return !!latest && latest.action === 'checked' && latest.reconciliationStatus === 'verified' &&
    String(latest.studentId) === String(child.gescoStudentId) &&
    Number(latest.schoolYearId) === child.gescoSchoolYearId;
}
function parentEligibleClasses(parent) {
  const eligible = new Set();
  if (!parent) return eligible;
  const children = Array.isArray(parent.children) ? parent.children : [];
  if (!children.length && parent.className) eligible.add(norm(parent.className));
  children.forEach((child, index) => {
    if (!parentChildEligible(parent, child, index)) return;
    const cls = child.className || child.classe || child.class;
    if (cls) eligible.add(norm(cls));
  });
  return eligible;
}

function visibleMsg(m, ctx) {
  if (ctx.role === 'admin') return true;
  const me = ctx.me;
  const legacy = !m.senderRole && !m.recipientRole;
  if (ctx.role === 'teacher') {
    if (!me) return false;
    return (m.recipientRole === 'teacher' && idIs(m.recipientId, 'teacher', me.id)) ||
      (m.senderRole === 'teacher' && idIs(m.senderId, 'teacher', me.id)) ||
      (legacy && (m.to === me.name || m.from === me.name));
  }
  if (ctx.role === 'supervisor') {
    return (m.recipientRole === 'supervisor' && (m.recipientId == null || idIs(m.recipientId, 'supervisor', ctx.ref))) ||
      (m.senderRole === 'supervisor' && idIs(m.senderId, 'supervisor', ctx.ref)) ||
      (legacy && (m.to === ctx.label || m.from === ctx.label || (me && (m.to === me.name || m.from === me.name)))) ||
      m.group === 'ALL';
  }
  if (ctx.role === 'parent') {
    if (!me) return false;
    if (m.senderRole === 'parent' && idIs(m.senderId, 'parent', me.id)) return true;
    if (m.recipientRole === 'parent' && idIs(m.recipientId, 'parent', me.id)) return true;
    if (legacy && (String(m.parentId) === String(me.id) || m.to === me.name || m.from === me.name)) return true;
    if (m.group === 'ALL') return true;
    if (m.group && inClasses(ctx, m.group)) return true;
    return false;
  }
  return false;
}

/* ---------- fusion des enregistrements partagés ---------- */
const RANK = { deliveryStatus: { local: 0, queued: 0, sent: 1, delivered: 2, read: 3 }, status: { requested: 0, sent: 1, delivered: 2 }, stage: { toPrincipal: 1, sentToParents: 2 } };
const higher = (field, a, b) => { const r = RANK[field] || {}; return (r[b] == null ? -1 : r[b]) > (r[a] == null ? -1 : r[a]) ? b : a; };
function mergeRecord(key, old, inc) {
  const out = Object.assign({}, old || {}, inc);
  if (!old) return out;
  if (key === 'messages') {
    out.read = !!(old.read || inc.read);
    out.readBy = Object.assign({}, old.readBy || {}, inc.readBy || {});
    if (old.readAt || inc.readAt) out.readAt = old.readAt || inc.readAt;
    out.deliveryStatus = higher('deliveryStatus', old.deliveryStatus, inc.deliveryStatus) || out.deliveryStatus;
  } else if (key === 'bulletinRequests') out.status = higher('status', old.status, inc.status);
  else if (key === 'bulletins') out.stage = higher('stage', old.stage, inc.stage);
  return out;
}
const MUT_MSG = ['read', 'readBy', 'readAt', 'deliveryStatus', 'deliveredAt', 'sentAt', 'starred'];
const pick = (src, fields) => { const o = {}; fields.forEach(f => { if (src[f] !== undefined) o[f] = src[f]; }); return o; };

/* Journal serveur append-only : aucune copie du contenu des messages n'est conservée. */
function appendMessageAudit(event, data, ctx, details) {
  if (!Array.isArray(db.state.messageAudit)) db.state.messageAudit = [];
  db.state.messageAudit.push({
    id: crypto.randomBytes(12).toString('hex'), event,
    messageId: data && data.messageId != null ? String(data.messageId) : null,
    conversationKey: data && data.conversationKey != null ? String(data.conversationKey).slice(0, 180) : null,
    actorRole: ctx && ctx.role || 'system',
    actorId: ctx && ctx.ref != null ? String(ctx.ref) : (ctx && ctx.acc ? String(ctx.acc.id) : 'system'),
    details: isObj(details) ? details : {}, at: new Date().toISOString()
  });
  if (db.state.messageAudit.length > 50000) db.state.messageAudit.splice(0, db.state.messageAudit.length - 50000);
}
/* Journal append-only des rattachements GESCO, sans noms ni téléphones. */
function parentLinkSnapshot(parents) {
  const links = new Map();
  for (const parent of Array.isArray(parents) ? parents : []) {
    if (!parent || parent.id == null) continue;
    const occurrences = new Map();
    for (const child of Array.isArray(parent.children) ? parent.children : []) {
      if (!isObj(child)) continue;
      const identity = norm(child.name) + '|' + norm(child.className || child.classe || child.class);
      if (!identity.replace('|', '')) continue;
      const occurrence = occurrences.get(identity) || 0;
      occurrences.set(identity, occurrence + 1);
      const childRef = String(parent.id) + ':' + sha256(identity + '|' + occurrence).slice(0, 20);
      const studentId = child.gescoStudentId == null ? null : String(child.gescoStudentId);
      const year = child.gescoSchoolYearId;
      if (studentId && Number.isSafeInteger(year) && year > 0) links.set(childRef, { parentId: String(parent.id), childRef, studentId, schoolYearId: year });
    }
  }
  return links;
}
function parentLinkChildRef(parent, childIndex) {
  if (!parent || !Array.isArray(parent.children) || !Number.isSafeInteger(childIndex) ||
      childIndex < 0 || childIndex >= parent.children.length) return null;
  const child = parent.children[childIndex];
  if (!isObj(child)) return null;
  const identity = norm(child.name) + '|' + norm(child.className || child.classe || child.class);
  if (!identity.replace('|', '')) return null;
  let occurrence = 0;
  for (let i = 0; i < childIndex; i++) {
    const previous = parent.children[i];
    if (!isObj(previous)) continue;
    const previousIdentity = norm(previous.name) + '|' + norm(previous.className || previous.classe || previous.class);
    if (previousIdentity === identity) occurrence++;
  }
  return String(parent.id) + ':' + sha256(identity + '|' + occurrence).slice(0, 20);
}
function buildGescoLinkSummary(parents, audit) {
  const latestLinkEvents = new Map();
  for (const event of Array.isArray(audit) ? audit : []) {
    if (!event || !event.childRef) continue;
    latestLinkEvents.set(event.childRef, event);
  }
  const summary = { parents: 0, children: 0, linked: 0, unlinked: 0, verified: 0, mismatch: 0, unchecked: 0 };
  for (const parent of Array.isArray(parents) ? parents : []) {
    if (!parent) continue;
    summary.parents++;
    const children = Array.isArray(parent.children) ? parent.children : [];
    for (let index = 0; index < children.length; index++) {
      const child = children[index];
      if (!isObj(child)) continue;
      summary.children++;
      const linked = Number.isSafeInteger(child.gescoStudentId) && child.gescoStudentId > 0 &&
        Number.isSafeInteger(child.gescoSchoolYearId) && child.gescoSchoolYearId > 0;
      if (!linked) { summary.unlinked++; continue; }
      summary.linked++;
      const childRef = parentLinkChildRef(parent, index);
      const check = childRef && latestLinkEvents.get(childRef);
      if (!check || String(check.studentId) !== String(child.gescoStudentId) ||
          Number(check.schoolYearId) !== child.gescoSchoolYearId) summary.unchecked++;
      else if (check.reconciliationStatus === 'verified') summary.verified++;
      else if (check.reconciliationStatus === 'mismatch') summary.mismatch++;
      else summary.unchecked++;
    }
  }
  return summary;
}

function buildGescoLinkDetails(parents, audit) {
  const latestLinkEvents = new Map();
  for (const event of Array.isArray(audit) ? audit : []) {
    if (!event || !event.childRef) continue;
    latestLinkEvents.set(event.childRef, event);
  }
  const details = [];
  for (const parent of Array.isArray(parents) ? parents : []) {
    if (!parent || parent.id == null || !Array.isArray(parent.children)) continue;
    for (let childIndex = 0; childIndex < parent.children.length; childIndex++) {
      const child = parent.children[childIndex];
      if (!isObj(child)) continue;
      const linked = Number.isSafeInteger(child.gescoStudentId) && child.gescoStudentId > 0 && Number.isSafeInteger(child.gescoSchoolYearId) && child.gescoSchoolYearId > 0;
      let status = linked ? 'unchecked' : 'unlinked';
      let checkedAt = null;
      if (linked) {
        const childRef = parentLinkChildRef(parent, childIndex);
        const check = childRef && latestLinkEvents.get(childRef);
        if (check && String(check.studentId) === String(child.gescoStudentId) && Number(check.schoolYearId) === child.gescoSchoolYearId) {
          status = check.reconciliationStatus === 'verified' || check.reconciliationStatus === 'mismatch' ? check.reconciliationStatus : 'unchecked';
          checkedAt = check.at || null;
        }
      }
      details.push({ parentId: String(parent.id), childIndex, status, checkedAt });
    }
  }
  return details;
}

function appendParentLinkAudit(action, link, previous, ctx) {
  if (!Array.isArray(db.state.parentLinkAudit)) db.state.parentLinkAudit = [];
  db.state.parentLinkAudit.push({
    id: crypto.randomBytes(12).toString('hex'), action, parentId: link.parentId, childRef: link.childRef,
    previousStudentId: previous ? previous.studentId : null,
    previousSchoolYearId: previous ? previous.schoolYearId : null,
    studentId: link.studentId || null, schoolYearId: link.schoolYearId || null,
    actorRole: ctx && ctx.role || 'system',
    actorId: ctx && ctx.ref != null ? String(ctx.ref) : (ctx && ctx.acc ? String(ctx.acc.id) : 'system'),
    at: new Date().toISOString()
  });
  if (db.state.parentLinkAudit.length > 50000) db.state.parentLinkAudit.splice(0, db.state.parentLinkAudit.length - 50000);
}
function auditParentLinkChanges(beforeParents, afterParents, ctx) {
  const before = parentLinkSnapshot(beforeParents), after = parentLinkSnapshot(afterParents);
  for (const [childRef, previous] of before) {
    const current = after.get(childRef);
    if (!current) appendParentLinkAudit('unlinked', previous, previous, ctx);
    else if (current.studentId !== previous.studentId || current.schoolYearId !== previous.schoolYearId) appendParentLinkAudit('changed', current, previous, ctx);
  }
  for (const [childRef, current] of after) if (!before.has(childRef)) appendParentLinkAudit('linked', current, null, ctx);
}

/* Identifiant d'expéditeur : accepte 12 ou "teacher:12" / "supervisor:1". */
const idIs = (v, role, ref) => String(v) === String(ref) || String(v) === role + ':' + ref;

/* Pièce jointe : on ne garde que le nom, le type et l'identifiant du fichier stocké par ce même compte (jamais d'identifiant d'un autre). */
function cleanAttach(att, acc) {
  if (!isObj(att)) return null;
  const out = { name: String(att.name || 'fichier').slice(0, 120), size: att.size, type: String(att.type || '').slice(0, 80) };
  if (att.fileId) {
    const f = db.files[att.fileId];
    if (f && f.kind === 'attach' && (f.owner === acc.id || acc.role === 'admin')) { out.fileId = att.fileId; return out; }
    return null;
  }
  if (typeof att.data === 'string' && att.data.length <= 300000) { out.data = att.data; return out; }
  return null;
}

function announcementClassExists(target) {
  const wanted = norm(target);
  if (!wanted || wanted === 'tous') return true;
  const classes = Array.isArray(db.state.classes) ? db.state.classes : [];
  return classes.some(item => {
    const name = typeof item === 'string' ? item : item && (item.name || item.className || item.classe || item.label || item.code);
    return !!name && norm(name) === wanted;
  });
}
function cleanAnnouncement(raw, old, ctx) {
  const title = String(raw.title == null ? (old && old.title) || '' : raw.title).trim();
  const body = String(raw.body == null ? (old && old.body) || '' : raw.body).trim();
  const target = String(raw.target == null ? (old && old.target) || 'Tous' : raw.target).trim();
  if (!title || title.length > 120 || !body || body.length > 5000 || target.length > 100 || !announcementClassExists(target)) return null;
  const out = old ? Object.assign({}, old) : Object.assign({}, raw);
  out.title = title;
  out.body = body;
  out.target = target || 'Tous';
  out.pinned = raw.pinned === undefined ? !!(old && old.pinned) : raw.pinned === true;
  out.urgent = raw.urgent === undefined ? !!(old && old.urgent) : raw.urgent === true;
  out.by = old ? old.by : ctx.label;
  out.byAcc = old ? old.byAcc : ctx.acc.id;
  if (!old) out.createdAt = raw.createdAt || new Date().toISOString();
  return out;
}

/* Renvoie l'enregistrement fusionné, ou null si l'écriture n'est pas autorisée. */
function authorize(key, old, raw, ctx) {
  const role = ctx.role, ref = ctx.ref;
  if (role === 'admin') {
    if (key === 'messages' && old) return mergeRecord(key, old, pick(raw, MUT_MSG));
    return mergeRecord(key, old, raw);
  }
  switch (key) {
    case 'messages': {
      if (old) { if (!visibleMsg(old, ctx)) return null; return mergeRecord(key, old, pick(raw, MUT_MSG)); }
      if (role === 'parent') {
        if (!ctx.me || raw.senderRole !== 'parent' || !idIs(raw.senderId, 'parent', ref) ||
            String(raw.parentId) !== String(ref) || raw.from !== ctx.me.name ||
            raw.to !== 'Administration' || raw.recipientRole !== 'admin' || raw.recipientId != null ||
            raw.group || raw.groupId || typeof raw.body !== 'string' ||
            !raw.body.trim() || raw.body.length > 5000 ||
            typeof raw.subject !== 'string' || !raw.subject.trim() || raw.subject.length > 120) return null;
        raw = Object.assign({}, raw, {
          from: ctx.me.name, to: 'Administration', parentId: ref,
          senderRole: 'parent', senderId: 'parent:' + ref,
          recipientRole: 'admin', recipientId: null, group: null, groupId: null
        });
      }
      if (role === 'supervisor') raw = Object.assign({}, raw, { senderRole: 'supervisor', senderId: 'supervisor:' + ref, from: ctx.label });     // identité imposée par le serveur
      if (raw.senderRole && (raw.senderRole !== role || !idIs(raw.senderId, role, ref))) return null;
      if (role === 'parent' && (raw.group || raw.groupId)) return null;
      if (role === 'teacher' && raw.group && (raw.group === 'ALL' || !inClasses(ctx, raw.group))) return null;
      if (role === 'teacher' && raw.parentId != null && !(db.state.parents || []).some(p => String(p.id) === String(raw.parentId))) return null;
      if (!visibleMsg(raw, ctx)) return null;
      const rec = Object.assign({}, raw);
      if (rec.attach) { const safeAttach = cleanAttach(rec.attach, ctx.acc); if (!safeAttach) return null; rec.attach = safeAttach; }
      if (rec.voice && JSON.stringify(rec.voice).length > 400000) rec.voice = null;
      return rec;
    }
    case 'annonces': {
      if (role !== 'supervisor' || !ctx.caps.annonces || JSON.stringify(raw).length > 20000) return null;
      if (old && String(old.byAcc) !== String(ctx.acc.id)) return null;
      return cleanAnnouncement(raw, old, ctx);
    }
    case 'profileRequests': {
      if (role !== 'parent' || old) return null;
      const ch = isObj(raw.changes) ? raw.changes : {}, nm = String(ch.name || '').trim().slice(0, 80), ph = String(ch.phone || '').trim().slice(0, 30);
      if ((!nm && !ph) || String(raw.parentId) !== String(ref)) return null;
      if ((db.state.profileRequests || []).some(r => String(r.parentId) === String(ref) && r.status === 'pending')) return null;
      return { id: raw.id, parentId: ref, parentName: ctx.me ? ctx.me.name : '', changes: Object.assign({}, nm ? { name: nm } : {}, ph ? { phone: ph } : {}), reason: String(raw.reason || '').slice(0, 300), status: 'pending', createdAt: raw.createdAt || new Date().toISOString() };
    }
    case 'bulletinRequests': {
      if (role === 'parent') {
        if (old) return null;
        if (String(raw.parentId) !== String(ref) || !parentEligibleClasses(ctx.me).has(norm(raw.className))) return null;
        return Object.assign({}, raw, { status: 'requested' });
      }
      if (role === 'teacher' && old && inClasses(ctx, old.className)) return mergeRecord(key, old, pick(raw, ['status', 'deliveredAt']));
      return null;
    }
    case 'bulletins': {
      if (role === 'supervisor' && ctx.caps.bulletins) {
        if (!old) {
          if (raw.kind !== 'class' || !raw.fileId || !db.files[raw.fileId] || !(db.state.teachers || []).some(t => String(t.id) === String(raw.principalTeacherId))) return null;
          const rep = (db.state.bulletins || []).filter(b => b.kind === 'class' && norm(b.className) === norm(raw.className) && b.sequence === raw.sequence).map(b => b.id);
          return Object.assign({ _replaces: rep }, pick(raw, ['id', 'className', 'sequence', 'name', 'fileId', 'size', 'date', 'type', 'available', 'principalTeacherId']), { kind: 'class', stage: 'toPrincipal', importedBy: ctx.label });
        }
        return old.kind === 'class' ? mergeRecord(key, old, pick(raw, ['available'])) : null;
      }
      if (role === 'teacher' && old && old.requestId != null && String(old.principalTeacherId) === String(ref)) return mergeRecord(key, old, pick(raw, ['stage', 'forwardedAt', 'forwardedBy']));
      return null;
    }
    case 'bulletinHistory': {
      if (old) return null;
      if (role === 'parent') {
        if (String(raw.parentId) !== String(ref)) return null;
      } else if (role === 'teacher') {
        if (String(raw.teacherId) !== String(ref) && String(raw.forwardedBy) !== String(ref)) return null;
      } else return null;
      if (JSON.stringify(raw).length > 5000) return null;
      return Object.assign({}, raw);
    }
    case 'grades': {
      if (role === 'teacher' && inClasses(ctx, raw.className) && (!old || inClasses(ctx, old.className))) return mergeRecord(key, old, raw);
      return null;
    }
    case 'absences': {
      if (role === 'parent') {
        if (!(old && absenceFor(ctx.acc, old))) return null;
        const upd = pick(raw, ['justification', 'status']);
        if (isObj(upd.justification)) { upd.justification = Object.assign({}, upd.justification); if (upd.justification.attach) { const ca = cleanAttach(upd.justification.attach, ctx.acc); if (ca) upd.justification.attach = ca; else delete upd.justification.attach; } }
        return mergeRecord(key, old, upd);
      }
      if (role === 'supervisor') return ctx.caps.vie === 'write' ? mergeRecord(key, old, raw) : null;
      if (role === 'teacher' && inClasses(ctx, raw.className) && (!old || inClasses(ctx, old.className))) return mergeRecord(key, old, raw);
      return null;
    }
  }
  return null;
}

async function mergeShared(key, postedArr, ctx, base, allowDelete, rev) {
  const cur = db.state[key] || (db.state[key] = []);
  const map = new Map(cur.map(r => [String(r.id), r]));
  let changed = false;
  const postedIds = new Set();
  for (const raw of postedArr) {
    if (!isObj(raw) || raw.id == null) continue;
    const id = String(raw.id); postedIds.add(id);
    const old = map.get(id);
    const res = authorize(key, old, raw, ctx);
    if (!res) continue;
    if (key === 'messages' && !old && ctx.role === 'parent') need(await allowParentMessage(ctx.acc), 429, 'Vous avez atteint la limite de 5 messages en 10 minutes. Réessayez plus tard.');
    if (res._replaces) { res._replaces.forEach(x => map.delete(String(x))); delete res._replaces; }
    if (!old || !same(old, res)) {
      res._rev = rev; map.set(id, res); changed = true;
      if (key === 'messages') {
        if (!old) appendMessageAudit('message_created', { messageId: id, conversationKey: res.threadId || res.conversationId || res.parentId || res.groupId || null }, ctx, { senderRole: res.senderRole || ctx.role });
        else if (!!old.read !== !!res.read || JSON.stringify(old.readBy || {}) !== JSON.stringify(res.readBy || {}) || old.deliveryStatus !== res.deliveryStatus) {
          const event = !!res.read && !old.read ? 'message_read' : 'message_receipt_updated';
          appendMessageAudit(event, { messageId: id, conversationKey: res.threadId || res.conversationId || res.parentId || res.groupId || null }, ctx, { read: !!res.read, deliveryStatus: res.deliveryStatus || null });
        }
      }
    }
  }
  /* Les messages sont des pièces de correspondance : leur absence d'une synchronisation
     * (suppression locale, appareil ancien ou conflit de révision) ne vaut jamais suppression serveur. */
  if (allowDelete && key !== 'messages') for (const [id, r] of map) if (!postedIds.has(id) && (r._rev || 0) <= base) { map.delete(id); changed = true; }
  if (map.size > MAX_RECORDS) return false;
  db.state[key] = [...map.values()];
  return changed;
}

function visibleAnnouncementFor(ctx, announcement) {
  if (ctx.role !== 'parent') return true;
  const target = String(announcement && announcement.target || '').trim();
  if (!target || norm(target) === 'tous') return true;
  const p = ctx.me;
  if (!p) return false;
  const classes = (p.children || []).map(c => c && typeof c === 'object' ? (c.className || c.classe || c.class || '') : '')
    .concat(p.className || []);
  return classes.some(c => c && norm(c) === norm(target));
}
function announcementVisibleToAccount(acc, announcement) {
  return acc.role !== 'parent' || visibleAnnouncementFor(ctxFor(acc), announcement);
}

/* ---------- vue filtrée d'un état pour chaque rôle ---------- */
const noPw = o => { const c = Object.assign({}, o); delete c.password; return c; };
const teacherPub = t => ({ id: t.id, name: t.name, subjects: t.subjects || [], classes: t.classes || [], active: t.active !== false, isPrincipal: t.isPrincipal, principalClass: t.principalClass });
function viewFor(ctx) {
  const st = db.state, role = ctx.role, out = {};
  const A = k => Array.isArray(st[k]) ? st[k] : [];
  if (role === 'admin') {
    ARRAY_ADMIN.forEach(k => { out[k] = A(k); });
    OBJECT_ADMIN.forEach(k => { if (isObj(st[k])) out[k] = st[k]; });
    out.messageAudit = Array.isArray(st.messageAudit) ? st.messageAudit : [];
    out.parentLinkAudit = Array.isArray(st.parentLinkAudit) ? st.parentLinkAudit : [];
    out.gescoLinkSummary = buildGescoLinkSummary(A('parents'), out.parentLinkAudit);
    out.gescoLinkDetails = buildGescoLinkDetails(A('parents'), out.parentLinkAudit);
    SHARED.forEach(k => { out[k] = A(k); });
    return out;
  }
  ['classes', 'subjects', 'sequences', 'events'].forEach(k => { out[k] = A(k); });
  out.annonces = A('annonces').filter(a => visibleAnnouncementFor(ctx, a));
  out.classPrincipals = isObj(st.classPrincipals) ? st.classPrincipals : {};
  if (isObj(st.school) && Object.keys(st.school).length) out.school = st.school;   // nom, année et téléphone de l'établissement (public)
  const msgs = A('messages').filter(m => visibleMsg(m, ctx));
  out.messages = msgs;
  if (role === 'parent') {
    const p = ctx.me;
    out.parents = p ? [noPw(p)] : [];
    const children = p && Array.isArray(p.children) ? p.children : [];
    // Un enfant lié à GESCO n'ouvre les données scolaires locales qu'après une
    // vérification administrative positive correspondant exactement au lien courant.
    const latestLinkEvents = new Map();
    // Le dernier événement, quelle que soit son action, fait foi : un ancien
    // contrôle positif ne doit pas redevenir valable après un changement,
    // retrait ou remplacement administratif du rattachement.
    for (const event of A('parentLinkAudit')) {
      if (!event || !event.childRef) continue;
      latestLinkEvents.set(event.childRef, event);
    }
    const eligibleChildren = children.filter((child, index) => {
      if (!isObj(child)) return true; // compatibilité des anciennes fiches non structurées
      const linked = child.gescoStudentId != null || child.gescoSchoolYearId != null;
      if (!linked) return true; // anciens dossiers locaux non encore rattachés à GESCO
      if (!Number.isSafeInteger(child.gescoStudentId) || child.gescoStudentId <= 0 ||
          !Number.isSafeInteger(child.gescoSchoolYearId) || child.gescoSchoolYearId <= 0) return false;
      const childRef = parentLinkChildRef(p, index);
      const check = childRef && latestLinkEvents.get(childRef);
      return !!check && check.action === 'checked' && check.reconciliationStatus === 'verified' &&
        String(check.studentId) === String(child.gescoStudentId) &&
        Number(check.schoolYearId) === child.gescoSchoolYearId;
    });
    const myKids = eligibleChildren.map(c => norm(typeof c === 'object' ? c.name : c)).concat(norm(p && p.student)).filter(Boolean);
    const eligibleClasses = new Set(eligibleChildren.map(c => norm(typeof c === 'object' ? (c.className || c.classe || c.class) : '')).filter(Boolean));
    if (!children.length && p && p.className) eligibleClasses.add(norm(p.className));
    out.teachers = A('teachers').filter(t => (t.classes || []).some(c => eligibleClasses.has(norm(c))) || (t.principalClass && eligibleClasses.has(norm(t.principalClass)))).map(teacherPub);
    out.students = A('students').filter(s => myKids.includes(norm(s.name)));
    out.bulletinRequests = A('bulletinRequests').filter(r => String(r.parentId) === String(ctx.ref) && eligibleClasses.has(norm(r.className)));
    const reqIds = new Set(out.bulletinRequests.map(r => String(r.id)));
    out.bulletins = A('bulletins').filter(b => b.stage === 'sentToParents' && eligibleClasses.has(norm(b.className)) && b.requestId != null && reqIds.has(String(b.requestId)));
    out.bulletinHistory = A('bulletinHistory').filter(h => String(h.parentId) === String(ctx.ref) &&
      (h.className ? eligibleClasses.has(norm(h.className)) : h.childName ? myKids.includes(norm(h.childName)) : false));
    out.profileRequests = A('profileRequests').filter(r => String(r.parentId) === String(ctx.ref));
    out.grades = A('grades').filter(g => eligibleClasses.has(norm(g.className)) && myKids.includes(norm(g.student)));
    out.absences = A('absences').filter(a => eligibleClasses.has(norm(a.className)) && myKids.includes(norm(a.student)));
  } else if (role === 'teacher') {
    out.teachers = A('teachers').map(t => String(t.id) === String(ctx.ref) ? noPw(t) : teacherPub(t));
    const myParents = A('parents').filter(p => (p.children || []).some(c => c && typeof c === 'object' && inClasses(ctx, c.className || c.classe || c.class)) || (p.className && inClasses(ctx, p.className)));
    out.parents = myParents.map(p => { const c = noPw(p); delete c.password; return c; });
    out.students = A('students').filter(s => inClasses(ctx, s.className));
    out.bulletinRequests = A('bulletinRequests').filter(r => inClasses(ctx, r.className));
    out.bulletins = A('bulletins').filter(b => String(b.principalTeacherId) === String(ctx.ref));
    out.bulletinHistory = A('bulletinHistory').filter(h => String(h.teacherId) === String(ctx.ref) || String(h.forwardedBy) === String(ctx.ref));
    out.grades = A('grades').filter(g => inClasses(ctx, g.className));
    out.absences = A('absences').filter(a => inClasses(ctx, a.className));
  } else if (role === 'supervisor') {
    const caps = ctx.caps || STAFF_ROLES.surveillant;
    out.supervisor = ctx.me ? Object.assign(noPw(ctx.me), { staffRole: ctx.acc.staffRole, label: ctx.label }) : {};
    // Le comptable ne reçoit aucune donnée nominative de la vie scolaire.
    out.teachers = caps.vie ? A('teachers').map(teacherPub) : [];
    out.parents = caps.vie ? A('parents').map(noPw) : [];
    out.students = caps.vie ? A('students') : [];
    out.absences = caps.vie ? A('absences') : [];
    out.grades = caps.notes ? A('grades') : [];
    out.bulletins = caps.bulletins ? A('bulletins').filter(b => b.kind === 'class') : [];
    out.bulletinRequests = []; out.bulletinHistory = [];
  }
  return out;
}

/* ---------- gestion des routes ---------- */
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const need = (c, status, msg) => { if (!c) throw new HttpError(status, msg); };

function login(body, ip) {
  need(isObj(body), 400, 'Requête invalide');
  const u = String(body.username || '').trim(), pw = String(body.password || '');
  need(u && pw, 400, 'Nom et code requis');
  const k1 = ip + '|' + norm(u), k2 = 'nom|' + norm(u);
  need(!tooMany(k1) && !tooMany(k2, 15, 15 * 60 * 1000), 429, 'Trop de tentatives. Réessayez dans quelques minutes.');
  const cands = findAccounts(u, body.phone).filter(a => a.cred);
  const ok = [];
  let disabled = false;
  for (const a of cands) if (verifyCred(a.cred, pw)) { if (a.active) ok.push(a); else disabled = true; }
  if (ok.length > 1) throw new HttpError(409, 'Plusieurs comptes portent ce nom : ajoutez votre numéro de téléphone');
  if (!ok.length) {
    if (disabled) throw new HttpError(403, 'Compte désactivé');
    noteFail(k1); noteFail(k2, 15 * 60 * 1000); throw new HttpError(401, 'Identifiants incorrects');
  }
  const matched = ok[0];
  attempts.clear(k1);
  attempts.clear(k2);
  if (matched.cred.scheme !== 'scrypt') matched.cred = hashPw(pw);   // montée en gamme du hachage
  const token = newSession(matched);
  persist();
  maybeBackup();
  return { token, expiresIn: SESSION_TTL, user: publicUser(matched) };
}

/* État d'un compte avant connexion : « pending » = première connexion (aucun code choisi). Ne révèle rien sur un nom inconnu. */
function authStatus(body) {
  need(isObj(body), 400, 'Requête invalide');
  const c = findAccounts(body.username, body.phone).filter(a => a.active);
  if (!c.length && FIRST_LOGIN_PHONE && !phoneKey(body.phone)) {
    const nophone = findAccounts(body.username, '').filter(a => a.active && !a.cred && !a.phoneKey);
    if (nophone.length === 1) return { status: 'pending', displayName: nophone[0].name, requiresPhone: true, noPhoneOnRecord: true };
  }
  if (!c.length) return { status: 'active' };
  if (c.length > 1) return { status: 'ambiguous' };
  const a = c[0];
  if (a.role === 'admin' || a.cred) return { status: 'active' };
  return { status: 'pending', displayName: a.name, requiresPhone: FIRST_LOGIN_PHONE };
}

function setupPin(body, ip) {
  need(isObj(body), 400, 'Requête invalide');
  const u = String(body.username || '').trim(), pin = String(body.pin || ''), phone = String(body.phone || '');
  need(u, 400, 'Nom requis');
  need(/^\d{4}$/.test(pin), 400, 'Le code doit comporter exactement 4 chiffres');
  need(!weakPin(pin), 400, 'Code trop simple : évitez 1234, 0000, 1111…');
  if (FIRST_LOGIN_PHONE) need(phoneKey(phone), 400, 'Numéro de téléphone requis pour la première connexion');
  const lk = ip + '|setup|' + norm(u);
  need(!tooMany(lk), 429, 'Trop de tentatives. Réessayez dans quelques minutes.');
  const c = findAccounts(u, FIRST_LOGIN_PHONE ? phone : '').filter(a => a.active && !a.cred);
  if (!c.length) { noteFail(lk); throw new HttpError(404, 'Aucun compte à activer pour ces informations. Vérifiez votre nom et votre numéro, ou contactez l’administration.'); }
  if (c.length > 1) throw new HttpError(409, 'Plusieurs comptes portent ce nom : contactez l’administration');
  const a = c[0];
  a.cred = hashPw(pin); a.pending = false;
  attempts.clear(lk);
  const token = newSession(a);
  persist();
  return { token, expiresIn: SESSION_TTL, user: publicUser(a) };
}

async function sync(acc, body) {
  need(isObj(body) && isObj(body.state), 400, 'État manquant');
  const ctx = ctxFor(acc), posted = body.state, base = Number(body.baseRevision || 0);
  const rev = db.revision + 1;
  const prev = { messages: new Set((db.state.messages || []).map(m => String(m.id))), annonces: new Set((db.state.annonces || []).map(m => String(m.id))), absences: new Set((db.state.absences || []).map(m => String(m.id))), profile: new Map((db.state.profileRequests || []).map(r => [String(r.id), r.status])) };
  let changed = false, serverWins = false;
  if (acc.role === 'admin') {
    const seed = db.revision === 0;
    const pull = !seed && (base === 0 || base < db.adminRevision);
    if (pull) serverWins = true;
    else {
      let adminChanged = false;
      ARRAY_ADMIN.forEach(k => {
        if (Array.isArray(posted[k]) && posted[k].length <= MAX_RECORDS && JSON.stringify(posted[k]) !== JSON.stringify(db.state[k] || [])) {
          if (k === 'parents') auditParentLinkChanges(db.state.parents || [], posted.parents, ctx);
          db.state[k] = posted[k]; adminChanged = true;
        }
      });
      OBJECT_ADMIN.forEach(k => { if (isObj(posted[k]) && JSON.stringify(posted[k]) !== JSON.stringify(db.state[k] || {})) {
        if (k === 'messageCases') {
          const before = db.state.messageCases || {};
          for (const key of new Set([...Object.keys(before), ...Object.keys(posted[k])])) {
            const a = before[key] || {}, b = posted[k][key] || {};
            if (a.status !== b.status || a.priority !== b.priority) appendMessageAudit('case_updated', { conversationKey: key }, ctx, { status: b.status || 'open', priority: b.priority || 'normal' });
          }
        }
        db.state[k] = posted[k]; adminChanged = true;
      } });
      if (adminChanged) { db.adminRevision = rev; changed = true; autoProvision(); }
      else if (seed) autoProvision();
    }
  }
  const allowDelete = acc.role === 'admin' && !serverWins;
  for (const k of SHARED) if (Array.isArray(posted[k]) && await mergeShared(k, posted[k], ctx, base, allowDelete, rev)) changed = true;
  if (changed) {
    db.revision = rev;
    schedulePush({ messages: (db.state.messages || []).filter(m => !prev.messages.has(String(m.id))), annonces: (db.state.annonces || []).filter(m => !prev.annonces.has(String(m.id))), absences: (db.state.absences || []).filter(m => !prev.absences.has(String(m.id))),
      profileNew: (db.state.profileRequests || []).filter(r => !prev.profile.has(String(r.id))),
      profileDecided: (db.state.profileRequests || []).filter(r => prev.profile.has(String(r.id)) && prev.profile.get(String(r.id)) === 'pending' && r.status !== 'pending') });
  }
  persist();
  maybeBackup();
  const res = { revision: db.revision, serverTime: new Date().toISOString(), state: viewFor(ctxFor(acc)) };
  if (serverWins) { res.serverWins = true; res.notice = "Un autre appareil administrateur avait modifié les données : la version du serveur a été récupérée."; }
  return res;
}

async function publishMessage(acc, body) {
  need(isObj(body) && isObj(body.message) && body.message.id != null, 400, 'Message invalide');
  const ctx = ctxFor(acc), rev = db.revision + 1;
  const arr = db.state.messages || (db.state.messages = []);
  const old = arr.find(m => String(m.id) === String(body.message.id));
  const raw = Object.assign({}, body.message); delete raw._rev;
  const res = authorize('messages', old, raw, ctx);
  need(res, 403, 'Envoi non autorisé');
  if (!old && acc.role === 'parent') need(await allowParentMessage(acc), 429, 'Vous avez atteint la limite de 5 messages en 10 minutes. Réessayez plus tard.');
  if (!old) { res.sentAt = res.sentAt || new Date().toISOString(); res.deliveryStatus = 'sent'; res._rev = rev; arr.push(res); db.revision = rev; appendMessageAudit('message_created', { messageId: res.id, conversationKey: res.threadId || res.conversationId || res.parentId || res.groupId || null }, ctx, { senderRole: res.senderRole || ctx.role }); schedulePush({ messages: [res] }); }
  else if (!same(old, res)) { Object.assign(old, res, { _rev: rev }); db.revision = rev; }
  persist();
  const stored = old || res;
  return { status: stored.deliveryStatus || 'sent', message: stored };
}

function markRead(acc, id, body) {
  const ctx = ctxFor(acc), m = (db.state.messages || []).find(x => String(x.id) === String(id));
  need(m && visibleMsg(m, ctx), 404, 'Message introuvable');
  const when = (isObj(body) && body.readAt) || new Date().toISOString();
  const wasRead = !!m.read, previousReadBy = JSON.stringify(m.readBy || {});
  const key = acc.role === 'admin' ? 'admin' : acc.role + ':' + acc.refId;
  m.readBy = Object.assign({}, m.readBy || {}, { [key]: when });
  const direct = !m.group && !m.groupId;
  let toMe;
  if (acc.role === 'admin') toMe = m.to === 'Administration' || m.recipientRole === 'admin';
  else if (acc.role === 'parent') toMe = m.senderRole !== 'parent' && !(ctx.me && m.from === ctx.me.name);
  else toMe = !!(ctx.me && (m.to === ctx.me.name || (m.recipientRole === acc.role && String(m.recipientId) === String(ctx.ref))));
  if (direct && toMe) { m.read = true; m.readAt = m.readAt || when; m.deliveryStatus = 'read'; }
  m._rev = db.revision = db.revision + 1;
  if (!wasRead && m.read || previousReadBy !== JSON.stringify(m.readBy || {})) appendMessageAudit('message_read', { messageId: m.id, conversationKey: m.threadId || m.conversationId || m.parentId || m.groupId || null }, ctx, { read: !!m.read });
  persist();
  return { status: m.read ? 'read' : 'delivered', message: m };
}

function syncNotifications(acc, body) {
  need(isObj(body) && Array.isArray(body.notifications), 400, 'Notifications invalides');
  const list = db.notifs[acc.id] || (db.notifs[acc.id] = []);
  const map = new Map(list.map(n => [String(n.id), n]));
  for (const n of body.notifications.slice(-300)) {
    if (!isObj(n) || n.id == null) continue;
    const k = String(n.id), o = map.get(k);
    if (!o) map.set(k, n);
    else map.set(k, Object.assign({}, o, n, { read: !!(o.read || n.read), readAt: o.readAt || n.readAt || null }));
  }
  db.notifs[acc.id] = [...map.values()].sort((a, b) => (a.id || 0) - (b.id || 0)).slice(-150);
  persist();
  return { notifications: db.notifs[acc.id], serverTime: new Date().toISOString() };
}

function changePassword(acc, body, currentSessionHash) {
  need(isObj(body), 400, 'Requête invalide');
  const cur = String(body.currentPassword || ''), next = String(body.newPassword || '');
  if (acc.role === 'admin') need(next.length >= 6 && next !== '1234', 400, 'Nouveau mot de passe trop faible (6 caractères minimum)');
  else need(/^\d{4}$/.test(next) && !weakPin(next), 400, 'Le code doit comporter 4 chiffres (évitez 1234, 0000, 1111…)');
  need(verifyCred(acc.cred, cur), 403, 'Mot de passe actuel incorrect');
  acc.cred = hashPw(next);
  for (const [hash, session] of Object.entries(db.sessions)) {
    if (session.acc === acc.id && hash !== currentSessionHash) delete db.sessions[hash];
  }
  persist();
  return { ok: true };
}

function resetAccess(acc, body) {
  need(acc.role === 'admin', 403, 'Accès administrateur requis');
  need(isObj(body) && ['teacher', 'parent', 'supervisor', 'staff'].includes(body.kind), 400, 'Type de compte invalide');
  const a = db.accounts[body.kind + ':' + body.id];
  need(a, 404, 'Compte introuvable : synchronisez d’abord');
  a.cred = null; a.pending = true;
  for (const [h, s] of Object.entries(db.sessions)) if (s.acc === a.id) delete db.sessions[h];
  persist();
  return { ok: true };
}

/* ---------- notifications push ---------- */
const subsOf = id => (db.push && db.push[id]) || [];
function addressed(a, m) {
  if (m.senderRole === a.role && idIs(m.senderId, a.role, a.refId)) return false;
  if (a.role === 'admin') return m.senderRole !== 'admin' && (m.recipientRole === 'admin' || m.to === 'Administration');
  if ((a.names || []).some(n => n && n === m.from)) return false;
  return visibleMsg(m, ctxFor(a));
}
function absenceFor(a, x) {
  const ctx = ctxFor(a), p = ctx.me;
  if (!p || !inClasses(ctx, x.className)) return false;
  const children = Array.isArray(p.children) ? p.children : [];
  const childMatch = children.some((child, index) => {
    const name = isObj(child) ? child.name : child;
    const cls = isObj(child) ? (child.className || child.classe || child.class) : null;
    return norm(name) === norm(x.student) && (!cls || norm(cls) === norm(x.className)) &&
      parentChildEligible(p, child, index);
  });
  if (childMatch) return true;
  return !children.length && norm(p.student) === norm(x.student);
}
async function pushToAccount(a, payload) {
  let sent = 0, failed = 0;
  for (const sub of subsOf(a.id).slice()) {
    try {
      const r = await push.send(sub, payload, db.vapid, { subject: VAPID_SUBJECT });
      if (r.status >= 200 && r.status < 300) sent++;
      else { failed++; if (r.status === 404 || r.status === 410) db.push[a.id] = subsOf(a.id).filter(x => x.endpoint !== sub.endpoint); }
    } catch (e) { failed++; }
  }
  if (failed) persist();
  return { sent, failed };
}
async function notifyFresh(fresh) {
  if (!PUSH_ON || !db.vapid) return;
  const accs = Object.values(db.accounts).filter(a => a.active && subsOf(a.id).length);
  for (const a of accs) {
    const msgs = (fresh.messages || []).filter(m => addressed(a, m));
    if (msgs.length) await pushToAccount(a, { title: 'Nouveau message', body: msgs.length === 1 ? 'De ' + (msgs[0].from || 'l’établissement') : msgs.length + ' nouveaux messages', tag: 'pp-msg', page: 'messages' });
    const anAll = (fresh.annonces || []).filter(x => !(x.byAcc && String(x.byAcc) === String(a.id)) && announcementVisibleToAccount(a, x));
    if (a.role !== 'admin' && anAll.length) { const an = anAll; await pushToAccount(a, { title: 'Nouvelle annonce', body: an.length === 1 ? String(an[0].title || 'Annonce de l’établissement').slice(0, 90) : an.length + ' nouvelles annonces', tag: 'pp-annonce', page: 'annonces' }); }
    if (a.role === 'admin' && (fresh.profileNew || []).length) await pushToAccount(a, { title: 'Demande de profil', body: (fresh.profileNew[0].parentName || 'Un parent') + ' demande une modification', tag: 'pp-profil', page: 'parents' });
    if (a.role === 'parent') for (const r of (fresh.profileDecided || [])) if (String(r.parentId) === String(a.refId)) await pushToAccount(a, { title: 'Demande de profil', body: r.status === 'approved' ? 'Votre demande a été acceptée.' : 'Votre demande a été refusée.', tag: 'pp-profil', page: 'profil' });
    if (a.role === 'parent' && (fresh.absences || []).some(x => absenceFor(a, x))) await pushToAccount(a, { title: 'Absence signalée', body: 'Une absence a été enregistrée pour votre enfant.', tag: 'pp-absence', page: 'suivi' });
  }
}
function schedulePush(fresh) {
  if (!PUSH_ON || !((fresh.messages || []).length || (fresh.annonces || []).length || (fresh.absences || []).length || (fresh.profileNew || []).length || (fresh.profileDecided || []).length)) return;
  setImmediate(() => notifyFresh(fresh).catch(e => console.error('[push]', e.message)));
}
function subscribePush(acc, body) {
  need(isObj(body) && isObj(body.subscription), 400, 'Abonnement manquant');
  const sub = body.subscription, ep = String(sub.endpoint || ''), keys = isObj(sub.keys) ? sub.keys : {};
  need(push.endpointAllowed(ep, PUSH_ALLOW_ANY), 400, 'Service de notification non pris en charge');
  const k = push.unb64u(keys.p256dh || ''), au = push.unb64u(keys.auth || '');
  need(k.length === 65 && k[0] === 4 && au.length === 16, 400, 'Clés de notification invalides');
  for (const id of Object.keys(db.push)) db.push[id] = db.push[id].filter(x => x.endpoint !== ep);
  const list = db.push[acc.id] || (db.push[acc.id] = []);
  list.push({ endpoint: ep, keys: { p256dh: keys.p256dh, auth: keys.auth }, createdAt: Date.now(), ua: String(body.ua || '').slice(0, 80) });
  while (list.length > 5) list.shift();
  persist();
  return { ok: true, devices: list.length, enabled: PUSH_ON };
}
function unsubscribePush(acc, body) {
  const ep = isObj(body) ? String(body.endpoint || '') : '';
  db.push[acc.id] = subsOf(acc.id).filter(x => x.endpoint !== ep);
  persist();
  return { ok: true };
}

/* ---------- sauvegardes automatiques ---------- */
let backupBusy = false;
async function createBackup(kind) {
  const snap = { app: SERVICE, version: VERSION, createdAt: new Date().toISOString(), revision: db.revision, state: db.state };
  const buf = zlib.gzipSync(Buffer.from(JSON.stringify(snap)));
  const meta = {
    id: snap.createdAt.replace(/\D/g, '').slice(0, 14) + '-' + crypto.randomBytes(2).toString('hex'), kind, createdAt: snap.createdAt, size: buf.length, revision: db.revision,
    counts: { parents: (db.state.parents || []).length, teachers: (db.state.teachers || []).length, messages: (db.state.messages || []).length, bulletins: (db.state.bulletins || []).length }
  };
  await store.putBackup(meta, buf);
  await store.pruneBackups(BACKUP_KEEP);
  db.lastBackupAt = Date.now();
  persist();
  return meta;
}
async function maybeBackup() {
  if (backupBusy || !db || db.revision === 0 || Date.now() - (db.lastBackupAt || 0) < BACKUP_EVERY) return;
  backupBusy = true;
  try { await createBackup('automatique'); } catch (e) { console.error('[sauvegarde]', e.message); } finally { backupBusy = false; }
}
async function restoreBackup(id) {
  const buf = await store.getBackup(id);
  need(buf, 404, 'Sauvegarde introuvable');
  let snap;
  try { snap = JSON.parse(zlib.gunzipSync(buf).toString('utf8')); } catch (e) { throw new HttpError(400, 'Sauvegarde illisible'); }
  need(isObj(snap) && isObj(snap.state), 400, 'Sauvegarde invalide');
  await createBackup('avant-restauration');
  db.state = snap.state;
  autoProvision();
  const rev = db.revision + 1;
  db.revision = rev; db.adminRevision = rev;
  persist();
  return { ok: true, revision: rev };
}

/* ---------- fichiers (bulletins PDF) ---------- */
function canReadFile(acc, id) {
  const b = (db.state.bulletins || []).find(x => x.fileId === id);
  if (!b) return false;
  if (acc.role === 'admin') return true;
  if (acc.role === 'teacher') return String(b.principalTeacherId) === String(acc.refId);
  if (acc.role === 'supervisor') return capsOf(acc).bulletins && b.kind === 'class';
  if (acc.role === 'parent') {
    return b.stage === 'sentToParents' && b.requestId != null &&
      (db.state.bulletinRequests || []).some(r => String(r.id) === String(b.requestId) &&
        String(r.parentId) === String(acc.refId) && parentEligibleClasses((db.state.parents || []).find(p => String(p.id) === String(acc.refId))).has(norm(r.className)));
  }
  return false;
}
async function uploadFile(acc, body) {
  need(acc.role === 'admin' || (acc.role === 'supervisor' && capsOf(acc).bulletins), 403, 'Accès non autorisé');
  need(isObj(body) && typeof body.data === 'string' && body.data.length > 0, 400, 'Fichier manquant');
  const b64 = body.data.replace(/^data:[^,]*,/, '');
  const buf = Buffer.from(b64, 'base64');
  need(buf.length > 0 && buf.length <= MAX_FILE, 413, 'Fichier trop volumineux (maximum ' + Math.round(MAX_FILE / 1048576) + ' Mo)');
  need(buf.slice(0, 5).toString('latin1') === '%PDF-', 400, 'Le fichier doit être un PDF');
  const id = crypto.randomBytes(12).toString('hex');
  await store.putFile(id, buf);
  db.files[id] = { name: String(body.name || 'bulletin.pdf').slice(0, 120), size: buf.length, createdAt: Date.now(), kind: 'bulletin', owner: acc.id };
  persist();
  return { id, size: buf.length, name: db.files[id].name };
}
function sniffType(buf, name) {
  if (buf.slice(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return 'image/png';
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (buf[0] === 0x50 && buf[1] === 0x4B && buf[2] === 3 && buf[3] === 4 && /\.docx$/i.test(String(name || ''))) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  return null;
}
async function uploadAttachment(acc, body) {
  need(isObj(body) && typeof body.data === 'string' && body.data.length > 0, 400, 'Fichier manquant');
  const buf = Buffer.from(body.data.replace(/^data:[^,]*,/, ''), 'base64');
  need(buf.length > 0 && buf.length <= MAX_ATTACH, 413, 'Fichier trop volumineux (maximum ' + Math.round(MAX_ATTACH / 1048576) + ' Mo)');
  const mime = sniffType(buf, body.name);
  need(mime, 400, 'Format non accepté (PDF, JPG, PNG, WEBP ou DOCX)');
  const recent = Object.values(db.files).filter(f => f.owner === acc.id && f.kind === 'attach' && Date.now() - f.createdAt < 24 * 3600 * 1000).length;
  need(recent < 80, 429, 'Trop de fichiers envoyés aujourd’hui');
  const id = crypto.randomBytes(12).toString('hex');
  await store.putFile(id, buf);
  db.files[id] = { name: String(body.name || 'fichier').slice(0, 120), size: buf.length, mime, owner: acc.id, createdAt: Date.now(), kind: 'attach' };
  persist();
  return { id, size: buf.length, name: db.files[id].name, mime };
}
function canReadAttachment(acc, id) {
  const f = db.files[id];
  if (!f || f.kind !== 'attach') return false;
  if (acc.role === 'admin' || f.owner === acc.id) return true;
  const ctx = ctxFor(acc);
  if ((db.state.messages || []).some(m => m.attach && m.attach.fileId === id && visibleMsg(m, ctx))) return true;
  return (db.state.absences || []).some(a => a.justification && a.justification.attach && a.justification.attach.fileId === id &&
    (acc.role === 'parent' ? absenceFor(acc, a) : acc.role === 'supervisor' ? !!capsOf(acc).vie : acc.role === 'teacher' ? inClasses(ctx, a.className) : false));
}
async function gcFiles() {
  const used = new Set((db.state.bulletins || []).map(b => b.fileId).filter(Boolean));
  (db.state.messages || []).forEach(m => { if (m.attach && m.attach.fileId) used.add(m.attach.fileId); });
  (db.state.absences || []).forEach(a => { if (a.justification && a.justification.attach && a.justification.attach.fileId) used.add(a.justification.attach.fileId); });
  for (const [id, f] of Object.entries(db.files)) if (!used.has(id) && Date.now() - f.createdAt > 14 * 24 * 3600 * 1000) { delete db.files[id]; await store.delFile(id); }
}

async function route(req, res, url, body, ip) {
  const p = url.pathname, m = req.method;
  if (p === '/api/health' && m === 'GET') return { ok: true, service: SERVICE, version: VERSION, time: new Date().toISOString(), revision: db.revision };
  if (p === '/api/auth/login' && m === 'POST') return login(body, ip);
  if (p === '/api/auth/status' && m === 'POST') return authStatus(body);
  if (p === '/api/auth/setup' && m === 'POST') return setupPin(body, ip);
  if (p === '/api/push/key' && m === 'GET') return { publicKey: db.vapid ? db.vapid.publicKey : null, enabled: PUSH_ON && !!db.vapid };
  const acc = authenticate(req);
  need(acc, 401, 'Session expirée ou invalide');
  if (p === '/api/auth/logout' && m === 'POST') { const h = sha256(/^Bearer (.+)$/.exec(req.headers.authorization)[1]); delete db.sessions[h]; persist(); return { ok: true }; }
  if (p === '/api/auth/password' && m === 'POST') {
    const tokenMatch = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    return changePassword(acc, body, sha256(tokenMatch[1]));
  }
  if (p === '/api/push/subscribe' && m === 'POST') return subscribePush(acc, body);
  if (p === '/api/push/unsubscribe' && m === 'POST') return unsubscribePush(acc, body);
  if (p === '/api/push/test' && m === 'POST') { const r = await pushToAccount(acc, { title: 'Notifications activées ✓', body: 'Vous recevrez ici les nouveaux messages et annonces.', tag: 'pp-test', page: 'home' }); return Object.assign({ devices: subsOf(acc.id).length }, r); }
  if (p === '/api/admin/push' && m === 'GET') {
    need(acc.role === 'admin', 403, 'Accès administrateur requis');
    const by = {}; let n = 0;
    for (const [id, l] of Object.entries(db.push)) { const a = db.accounts[id]; if (a && l.length) { by[a.role] = (by[a.role] || 0) + l.length; n += l.length; } }
    return { enabled: PUSH_ON, devices: n, byRole: by };
  }
  if (p === '/api/admin/backups' && m === 'GET') {
    need(acc.role === 'admin', 403, 'Accès administrateur requis');
    return { backups: await store.listBackups(), lastBackupAt: db.lastBackupAt || 0, everyHours: Math.round(BACKUP_EVERY / 360000) / 10, keep: BACKUP_KEEP };
  }
  if (p === '/api/admin/backups' && m === 'POST') { need(acc.role === 'admin', 403, 'Accès administrateur requis'); return { backup: await createBackup('manuelle') }; }
  const bm = /^\/api\/admin\/backups\/([0-9a-z-]{10,40})(\/restore)?$/.exec(p);
  if (bm) {
    need(acc.role === 'admin', 403, 'Accès administrateur requis');
    if (m === 'POST' && bm[2]) return restoreBackup(bm[1]);
    if (m === 'GET' && !bm[2]) {
      const buf = await store.getBackup(bm[1]); need(buf, 404, 'Sauvegarde introuvable');
      return { _binary: zlib.gunzipSync(buf), _name: 'sauvegarde-portail-' + bm[1] + '.json', _type: 'application/json; charset=utf-8' };
    }
  }
  if (p === '/api/attachments' && m === 'POST') return uploadAttachment(acc, body);
  const am = /^\/api\/attachments\/([0-9a-f]{24})$/.exec(p);
  if (am && m === 'GET') {
    need(canReadAttachment(acc, am[1]), 404, 'Fichier introuvable');
    const buf = await store.getFile(am[1]); need(buf, 404, 'Fichier introuvable');
    return { _binary: buf, _name: db.files[am[1]].name, _type: db.files[am[1]].mime };
  }
  if (p === '/api/files' && m === 'POST') return uploadFile(acc, body);
  let fm = /^\/api\/files\/([0-9a-f]{24})$/.exec(p);
  if (fm && m === 'GET') {
    need(canReadFile(acc, fm[1]), 404, 'Fichier introuvable');
    const buf = await store.getFile(fm[1]); need(buf, 404, 'Fichier introuvable');
    return { _binary: buf, _name: (db.files[fm[1]] || {}).name || 'bulletin.pdf' };
  }
  if (p === '/api/integrations/gesco/students/search' && m === 'GET') {
    need(acc.role === 'admin', 403, 'Accès administrateur requis');
    const q = String(url.searchParams.get('q') || '').trim().slice(0, 100);
    need(q.length >= 2, 400, 'Saisissez au moins deux caractères pour rechercher un élève');

    const gescoBaseUrl = String(process.env.GESCO_API_URL || '').trim();
    const sharedSecret = String(process.env.PORTAL_GESCO_SHARED_SECRET || '');
    need(gescoBaseUrl, 503, 'Connexion à GESCO non configurée');
    need(Buffer.byteLength(sharedSecret, 'utf8') >= 32, 503, 'Secret de connexion à GESCO non configuré');

    let endpoint;
    try {
      endpoint = new URL('/api/integrations/portal/students/search', gescoBaseUrl);
      need(endpoint.protocol === 'https:' || (endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)), 503, 'GESCO doit utiliser HTTPS hors développement local');
      need(!endpoint.username && !endpoint.password, 503, 'Adresse de GESCO invalide');
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, 'Adresse de GESCO invalide');
    }
    endpoint.searchParams.set('q', q);

    let upstream;
    try {
      upstream = await fetch(endpoint, {
        method: 'GET',
        headers: { 'X-Portal-Integration-Key': sharedSecret, 'Accept': 'application/json' },
        signal: AbortSignal.timeout(7000),
        redirect: 'manual'
      });
    } catch (error) {
      throw new HttpError(502, 'GESCO est momentanément inaccessible');
    }
    if (!upstream.ok) {
      if (upstream.status === 401 || upstream.status === 503) {
        throw new HttpError(503, 'La connexion sécurisée avec GESCO doit être vérifiée');
      }
      throw new HttpError(502, 'La recherche GESCO a échoué');
    }

    let payload;
    try { payload = await upstream.json(); }
    catch { throw new HttpError(502, 'Réponse GESCO invalide'); }
    need(payload && Array.isArray(payload.students), 502, 'Réponse GESCO invalide');
    return {
      students: payload.students.slice(0, 15).map(s => ({
        id: s.id,
        studentNumber: String(s.studentNumber || ''),
        lastName: String(s.lastName || ''),
        firstNames: String(s.firstNames || ''),
        className: String(s.className || ''),
        schoolYearId: s.schoolYearId,
        schoolYear: String(s.schoolYear || '')
      }))
    };
  }


  if (p === '/api/admin/gesco-links/repair' && m === 'POST') {
    need(acc.role === 'admin', 403, 'Accès administrateur requis');
    need(body && body.confirmation === 'CORRIGER LE RATTACHEMENT', 400,
      'Confirmation explicite requise : CORRIGER LE RATTACHEMENT');
    const parentId = String(body.parentId || '');
    const childIndex = body.childIndex;
    const studentId = body.studentId;
    const schoolYearId = body.schoolYearId;
    need(parentId.length > 0 && parentId.length <= 128 &&
      Number.isSafeInteger(childIndex) && childIndex >= 0 && childIndex <= 100 &&
      Number.isSafeInteger(studentId) && studentId > 0 &&
      Number.isSafeInteger(schoolYearId) && schoolYearId > 0,
      400, 'Parent, enfant, élève GESCO ou année invalide');
    const parent = (db.state.parents || []).find(item => String(item.id) === parentId);
    need(parent && Array.isArray(parent.children) && isObj(parent.children[childIndex]),
      404, 'Parent ou enfant introuvable');
    const child = parent.children[childIndex];
    need(child.gescoStudentId !== studentId || child.gescoSchoolYearId !== schoolYearId,
      409, 'Ce rattachement est déjà enregistré');

    const gescoBaseUrl = String(process.env.GESCO_API_URL || '').trim();
    const sharedSecret = String(process.env.PORTAL_GESCO_SHARED_SECRET || '');
    need(gescoBaseUrl, 503, 'Connexion à GESCO non configurée');
    need(Buffer.byteLength(sharedSecret, 'utf8') >= 32, 503, 'Secret de connexion à GESCO non configuré');
    let endpoint;
    try {
      endpoint = new URL('/api/integrations/portal/students/' + studentId + '/link-status', gescoBaseUrl);
      need(endpoint.protocol === 'https:' || (endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)), 503, 'GESCO doit utiliser HTTPS hors développement local');
      need(!endpoint.username && !endpoint.password, 503, 'Adresse de GESCO invalide');
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, 'Adresse de GESCO invalide');
    }
    endpoint.searchParams.set('schoolYearId', String(schoolYearId));
    const issuedAt = Math.floor(Date.now() / 1000);
    const claims = {
      iss: 'le-portail', aud: 'gesco', sub: String(acc.refId),
      student_id: studentId, school_year_id: schoolYearId,
      scope: 'student-link:status:read', jti: crypto.randomUUID(),
      iat: issuedAt, exp: issuedAt + 90
    };
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode(claims);
    const assertion = unsigned + '.' + crypto.createHmac('sha256', sharedSecret).update(unsigned).digest('base64url');
    let upstream;
    try {
      upstream = await fetch(endpoint, { method: 'GET',
        headers: { authorization: 'Bearer ' + assertion },
        signal: AbortSignal.timeout(7000),
        redirect: 'manual' });
    } catch { throw new HttpError(502, 'GESCO est momentanément inaccessible'); }
    if (upstream.status === 404) throw new HttpError(404, 'Élève ou inscription GESCO introuvable');
    if (!upstream.ok) {
      if (upstream.status === 401 || upstream.status === 503) throw new HttpError(503, 'La connexion sécurisée avec GESCO doit être vérifiée');
      throw new HttpError(502, 'La vérification du nouvel élève GESCO a échoué');
    }
    let payload;
    try { payload = await upstream.json(); }
    catch { throw new HttpError(502, 'Réponse GESCO invalide'); }
    need(payload && payload.studentId === studentId && payload.checkedSchoolYearId === schoolYearId &&
      payload.studentActive === true && payload.linkedEnrollmentExists === true &&
      payload.matchesCurrentActiveEnrollment === true,
      409, 'Le nouvel élève doit être actif et correspondre à une inscription GESCO actuelle. Aucun changement effectué.');

    const previousStudentId = child.gescoStudentId == null ? null : child.gescoStudentId;
    const previousSchoolYearId = child.gescoSchoolYearId == null ? null : child.gescoSchoolYearId;
    child.gescoStudentId = studentId;
    child.gescoSchoolYearId = schoolYearId;
    if (!Array.isArray(db.state.parentLinkAudit)) db.state.parentLinkAudit = [];
    db.state.parentLinkAudit.push({
      id: crypto.randomUUID(), action: 'admin-corrected', parentId,
      childRef: parentLinkChildRef(parent, childIndex),
      previousStudentId, previousSchoolYearId, studentId, schoolYearId,
      actorRole: acc.role, actorId: String(acc.refId), at: new Date().toISOString()
    });
    if (db.state.parentLinkAudit.length > 50000) db.state.parentLinkAudit.splice(0, db.state.parentLinkAudit.length - 50000);
    persist();
    return { ok: true, studentId, schoolYearId, previousStudentId, previousSchoolYearId,
      message: 'Rattachement corrigé après confirmation et vérification auprès de GESCO.' };
  }

  if (p === '/api/admin/gesco-links/check' && m === 'POST') {
    need(acc.role === 'admin', 403, 'Accès administrateur requis');
    const parentId = String(body && body.parentId || '');
    const childIndex = body && body.childIndex;
    need(parentId.length > 0 && parentId.length <= 128 && Number.isSafeInteger(childIndex) && childIndex >= 0 && childIndex <= 100,
      400, 'Parent ou index enfant invalide');
    const parent = (db.state.parents || []).find(item => String(item.id) === parentId);
    need(parent && Array.isArray(parent.children) && parent.children[childIndex], 404, 'Parent ou enfant introuvable');
    const child = parent.children[childIndex];
    need(Number.isSafeInteger(child.gescoStudentId) && child.gescoStudentId > 0 &&
      Number.isSafeInteger(child.gescoSchoolYearId) && child.gescoSchoolYearId > 0,
      409, 'Le rattachement GESCO de cet enfant est incomplet ou invalide');

    const gescoBaseUrl = String(process.env.GESCO_API_URL || '').trim();
    const sharedSecret = String(process.env.PORTAL_GESCO_SHARED_SECRET || '');
    need(gescoBaseUrl, 503, 'Connexion à GESCO non configurée');
    need(Buffer.byteLength(sharedSecret, 'utf8') >= 32, 503, 'Secret de connexion à GESCO non configuré');
    let endpoint;
    try {
      endpoint = new URL('/api/integrations/portal/students/' + child.gescoStudentId + '/link-status', gescoBaseUrl);
      need(endpoint.protocol === 'https:' || (endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)), 503, 'GESCO doit utiliser HTTPS hors développement local');
      need(!endpoint.username && !endpoint.password, 503, 'Adresse de GESCO invalide');
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, 'Adresse de GESCO invalide');
    }
    endpoint.searchParams.set('schoolYearId', String(child.gescoSchoolYearId));
    const issuedAt = Math.floor(Date.now() / 1000);
    const claims = {
      iss: 'le-portail', aud: 'gesco', sub: String(acc.refId),
      student_id: child.gescoStudentId, school_year_id: child.gescoSchoolYearId,
      scope: 'student-link:status:read', jti: crypto.randomUUID(),
      iat: issuedAt, exp: issuedAt + 90
    };
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode(claims);
    const assertion = unsigned + '.' + crypto.createHmac('sha256', sharedSecret).update(unsigned).digest('base64url');
    let upstream;
    try {
      upstream = await fetch(endpoint, { method: 'GET',
        headers: { authorization: 'Bearer ' + assertion },
        signal: AbortSignal.timeout(7000),
        redirect: 'manual' });
    } catch { throw new HttpError(502, 'GESCO est momentanément inaccessible'); }
    if (upstream.status === 404) throw new HttpError(404, 'Élève ou inscription GESCO introuvable');
    if (!upstream.ok) {
      if (upstream.status === 401 || upstream.status === 503) throw new HttpError(503, 'La connexion sécurisée avec GESCO doit être vérifiée');
      throw new HttpError(502, 'La vérification du rattachement GESCO a échoué');
    }
    let payload;
    try { payload = await upstream.json(); }
    catch { throw new HttpError(502, 'Réponse GESCO invalide'); }
    need(payload && payload.studentId === child.gescoStudentId &&
      payload.checkedSchoolYearId === child.gescoSchoolYearId &&
      typeof payload.studentActive === 'boolean' && typeof payload.linkedEnrollmentExists === 'boolean',
      502, 'Statut de rattachement GESCO invalide');
    let reason = 'verified';
    if (!payload.studentExists) reason = 'student_missing';
    else if (!payload.studentActive) reason = 'student_inactive';
    else if (!payload.linkedEnrollmentExists) reason = 'enrollment_missing';
    else if (payload.linkedEnrollmentStatus !== 'enrolled') reason = 'enrollment_inactive';
    else if (payload.linkedSchoolYearStatus !== 'active') reason = 'linked_year_inactive';
    else if (payload.currentActiveEnrollment && payload.currentActiveEnrollment.schoolYearId !== child.gescoSchoolYearId) reason = 'year_changed';
    else if (!payload.currentActiveEnrollment) reason = 'no_current_enrollment';
    else if (payload.matchesCurrentActiveEnrollment !== true) reason = 'enrollment_mismatch';
    const status = reason === 'verified' ? 'verified' : 'mismatch';
    const reasonLabels = {
      verified: 'Inscription active confirmée',
      student_missing: 'Élève introuvable dans GESCO',
      student_inactive: 'Élève désactivé dans GESCO',
      enrollment_missing: 'Inscription liée introuvable pour cette année',
      enrollment_inactive: 'Inscription liée non active',
      linked_year_inactive: 'Année scolaire liée non active',
      year_changed: 'Changement d’année scolaire détecté',
      no_current_enrollment: 'Aucune inscription active dans l’année courante',
      enrollment_mismatch: 'Le rattachement ne correspond pas à l’inscription active'
    };

    if (!Array.isArray(db.state.parentLinkAudit)) db.state.parentLinkAudit = [];
    db.state.parentLinkAudit.push({
      id: crypto.randomUUID(), action: 'checked', parentId, childRef: parentLinkChildRef(parent, childIndex),
      studentId: child.gescoStudentId, schoolYearId: child.gescoSchoolYearId,
      reconciliationStatus: status, reconciliationReason: reason,
      studentExists: payload.studentExists, studentActive: payload.studentActive,
      linkedEnrollmentExists: payload.linkedEnrollmentExists,
      linkedEnrollmentStatus: payload.linkedEnrollmentStatus,
      linkedSchoolYearStatus: payload.linkedSchoolYearStatus,
      currentSchoolYearId: payload.currentActiveEnrollment?.schoolYearId || null,
      actorRole: acc.role, actorId: String(acc.refId), at: new Date().toISOString()
    });
    if (db.state.parentLinkAudit.length > 50000) db.state.parentLinkAudit.splice(0, db.state.parentLinkAudit.length - 50000);
    persist();
    return { status, reason, reasonLabel: reasonLabels[reason], check: payload, message: status === 'verified'
      ? 'Le rattachement correspond à une inscription active dans l’année scolaire GESCO.'
      : reasonLabels[reason] + '. Le rattachement reste inchangé et doit être vérifié par l’administration.' };
  }

  const gescoBulletinMatch = /^\/api\/integrations\/gesco\/children\/([^/]+)\/report-cards\/sequences\/([^/]+)$/.exec(p);
  if (gescoBulletinMatch && m === 'GET') {
    need(acc.role === 'parent', 403, 'Consultation réservée au compte parent');
    const ctx = ctxFor(acc);
    need(ctx.me && Array.isArray(ctx.me.children), 403, 'Dossier parent introuvable');
    const studentId = decodeURIComponent(gescoBulletinMatch[1]);
    const sequenceNumber = Number(gescoBulletinMatch[2]);
    need(/^\d+$/.test(studentId) && Number(studentId) > 0, 400, 'Identifiant élève invalide');
    need(Number.isInteger(sequenceNumber) && sequenceNumber >= 1 && sequenceNumber <= 6, 400, 'Numéro de séquence invalide');

    need(Number.isSafeInteger(Number(studentId)) && Number(studentId) > 0, 400, 'Identifiant élève invalide');
    const childIndex = ctx.me.children.findIndex((item, index) =>
      item && typeof item === 'object' &&
      String(item.gescoStudentId || '') === studentId &&
      parentChildEligible(ctx.me, item, index));
    need(childIndex >= 0, 403, 'Le rattachement GESCO de cet élève n’est pas vérifié pour votre compte parent');
    const child = ctx.me.children[childIndex];
    need(Number.isSafeInteger(child.gescoSchoolYearId) && child.gescoSchoolYearId > 0,
      403, 'Année scolaire GESCO invalide pour cet élève');

    const gescoBaseUrl = String(process.env.GESCO_API_URL || '').trim();
    const sharedSecret = String(process.env.PORTAL_GESCO_SHARED_SECRET || '');
    need(gescoBaseUrl, 503, 'Connexion à GESCO non configurée');
    need(Buffer.byteLength(sharedSecret, 'utf8') >= 32, 503, 'Secret de connexion à GESCO non configuré');

    let endpoint;
    try {
      endpoint = new URL('/api/integrations/portal/students/' + encodeURIComponent(studentId) +
        '/report-cards/sequences/' + sequenceNumber, gescoBaseUrl);
      need(endpoint.protocol === 'https:' || (endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)), 503, 'GESCO doit utiliser HTTPS hors développement local');
      need(!endpoint.username && !endpoint.password, 503, 'Adresse de GESCO invalide');
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, 'Adresse de GESCO invalide');
    }
    endpoint.searchParams.set('schoolYearId', String(child.gescoSchoolYearId));

    const issuedAt = Math.floor(Date.now() / 1000);
    const claims = {
      iss: 'le-portail',
      aud: 'gesco',
      sub: String(acc.refId),
      student_id: Number(studentId),
      school_year_id: Number(child.gescoSchoolYearId),
      sequence_number: Number(sequenceNumber),
      scope: 'report-cards:sequence:read',
      jti: crypto.randomUUID(),
      iat: issuedAt,
      exp: issuedAt + 90
    };
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode(claims);
    const signature = crypto.createHmac('sha256', sharedSecret).update(unsigned).digest('base64url');
    const assertion = unsigned + '.' + signature;

    let upstream;
    try {
      upstream = await fetch(endpoint, {
        method: 'GET',
        headers: { authorization: 'Bearer ' + assertion },
        signal: AbortSignal.timeout(7000),
        redirect: 'manual'
      });
    } catch (error) {
      throw new HttpError(502, 'GESCO est momentanément inaccessible');
    }
    if (upstream.status === 404) throw new HttpError(404, 'Ce bulletin séquentiel n’est pas encore publié ou disponible');
    if (!upstream.ok) {
      if (upstream.status === 401 || upstream.status === 503) throw new HttpError(503, 'La connexion sécurisée avec GESCO doit être vérifiée');
      throw new HttpError(502, 'La récupération du bulletin GESCO a échoué');
    }
    let payload;
    try { payload = await upstream.json(); }
    catch { throw new HttpError(502, 'Réponse GESCO invalide'); }
    need(payload && payload.reportCard, 502, 'Bulletin GESCO invalide');
    return { reportCard: payload.reportCard };
  }

  const gescoParentDataMatch = /^\/api\/integrations\/gesco\/children\/([^/]+)\/(financial-account|timetable|teacher-contacts)$/.exec(p);
  if (gescoParentDataMatch && m === 'GET') {
    need(acc.role === 'parent', 403, 'Consultation réservée au compte parent');
    const ctx = ctxFor(acc);
    need(ctx.me && Array.isArray(ctx.me.children), 403, 'Dossier parent introuvable');
    const studentId = decodeURIComponent(gescoParentDataMatch[1]);
    const resource = gescoParentDataMatch[2];
    need(/^\d+$/.test(studentId) && Number(studentId) > 0, 400, 'Identifiant élève invalide');
    need(Number.isSafeInteger(Number(studentId)) && Number(studentId) > 0, 400, 'Identifiant élève invalide');
    const childIndex = ctx.me.children.findIndex((item, index) =>
      item && typeof item === 'object' &&
      String(item.gescoStudentId || '') === studentId &&
      parentChildEligible(ctx.me, item, index));
    need(childIndex >= 0, 403, 'Le rattachement GESCO de cet élève n’est pas vérifié pour votre compte parent');
    const child = ctx.me.children[childIndex];
    need(Number.isSafeInteger(child.gescoSchoolYearId) && child.gescoSchoolYearId > 0,
      403, 'Année scolaire GESCO invalide pour cet élève');

    const gescoBaseUrl = String(process.env.GESCO_API_URL || '').trim();
    const sharedSecret = String(process.env.PORTAL_GESCO_SHARED_SECRET || '');
    need(gescoBaseUrl, 503, 'Connexion à GESCO non configurée');
    need(Buffer.byteLength(sharedSecret, 'utf8') >= 32, 503, 'Secret de connexion à GESCO non configuré');

    const issuedAt = Math.floor(Date.now() / 1000);
    const claims = {
      iss: 'le-portail',
      aud: 'gesco',
      sub: String(acc.refId),
      student_id: Number(studentId),
      school_year_id: Number(child.gescoSchoolYearId),
      scope: resource === 'financial-account' ? 'finance:student-account:read' : resource === 'timetable' ? 'timetable:student:read' : 'teacher-contacts:class:read',
      jti: crypto.randomUUID(),
      iat: issuedAt,
      exp: issuedAt + 90
    };
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode(claims);
    const signature = crypto.createHmac('sha256', sharedSecret).update(unsigned).digest('base64url');
    const assertion = unsigned + '.' + signature;

    let endpoint;
    try {
      endpoint = new URL('/api/integrations/portal/students/' + encodeURIComponent(studentId) +
        (resource === 'financial-account' ? '/financial-account' : resource === 'timetable' ? '/timetable' : '/teacher-contacts'), gescoBaseUrl);
      need(endpoint.protocol === 'https:' || (endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)), 503, 'GESCO doit utiliser HTTPS hors développement local');
      need(!endpoint.username && !endpoint.password, 503, 'Adresse de GESCO invalide');
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, 'Adresse de GESCO invalide');
    }
    endpoint.searchParams.set('schoolYearId', String(child.gescoSchoolYearId));

    let upstream;
    try {
      upstream = await fetch(endpoint, {
        method: 'GET',
        headers: { authorization: 'Bearer ' + assertion },
        signal: AbortSignal.timeout(7000),
        redirect: 'manual'
      });
    } catch {
      throw new HttpError(502, 'GESCO est momentanément inaccessible');
    }
    if (upstream.status === 404) {
      throw new HttpError(404, resource === 'financial-account'
        ? 'Aucun compte financier disponible pour cet enfant et cette année'
        : resource === 'timetable' ? 'Aucun emploi du temps disponible pour cet enfant et cette année'
        : 'Aucune affectation enseignante disponible pour cet enfant et cette année');
    }
    if (!upstream.ok) {
      if (upstream.status === 401 || upstream.status === 503) throw new HttpError(503, 'La connexion sécurisée avec GESCO doit être vérifiée');
      throw new HttpError(502, 'La récupération des informations GESCO a échoué');
    }
    let payload;
    try { payload = await upstream.json(); }
    catch { throw new HttpError(502, 'Réponse GESCO invalide'); }
    if (resource === 'financial-account') {
      need(payload && payload.student && Array.isArray(payload.charges) &&
        Array.isArray(payload.payments) && payload.totals, 502, 'Compte financier GESCO invalide');
      return { financialAccount: payload };
    }
    if (resource === 'timetable') {
      need(payload && Array.isArray(payload.entries) && payload.className, 502, 'Emploi du temps GESCO invalide');
      return { timetable: payload };
    }
    need(payload && Array.isArray(payload.teachers) && payload.className, 502, 'Coordonnées enseignants GESCO invalides');
    return { teacherContacts: payload };
  }
  if (p === '/api/sync' && m === 'POST') { const out = await sync(acc, body); if (acc.role === 'admin') gcFiles().catch(() => {}); return out; }
  if (p === '/api/messages' && m === 'POST') return await publishMessage(acc, body);
  let mm = /^\/api\/messages\/([^/]+)\/read$/.exec(p);
  if (mm && m === 'POST') return markRead(acc, decodeURIComponent(mm[1]), body);
  if (p === '/api/notifications/sync' && m === 'POST') return syncNotifications(acc, body);
  if (p === '/api/admin/users/reset' && m === 'POST') return resetAccess(acc, body);
  if (p === '/api/admin/users/provision' && m === 'POST') {
    need(acc.role === 'admin', 403, 'Accès administrateur requis');
    need(isObj(body) && ['teacher', 'parent', 'supervisor', 'staff'].includes(body.kind), 400, 'Type de compte invalide');
    const st = db.state;
    const rec = body.kind === 'supervisor' ? (isObj(st.supervisor) ? st.supervisor : null) : (st[body.kind === 'staff' ? 'staff' : body.kind + 's'] || []).find(x => String(x.id) === String(body.id));
    need(rec, 404, 'Compte introuvable dans les données du serveur : synchronisez d\'abord');
    const r = provision(body.kind, rec); persist();
    return { created: r.created, account: publicUser(r.account) };
  }
  throw new HttpError(404, 'Route inconnue');
}

/* ---------- HTTP ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8' };
function cors(req, res) {
  const o = req.headers.origin;
  if (o && (ORIGINS.includes('*') || ORIGINS.includes(o))) { res.setHeader('Access-Control-Allow-Origin', ORIGINS.includes('*') ? '*' : o); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');
}
function send(res, status, obj) {
  const data = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(new HttpError(413, 'Données trop volumineuses')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(new HttpError(400, 'JSON invalide')); }
    });
    req.on('error', reject);
  });
}
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname); if (rel === '/') rel = '/index.html';
  if (rel === '/.well-known/assetlinks.json') {          // vérification de l'APK (Trusted Web Activity)
    let body = process.env.ASSETLINKS_JSON || '';
    if (!body) for (const f of [path.join(__dirname, 'assetlinks.json'), path.join(PUBLIC_DIR, 'assetlinks.json')]) { if (fs.existsSync(f)) { body = fs.readFileSync(f, 'utf8'); break; } }
    if (!body) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Introuvable'); }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' }); return res.end(body);
  }
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  const forbidden = !HAS_PUBLIC && (path.dirname(file) !== __dirname || !ROOT_ALLOWED.has(path.basename(file)));
  const relative = path.relative(PUBLIC_DIR, file);
  const outsidePublicDir = relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
  if (forbidden || outsidePublicDir || !fs.existsSync(file)) {
    const idx = path.join(PUBLIC_DIR, 'index.html');
    if (req.method === 'GET' && !path.extname(rel) && fs.existsSync(idx)) return sendFile(res, idx);
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Introuvable');
  }
  let resolvedFile;
  try {
    const realPublicDir = fs.realpathSync(PUBLIC_DIR);
    resolvedFile = fs.realpathSync(file);
    const realRelative = path.relative(realPublicDir, resolvedFile);
    if (realRelative === '..' || realRelative.startsWith('..' + path.sep) || path.isAbsolute(realRelative) || !fs.statSync(resolvedFile).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Introuvable');
    }
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Introuvable');
  }
  sendFile(res, resolvedFile);
}
function sendFile(res, file) {
  const ext = path.extname(file).toLowerCase(), base = path.basename(file);
  const noCache = base === 'index.html' || base === 'sw.js' || base === 'manifest.json';
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': noCache ? 'no-cache' : 'public, max-age=86400' });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const t0 = Date.now();
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'same-origin');
  if (req.headers['x-forwarded-proto'] === 'https') res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  const url = new URL(req.url, 'http://x');
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  try {
    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
      return serveStatic(req, res, url);
    }
    cors(req, res);
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    const body = req.method === 'POST' ? await readBody(req) : null;
    const out = await route(req, res, url, body, ip);
    if (out && out._binary) {
      res.writeHead(200, { 'Content-Type': out._type || 'application/pdf', 'Content-Length': out._binary.length, 'Cache-Control': 'private, no-store', 'Content-Disposition': 'attachment; filename="' + String(out._name).replace(/[^\w.\- ]/g, '_') + '"' });
      return res.end(out._binary);
    }
    send(res, 200, out);
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error('[erreur]', e);
    if (!res.headersSent) { cors(req, res); send(res, status, { error: status === 500 ? 'Erreur interne du serveur' : e.message }); }
  }
  if (url.pathname.startsWith('/api/') && url.pathname !== '/api/health') console.log(req.method, url.pathname, res.statusCode, (Date.now() - t0) + 'ms');
});

async function start() {
  db = (await store.load()) || freshDb();
  ['accounts', 'sessions', 'notifs', 'state', 'files'].forEach(k => { if (!db[k]) db[k] = {}; });
  db.revision = db.revision || 0; db.adminRevision = db.adminRevision || 0;
  if (!db.push) db.push = {};
  if (!db.vapid) db.vapid = push.generateVapid();      // clés conservées dans la base : ne jamais les changer (les abonnements en dépendent)
  db.lastBackupAt = db.lastBackupAt || 0;
  ensureAdmin();
  migrateAccounts();
  persist();
  setTimeout(maybeBackup, 5000);
  setInterval(maybeBackup, 30 * 60 * 1000).unref();
  server.listen(PORT, () => console.log(`${SERVICE} ${VERSION} — port ${PORT} — stockage : ${store.kind} — révision ${db.revision}`));
}
async function stop() { console.log('Arrêt : sauvegarde des données…'); server.close(); try { await store.flush(); } catch (e) {} process.exit(0); }
process.on('SIGTERM', stop); process.on('SIGINT', stop);
if (require.main === module) start().catch(e => { console.error('Démarrage impossible :', e.message); process.exit(1); });
module.exports = { start, server, _db: () => db, _test: { absenceFor } };
