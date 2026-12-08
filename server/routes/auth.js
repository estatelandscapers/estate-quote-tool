// Sign-in routes. The rules live in utils/auth.js; SECURITY.md explains them.
const express = require('express');
const crypto = require('node:crypto');
const { db } = require('../db');
const A = require('../utils/auth');
const router = express.Router();

const WRONG = 'Wrong username or password';
const emailOk = e => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(e || '')) && String(e).length <= 120;
const tidyMobile = m => { const d = String(m || '').replace(/[^\d+]/g, ''); return d.slice(0, 16); };
const mobileOk = m => { try { return !!require('../utils/sms').mobile(m); } catch (e) { return /^(\+?61|0)4\d{8}$/.test(String(m).replace(/\s/g, '')); } };
const publicUser = u => ({ name: u.name, username: u.username, role: u.role });

// Every answer from the sign-in routes is private to the person asking.
router.use((req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

// ---- step 1: username + password ----------------------------------------------------------
router.post('/login', async (req, res) => {
  const { username, password, remember } = req.body || {};
  const name = String(username || '').trim().toLowerCase();
  if (A.ipBlocked(req)) return res.status(429).json({ error: 'Too many attempts from this connection. Wait 15 minutes and try again.' });
  const lock = A.lockState(name);
  if (lock.locked) return res.status(423).json({ error: `Too many wrong attempts. This login is locked for ${lock.mins} more minute${lock.mins === 1 ? '' : 's'}. A passkey still works.` });
  const u = name ? db.prepare('SELECT * FROM users WHERE username=?').get(name) : null;
  // Check a password even when the username is unknown, so both cases take the same time.
  const chk = A.checkPassword(password || '', u ? u.pass_hash : 'scrypt$15$AAAAAAAAAAAAAAAAAAAAAA$AAAA');
  if (!u || !chk.ok) {
    const st = A.noteFail(req, name, 'password');
    if (st.locked) return res.status(423).json({ error: `Too many wrong attempts. This login is locked for ${A.LOCK_MIN} minutes.` });
    return res.status(401).json({ error: WRONG + (st.left <= 2 ? `. ${st.left} more tr${st.left === 1 ? 'y' : 'ies'} before it locks.` : '') });
  }
  if (chk.legacy) db.prepare('UPDATE users SET pass_hash=? WHERE id=?').run(A.hashPassword(password), u.id);
  // No email on the login yet: let them in, and the tool makes them add one before anything else.
  if (!u.email || A.trusted(req, u)) {
    A.clearFails(name); A.startSession(req, res, u, remember); A.audit(req, name, 'signin', u.email ? 'password, trusted device' : 'password, no email yet');
    return res.json({ ok: true, user: publicUser(u) });
  }
  try { res.json(await A.startChallenge(u, remember)); }
  catch (e) { res.status(503).json({ error: e.message }); }
});

// ---- step 2: the code (or a recovery code) ------------------------------------------------
router.post('/verify', (req, res) => {
  const { challenge, code, trust } = req.body || {};
  if (A.ipBlocked(req)) return res.status(429).json({ error: 'Too many attempts from this connection. Wait 15 minutes and try again.' });
  const r = A.checkChallenge(challenge, code);
  if (r.error) {
    if (r.user) A.noteFail(req, r.user.username, 'code');
    return res.status(r.gone ? 410 : 401).json({ error: r.error, gone: !!r.gone });
  }
  const u = r.user;
  A.clearFails(u.username);
  A.startSession(req, res, u, r.remember);
  if (trust !== false) A.trustDevice(req, res, u);
  A.audit(req, u.username, 'signin', r.viaRecovery ? 'recovery code' : 'password + code');
  res.json({ ok: true, user: publicUser(u), recoveryLeft: r.viaRecovery ? A.recoveryLeft(u.id) : undefined });
});
router.post('/code/text', async (req, res) => {
  try { res.json(await A.resendByText(String((req.body || {}).challenge || ''))); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

router.post('/logout', (req, res) => {
  const u = A.getUser(req);
  if (u) db.prepare('DELETE FROM sessions WHERE token=?').run(u.token);
  A.setCookie(req, res, 'sid', '', 0);
  res.json({ ok: true });
});
router.get('/me', (req, res) => {
  const u = A.getUser(req);
  if (!u) return res.status(401).json({ error: 'not signed in' });
  res.json({ name: u.name, username: u.username, role: u.role, email: u.email, mobile: u.mobile, mustChange: u.mustChange, needsEmail: u.needsEmail });
});

// ---- my own login -------------------------------------------------------------------------
const me = (req, res) => { const u = A.getUser(req); if (!u) { res.status(401).json({ error: 'not signed in' }); return null; } return u; };
const myRow = u => db.prepare('SELECT * FROM users WHERE id=?').get(u.id);
// Anything that changes how this person signs in needs their password again, so a
// borrowed, unlocked screen cannot quietly take the login over.
const confirmPw = (u, pw, res) => { if (A.checkPassword(pw || '', myRow(u).pass_hash).ok) return true; res.status(403).json({ error: 'Your current password is not right.' }); return false; };

router.get('/security', (req, res) => {
  const u = me(req, res); if (!u) return;
  res.json({
    email: u.email, mobile: u.mobile, canText: A.canText(u),
    passkeys: db.prepare('SELECT cred_id id, name, created_at, last_used FROM passkeys WHERE user_id=? ORDER BY created_at').all(u.id),
    devices: db.prepare("SELECT COUNT(*) n FROM trusted_devices WHERE user_id=? AND created_at > datetime('now', ?)").get(u.id, `-${A.TRUST_DAYS} days`).n,
    recoveryLeft: A.recoveryLeft(u.id),
    recent: db.prepare("SELECT at, event, detail, ip FROM auth_log WHERE username=? ORDER BY id DESC LIMIT 12").all(u.username),
  });
});
router.put('/me', (req, res) => {
  const u = me(req, res); if (!u) return;
  const b = req.body || {};
  const email = String(b.email || '').trim().toLowerCase(), mobile = tidyMobile(b.mobile);
  if (!emailOk(email)) return res.status(400).json({ error: 'Enter a working email address. Sign-in codes are sent to it.' });
  if (mobile && !mobileOk(mobile)) return res.status(400).json({ error: 'Enter an Australian mobile number, or leave it empty.' });
  // First time (no email yet) needs no password; changing where codes go does.
  if (u.email && (email !== u.email || mobile !== u.mobile) && !confirmPw(u, b.password, res)) return;
  db.prepare('UPDATE users SET email=?, mobile=? WHERE id=?').run(email, mobile || null, u.id);
  A.audit(req, u.username, 'contact', 'email or mobile changed');
  res.json({ ok: true });
});
router.post('/password', (req, res) => {
  const u = me(req, res); if (!u) return;
  const b = req.body || {};
  if (!confirmPw(u, b.current, res)) return;
  const bad = A.passwordProblem(b.next, u); if (bad) return res.status(400).json({ error: bad });
  if (A.checkPassword(b.next, myRow(u).pass_hash).ok) return res.status(400).json({ error: 'Choose a password different from the current one.' });
  db.prepare("UPDATE users SET pass_hash=?, must_change=0, pw_changed_at=datetime('now') WHERE id=?").run(A.hashPassword(b.next), u.id);
  A.endSessions(u.id, u.token);           // every other device is signed out
  A.audit(req, u.username, 'password', 'changed by owner');
  res.json({ ok: true });
});
router.post('/recovery', (req, res) => {
  const u = me(req, res); if (!u) return;
  if (!confirmPw(u, (req.body || {}).password, res)) return;
  A.audit(req, u.username, 'recovery', 'new recovery codes');
  res.json({ codes: A.newRecoveryCodes(u.id) });
});
router.post('/devices/forget', (req, res) => {
  const u = me(req, res); if (!u) return;
  db.prepare('DELETE FROM trusted_devices WHERE user_id=?').run(u.id);
  A.setCookie(req, res, 'dev', '', 0);
  res.json({ ok: true });
});

// ---- passkeys -----------------------------------------------------------------------------
// A passkey is checked by the phone or laptop (face, fingerprint or screen lock) and can
// only be used on this site's own address, so it cannot be phished or guessed.
const WA = () => require('@simplewebauthn/server');
const rpID = req => process.env.PASSKEY_RP_ID || req.hostname;
const originOf = req => process.env.PASSKEY_ORIGIN || `${req.get('x-forwarded-proto') === 'https' || req.secure ? 'https' : 'http'}://${req.get('host')}`;
const PENDING = new Map();              // id → { challenge, userId, at }
const pend = v => { const id = crypto.randomBytes(18).toString('base64url'); PENDING.set(id, { ...v, at: Date.now() }); for (const [k, x] of PENDING) if (Date.now() - x.at > 5 * 60e3) PENDING.delete(k); return id; };
const take = id => { const v = PENDING.get(String(id || '')); PENDING.delete(String(id || '')); return v && Date.now() - v.at < 5 * 60e3 ? v : null; };

router.post('/passkey/register/options', async (req, res) => {
  const u = me(req, res); if (!u) return;
  if (!confirmPw(u, (req.body || {}).password, res)) return;
  try {
    const have = db.prepare('SELECT cred_id, transports FROM passkeys WHERE user_id=?').all(u.id);
    const options = await WA().generateRegistrationOptions({
      rpName: 'Estate Landscapers', rpID: rpID(req), userName: u.username, userDisplayName: u.name || u.username,
      userID: new TextEncoder().encode(u.id), attestationType: 'none',
      excludeCredentials: have.map(k => ({ id: k.cred_id, transports: k.transports ? k.transports.split(',') : undefined })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    res.json({ options, ticket: pend({ challenge: options.challenge, userId: u.id }) });
  } catch (e) { res.status(500).json({ error: 'Could not start passkey set-up: ' + e.message }); }
});
router.post('/passkey/register/verify', async (req, res) => {
  const u = me(req, res); if (!u) return;
  const b = req.body || {}, p = take(b.ticket);
  if (!p || p.userId !== u.id) return res.status(400).json({ error: 'That took too long. Try again.' });
  try {
    const v = await WA().verifyRegistrationResponse({ response: b.response, expectedChallenge: p.challenge, expectedOrigin: originOf(req), expectedRPID: rpID(req), requireUserVerification: true });
    if (!v.verified || !v.registrationInfo) return res.status(400).json({ error: 'The passkey could not be confirmed.' });
    const c = v.registrationInfo.credential;
    db.prepare('INSERT OR REPLACE INTO passkeys (cred_id,user_id,public_key,counter,transports,name) VALUES (?,?,?,?,?,?)')
      .run(c.id, u.id, Buffer.from(c.publicKey).toString('base64url'), c.counter || 0, (c.transports || []).join(','), String(b.name || '').trim().slice(0, 40) || 'Passkey');
    A.audit(req, u.username, 'passkey', 'added');
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: 'The passkey could not be confirmed: ' + e.message }); }
});
router.delete('/passkey/:id', (req, res) => {
  const u = me(req, res); if (!u) return;
  db.prepare('DELETE FROM passkeys WHERE cred_id=? AND user_id=?').run(req.params.id, u.id);
  A.audit(req, u.username, 'passkey', 'removed');
  res.status(204).end();
});
router.post('/passkey/login/options', async (req, res) => {
  if (A.ipBlocked(req)) return res.status(429).json({ error: 'Too many attempts from this connection. Wait 15 minutes and try again.' });
  try {
    const options = await WA().generateAuthenticationOptions({ rpID: rpID(req), userVerification: 'required', allowCredentials: [] });
    res.json({ options, ticket: pend({ challenge: options.challenge }) });
  } catch (e) { res.status(500).json({ error: 'Passkey sign-in is not available: ' + e.message }); }
});
router.post('/passkey/login/verify', async (req, res) => {
  const b = req.body || {}, p = take(b.ticket);
  if (!p) return res.status(400).json({ error: 'That took too long. Try again.' });
  const k = b.response && db.prepare('SELECT * FROM passkeys WHERE cred_id=?').get(String(b.response.id || ''));
  const u = k && db.prepare('SELECT * FROM users WHERE id=?').get(k.user_id);
  if (!k || !u) { A.noteFail(req, '(passkey)', 'unknown passkey'); return res.status(401).json({ error: 'This passkey is not set up on the tool. Sign in with your password.' }); }
  try {
    const v = await WA().verifyAuthenticationResponse({ response: b.response, expectedChallenge: p.challenge, expectedOrigin: originOf(req), expectedRPID: rpID(req), requireUserVerification: true,
      credential: { id: k.cred_id, publicKey: new Uint8Array(Buffer.from(k.public_key, 'base64url')), counter: k.counter || 0, transports: k.transports ? k.transports.split(',') : undefined } });
    if (!v.verified) throw new Error('not verified');
    db.prepare("UPDATE passkeys SET counter=?, last_used=datetime('now') WHERE cred_id=?").run(v.authenticationInfo.newCounter || 0, k.cred_id);
    A.startSession(req, res, u, b.remember !== false);
    A.audit(req, u.username, 'signin', 'passkey');
    res.json({ ok: true, user: publicUser(u) });
  } catch (e) { A.noteFail(req, u.username + ' (passkey)', 'passkey'); res.status(401).json({ error: 'The passkey was not accepted. Try again, or sign in with your password.' }); }
});

// ---- user management (admin) --------------------------------------------------------------
const admin = (req, res) => { const u = A.getUser(req); if (!u || u.role !== 'admin' || u.mustChange || u.needsEmail) { res.status(403).json({ error: 'admin only' }); return null; } return u; };
router.get('/users', (req, res) => {
  if (!admin(req, res)) return;
  res.json(db.prepare('SELECT id,name,username,role,email,mobile,must_change,created_at FROM users ORDER BY role,name').all().map(u => ({
    id: u.id, name: u.name, username: u.username, role: u.role, email: u.email || '', mobile: u.mobile || '', mustChange: !!u.must_change, created_at: u.created_at,
    passkeys: db.prepare('SELECT COUNT(*) n FROM passkeys WHERE user_id=?').get(u.id).n,
    locked: A.lockState(u.username).locked,
    lastSignin: (db.prepare("SELECT at FROM auth_log WHERE username=? AND event='signin' ORDER BY id DESC LIMIT 1").get(u.username) || {}).at || null,
  })));
});
router.post('/users', (req, res) => {
  const a = admin(req, res); if (!a) return;
  const { name, username, password, role } = req.body || {};
  const email = String((req.body || {}).email || '').trim().toLowerCase(), mobile = tidyMobile((req.body || {}).mobile);
  if (!username || !password) return res.status(400).json({ error: 'username and password required' });
  if (!/^[a-z0-9._-]{3,40}$/.test(String(username).trim().toLowerCase())) return res.status(400).json({ error: 'Username: 3 to 40 letters, numbers, dots or dashes.' });
  if (!emailOk(email)) return res.status(400).json({ error: 'Add the person\'s email. Their sign-in codes are sent to it.' });
  if (mobile && !mobileOk(mobile)) return res.status(400).json({ error: 'Enter an Australian mobile number, or leave it empty.' });
  const bad = A.passwordProblem(password, { username, name }); if (bad) return res.status(400).json({ error: bad });
  const id = crypto.randomUUID();
  try {
    // A password someone else chose is temporary: the person sets their own at first sign-in.
    db.prepare('INSERT INTO users (id,name,username,pass_hash,role,email,mobile,must_change) VALUES (?,?,?,?,?,?,?,1)')
      .run(id, name || username, username.trim().toLowerCase(), A.hashPassword(password), role === 'admin' ? 'admin' : 'estimator', email, mobile || null);
  } catch { return res.status(400).json({ error: 'username already exists' }); }
  A.audit(req, a.username, 'users', 'added ' + username);
  res.status(201).json({ id });
});
router.put('/users/:id', (req, res) => {
  const a = admin(req, res); if (!a) return;
  const t = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'not found' });
  const b = req.body || {};
  if (b.role !== undefined && !['admin', 'estimator'].includes(b.role)) return res.status(400).json({ error: 'bad role' });
  if (b.role === 'estimator' && t.role === 'admin' && db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin'").get().c <= 1) return res.status(400).json({ error: 'cannot demote the last admin' });
  let email = t.email, mobile = t.mobile;
  if (b.email !== undefined) { email = String(b.email || '').trim().toLowerCase(); if (!emailOk(email)) return res.status(400).json({ error: 'Enter a working email address.' }); }
  if (b.mobile !== undefined) { mobile = tidyMobile(b.mobile) || null; if (mobile && !mobileOk(mobile)) return res.status(400).json({ error: 'Enter an Australian mobile number, or leave it empty.' }); }
  let hash = t.pass_hash, must = t.must_change;
  if (b.password) {
    const bad = A.passwordProblem(b.password, t); if (bad) return res.status(400).json({ error: bad });
    hash = A.hashPassword(b.password);
    must = t.id === a.id ? 0 : 1;          // a reset by the admin is temporary for anyone else
  }
  db.prepare('UPDATE users SET name=?, pass_hash=?, role=?, email=?, mobile=?, must_change=? WHERE id=?').run(b.name ?? t.name, hash, b.role ?? t.role, email, mobile, must, t.id);
  if (b.password) { A.endSessions(t.id, t.id === a.id ? a.token : ''); A.clearFails(t.username); }
  // "Reset sign-in": for a lost phone. Removes passkeys, trusted devices and recovery codes.
  if (b.resetSecurity) {
    db.prepare('DELETE FROM passkeys WHERE user_id=?').run(t.id);
    db.prepare('DELETE FROM recovery_codes WHERE user_id=?').run(t.id);
    A.endSessions(t.id, t.id === a.id ? a.token : '');
  }
  if (b.unlock) A.clearFails(t.username);
  A.audit(req, a.username, 'users', `changed ${t.username}${b.password ? ' (password reset)' : ''}${b.resetSecurity ? ' (sign-in reset)' : ''}${b.unlock ? ' (unlocked)' : ''}`);
  res.json({ ok: true });
});
router.delete('/users/:id', (req, res) => {
  const a = admin(req, res); if (!a) return;
  const t = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id);
  if (t && t.role === 'admin' && db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin'").get().c <= 1)
    return res.status(400).json({ error: 'cannot delete the last admin' });
  if (t) {
    for (const tb of ['sessions', 'trusted_devices', 'passkeys', 'recovery_codes', 'login_challenges']) db.prepare(`DELETE FROM ${tb} WHERE user_id=?`).run(t.id);
    A.audit(req, a.username, 'users', 'deleted ' + t.username);
  }
  db.prepare('DELETE FROM users WHERE id=?').run(req.params.id);
  res.status(204).end();
});
// Who signed in, and what was refused, for the Setup page.
router.get('/log', (req, res) => {
  if (!admin(req, res)) return;
  res.json(db.prepare('SELECT at, username, ip, event, detail FROM auth_log ORDER BY id DESC LIMIT 60').all());
});
module.exports = router;
