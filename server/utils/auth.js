// Sign-in, sessions and everything that protects them. See SECURITY.md.
//
//   · passwords are stored with scrypt (salted, slow); older SHA-256 hashes are upgraded
//     the next time their owner signs in
//   · session and trusted-device tokens are stored hashed, so a copy of the database (a
//     backup file) cannot be used to sign in as anyone
//   · 5 wrong tries on one login inside 15 minutes locks it for 15 minutes
//   · a correct password on a device we have not seen needs a 6-digit code (email, or text)
//   · a passkey signs in on its own: it is already two factors
const crypto = require('node:crypto');
const { db } = require('../db');

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');

// ---- tables ------------------------------------------------------------------------------
for (const c of ['email TEXT', 'mobile TEXT', 'must_change INTEGER DEFAULT 0', 'pw_changed_at TEXT']) {
  try { db.exec(`ALTER TABLE users ADD COLUMN ${c}`); } catch (e) {}
}
db.exec(`
CREATE TABLE IF NOT EXISTS login_fails (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT, ip TEXT, at TEXT DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS login_fails_u ON login_fails(username, at);
CREATE TABLE IF NOT EXISTS login_challenges (id TEXT PRIMARY KEY, user_id TEXT, code_hash TEXT, expires_at TEXT, tries INTEGER DEFAULT 0,
  remember INTEGER DEFAULT 0, texted INTEGER DEFAULT 0, created_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS trusted_devices (token_hash TEXT PRIMARY KEY, user_id TEXT, ua TEXT, created_at TEXT DEFAULT (datetime('now')), last_used TEXT);
CREATE TABLE IF NOT EXISTS recovery_codes (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, code_hash TEXT, used_at TEXT);
CREATE TABLE IF NOT EXISTS passkeys (cred_id TEXT PRIMARY KEY, user_id TEXT, public_key TEXT, counter INTEGER DEFAULT 0, transports TEXT,
  name TEXT, created_at TEXT DEFAULT (datetime('now')), last_used TEXT);
CREATE TABLE IF NOT EXISTS auth_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT DEFAULT (datetime('now')), username TEXT, ip TEXT, event TEXT, detail TEXT);
`);

// One-off: session tokens already in the table were stored as-is. Hash them in place so the
// people signed in right now stay signed in, and backups stop carrying usable tokens.
try {
  const done = db.prepare("SELECT value FROM settings WHERE key='sec_sessions_hashed'").get();
  if (!done) {
    const rows = db.prepare('SELECT token FROM sessions').all();
    const up = db.prepare('UPDATE sessions SET token=? WHERE token=?');
    rows.forEach(r => { if (!/^[a-f0-9]{64}$/.test(r.token)) up.run(sha(r.token), r.token); });
    db.prepare("INSERT INTO settings (key,value) VALUES ('sec_sessions_hashed','1') ON CONFLICT(key) DO UPDATE SET value='1'").run();
  }
} catch (e) { console.error('[auth] session migration:', e.message); }

// The three logins this tool was first set up with used passwords that were written in the
// code. Anyone still on one must choose a new password before doing anything else.
// (SHA-256 of each, so the passwords themselves are no longer written anywhere.)
const STARTER_HASHES = [
  'c8ddc233a084c77a652c75e5b0ea59462ab9b50afd1cae81d9257cf923f85905',
  '6fa08613490edcd8641636cec20836a49f6986ab50209957d2f4dccd33bdc35a',
  '7fa07a42d0709fdb12326fdc366255ea7fa08da30e5cef986119e0f560db5595',
];
try {
  // A brand-new install: the first admin's password was generated and shown in the log.
  if ((db.prepare("SELECT value FROM settings WHERE key='first_admin_temp'").get() || {}).value === '1') {
    db.prepare("UPDATE users SET must_change=1 WHERE username='admin'").run();
    db.prepare("UPDATE settings SET value='0' WHERE key='first_admin_temp'").run();
  }
} catch (e) {}
try {
  const q = STARTER_HASHES.map(() => '?').join(',');
  const n = db.prepare(`UPDATE users SET must_change=1 WHERE pass_hash IN (${q}) AND COALESCE(must_change,0)=0`).run(...STARTER_HASHES).changes;
  if (n) console.log(`[auth] ${n} login(s) still on a starter password: a new password is required at next use`);
} catch (e) {}

// ---- passwords ---------------------------------------------------------------------------
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(String(pw), salt, 64, SCRYPT);
  return `scrypt$15$${salt.toString('base64url')}$${h.toString('base64url')}`;
}
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
// → { ok, legacy }  legacy = stored the old way, re-hash it now that we know the password
function checkPassword(pw, stored) {
  stored = String(stored || '');
  if (stored.startsWith('scrypt$')) {
    const [, , salt, hash] = stored.split('$');
    try {
      const h = crypto.scryptSync(String(pw), Buffer.from(salt, 'base64url'), 64, SCRYPT);
      return { ok: safeEq(h.toString('base64url'), hash), legacy: false };
    } catch (e) { return { ok: false, legacy: false }; }
  }
  return { ok: !!stored && safeEq(sha(pw || ''), stored), legacy: true };
}
// A password people can live with and attackers cannot guess: length matters, symbols do not.
function passwordProblem(pw, user) {
  pw = String(pw || '');
  if (pw.length < 10) return 'Use at least 10 characters. A short sentence works well.';
  if (pw.length > 200) return 'That password is too long.';
  if (STARTER_HASHES.includes(sha(pw))) return 'That is one of the original starter passwords. Choose a different one.';
  const low = pw.toLowerCase();
  if (user && [user.username, user.name].filter(Boolean).some(x => String(x).length >= 3 && low === String(x).toLowerCase())) return 'The password cannot be your name or username.';
  if (/^(.)\1+$/.test(pw) || ['password123', '1234567890', 'qwertyuiop', 'estatelandscapers', 'landscapers'].includes(low)) return 'That password is too easy to guess.';
  return null;
}

// ---- sessions ----------------------------------------------------------------------------
const cookieOf = (req, name) => { const m = (req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([A-Za-z0-9_-]+)')); return m ? m[1] : null; };
const secureFlag = req => (req.secure || req.get('x-forwarded-proto') === 'https') ? '; Secure' : '';
function setCookie(req, res, name, value, maxAgeSec) {
  const prev = res.getHeader('Set-Cookie'); const list = !prev ? [] : Array.isArray(prev) ? prev : [prev];
  list.push(`${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secureFlag(req)}`);
  res.setHeader('Set-Cookie', list);
}

function getUser(req) {
  const raw = cookieOf(req, 'sid');
  if (!raw) return null;
  const s = db.prepare(`SELECT s.token, s.remember, s.created_at, u.id, u.name, u.username, u.role, u.email, u.mobile, u.must_change
    FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?`).get(sha(raw));
  if (!s) return null;
  // expiry: remembered = 30 days, otherwise 12 hours
  const ageMs = Date.now() - new Date(s.created_at + 'Z').getTime();
  const maxMs = s.remember ? 30 * 864e5 : 12 * 36e5;
  if (ageMs > maxMs) { db.prepare('DELETE FROM sessions WHERE token=?').run(s.token); return null; }
  return { id: s.id, name: s.name, username: s.username, role: s.role, token: s.token, email: s.email || '', mobile: s.mobile || '',
    mustChange: !!s.must_change, needsEmail: !s.email };
}
function startSession(req, res, user, remember) {
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions (token,user_id,remember) VALUES (?,?,?)').run(sha(token), user.id, remember ? 1 : 0);
  setCookie(req, res, 'sid', token, Math.floor((remember ? 30 * 864e5 : 12 * 36e5) / 1000));
}
// Everything that could keep someone signed in as this person, except (optionally) the
// session making the change.
function endSessions(userId, exceptToken) {
  db.prepare('DELETE FROM sessions WHERE user_id=? AND token<>?').run(userId, exceptToken || '');
  db.prepare('DELETE FROM trusted_devices WHERE user_id=?').run(userId);
  db.prepare('DELETE FROM login_challenges WHERE user_id=?').run(userId);
}

// Require a signed-in user for all /api routes except public/auth/backup/restore.
function requireAuth(req, res, next) {
  const p = req.path;
  // Backup, restore and maintenance check for an admin (or the backup key) themselves.
  // The service API is for other machines (the Site Management Tool), which can never
  // hold a login cookie; that namespace enforces SERVICE_API_KEY itself.
  if (p.startsWith('/api/public/') || p.startsWith('/api/auth/') || p.startsWith('/api/backup')
    || p.startsWith('/api/restore') || p.startsWith('/api/maintenance/')
    || p.startsWith('/api/service/') || p.startsWith('/api/public/marketing/')) return next();
  if (!p.startsWith('/api/')) return next();
  const u = getUser(req);
  if (!u) return res.status(401).json({ error: 'auth required' });
  // Signed in, but the login is not safe to use yet: nothing works until it is.
  if (u.mustChange || u.needsEmail) return res.status(403).json({ error: 'Finish securing your login first.', secure: true });
  req.user = u; next();
}
function adminOnly(req, res, next) {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'admin only' });
  next();
}

// ---- wrong attempts ----------------------------------------------------------------------
const LOCK_TRIES = 5, LOCK_MIN = 15, IP_TRIES = 30;
const ipOf = req => String(req.ip || (req.socket && req.socket.remoteAddress) || '').slice(0, 60);
const nameKey = u => String(u || '').trim().toLowerCase().slice(0, 80);
function lockState(username) {
  const rows = db.prepare(`SELECT at FROM login_fails WHERE username=? AND at > datetime('now', ?) ORDER BY at DESC LIMIT ?`)
    .all(nameKey(username), `-${LOCK_MIN} minutes`, LOCK_TRIES);
  if (rows.length < LOCK_TRIES) return { locked: false, left: LOCK_TRIES - rows.length };
  const until = new Date(rows[0].at + 'Z').getTime() + LOCK_MIN * 60e3;
  const mins = Math.max(1, Math.ceil((until - Date.now()) / 60e3));
  return { locked: until > Date.now(), mins, left: 0 };
}
const ipBlocked = req => db.prepare(`SELECT COUNT(*) n FROM login_fails WHERE ip=? AND at > datetime('now', ?)`).get(ipOf(req), `-${LOCK_MIN} minutes`).n >= IP_TRIES;
function audit(req, username, event, detail) {
  try {
    db.prepare('INSERT INTO auth_log (username,ip,event,detail) VALUES (?,?,?,?)').run(nameKey(username), ipOf(req), event, String(detail || '').slice(0, 200));
    db.prepare("DELETE FROM auth_log WHERE at < datetime('now','-180 days')").run();
  } catch (e) {}
}
// Record one wrong attempt. Returns the lock state afterwards; raises the alarm on the
// attempt that causes the lock.
function noteFail(req, username, what) {
  db.prepare('INSERT INTO login_fails (username, ip) VALUES (?,?)').run(nameKey(username), ipOf(req));
  db.prepare("DELETE FROM login_fails WHERE at < datetime('now','-2 days')").run();
  audit(req, username, 'fail', what);
  const st = lockState(username);
  if (st.locked && st.mins >= LOCK_MIN) alertLock(req, username);
  return st;
}
const clearFails = username => db.prepare('DELETE FROM login_fails WHERE username=?').run(nameKey(username));
function alertLock(req, username) {
  const known = db.prepare('SELECT name FROM users WHERE username=?').get(nameKey(username));
  const line = `${LOCK_TRIES} wrong sign-in attempts on ${known ? `"${nameKey(username)}" (${known.name})` : `"${nameKey(username)}", which is not a login`}. Locked for ${LOCK_MIN} minutes.`;
  audit(req, username, 'locked', '');
  console.log('[auth] ' + line + ' from ' + ipOf(req));
  if (!known) return;                     // guesses at names that do not exist are logged, not announced
  try { require('./push').notify({ title: 'Sign-in locked', body: line, url: '/admin/', tag: 'auth-lock' }).catch(() => {}); } catch (e) {}
  try {
    const { sendMail, configured } = require('./email');
    if (!configured()) return;
    const to = db.prepare("SELECT email FROM users WHERE role='admin' AND email IS NOT NULL AND email<>''").all().map(r => r.email);
    const when = new Date().toLocaleString('en-AU', { timeZone: 'Australia/Sydney' });
    to.forEach(addr => sendMail({ to: addr, subject: 'Estate tool: a sign-in was locked',
      html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#000"><p>${esc(line)}</p><p>When: ${esc(when)} (Sydney)<br>From address: ${esc(ipOf(req))}</p><p>If this was one of the team mistyping, nothing needs doing. If nobody recognises it, change that login's password in Setup.</p></div>` }).catch(() => {}));
  } catch (e) {}
}
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---- the second step ---------------------------------------------------------------------
const CODE_MIN = 10, TRUST_DAYS = 30;
const newCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');
function trusted(req, user) {
  const raw = cookieOf(req, 'dev'); if (!raw) return false;
  const row = db.prepare(`SELECT token_hash FROM trusted_devices WHERE token_hash=? AND user_id=? AND created_at > datetime('now', ?)`).get(sha(raw), user.id, `-${TRUST_DAYS} days`);
  if (row) db.prepare("UPDATE trusted_devices SET last_used=datetime('now') WHERE token_hash=?").run(row.token_hash);
  return !!row;
}
function trustDevice(req, res, user) {
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO trusted_devices (token_hash,user_id,ua) VALUES (?,?,?)').run(sha(token), user.id, String(req.get('user-agent') || '').slice(0, 200));
  db.prepare("DELETE FROM trusted_devices WHERE created_at < datetime('now', ?)").run(`-${TRUST_DAYS} days`);
  setCookie(req, res, 'dev', token, TRUST_DAYS * 86400);
}
const maskEmail = e => String(e || '').replace(/^(.)(.*)(@.*)$/, (m, a, b, c) => a + '•'.repeat(Math.min(6, Math.max(2, b.length))) + c);
const maskMobile = m => { const d = String(m || '').replace(/\D/g, ''); return d ? '•••• ••• ' + d.slice(-3) : ''; };
const canText = user => { try { return !!(user.mobile && require('./sms').configured() && require('./sms').mobile(user.mobile)); } catch (e) { return false; } };

async function emailCode(user, code) {
  const { sendMail, configured } = require('./email');
  if (!configured()) throw new Error('Email is not set up on the tool.');
  await sendMail({ to: user.email, subject: `${code} is your Estate tool sign-in code`,
    html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#000">
<p>Hi ${esc(String(user.name || '').split(' ')[0] || 'there')},</p>
<p>Your sign-in code is</p>
<p style="font-size:30px;font-weight:800;letter-spacing:6px;margin:6px 0 14px">${code}</p>
<p>It works for ${CODE_MIN} minutes, once. Nobody from Estate Landscapers will ever ask you for it.</p>
<p>If you did not just try to sign in, someone has your password: change it in the tool, or tell Smit.</p></div>` });
}
async function textCode(user, code) {
  const r = await require('./sms').send({ type: 'login', to: user.mobile, by: 'security', history: false,
    body: `${code} is your Estate tool sign-in code. It works for ${CODE_MIN} minutes. Never share it.` });
  if (!r.ok) throw new Error(r.error || 'The text could not be sent.');
}
// Start the code step. Sends by email; falls back to a text when email cannot be sent.
async function startChallenge(user, remember) {
  const id = crypto.randomBytes(24).toString('base64url'), code = newCode();
  db.prepare("DELETE FROM login_challenges WHERE expires_at < datetime('now') OR user_id=?").run(user.id);
  db.prepare(`INSERT INTO login_challenges (id,user_id,code_hash,expires_at,remember) VALUES (?,?,?,datetime('now', ?),?)`)
    .run(id, user.id, sha(id + ':' + code), `+${CODE_MIN} minutes`, remember ? 1 : 0);
  let sentBy = 'email';
  try { await emailCode(user, code); }
  catch (e) {
    console.error('[auth] code email failed:', e.message);
    if (!canText(user)) throw new Error('We could not send your sign-in code. Use a recovery code, or ask the admin.');
    await textCode(user, code); sentBy = 'text';
    db.prepare('UPDATE login_challenges SET texted=1 WHERE id=?').run(id);
  }
  return { step: 'code', challenge: id, sentBy, to: sentBy === 'email' ? maskEmail(user.email) : maskMobile(user.mobile), canText: sentBy === 'email' && canText(user), minutes: CODE_MIN };
}
async function resendByText(challengeId) {
  const c = db.prepare("SELECT * FROM login_challenges WHERE id=? AND expires_at > datetime('now')").get(challengeId);
  if (!c) throw new Error('That sign-in has expired. Start again.');
  if (c.texted >= 2) throw new Error('A text has already been sent twice. Wait for it, or start again.');
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(c.user_id);
  if (!user || !canText(user)) throw new Error('There is no mobile number on this login.');
  const code = newCode();
  db.prepare('UPDATE login_challenges SET code_hash=?, texted=texted+1, tries=0 WHERE id=?').run(sha(c.id + ':' + code), c.id);
  await textCode(user, code);
  return { ok: true, to: maskMobile(user.mobile) };
}
// → { user, remember } on success; { error, gone } otherwise
function checkChallenge(challengeId, code) {
  const c = db.prepare("SELECT * FROM login_challenges WHERE id=? AND expires_at > datetime('now')").get(String(challengeId || ''));
  if (!c) return { error: 'That code has expired. Sign in again to get a new one.', gone: true };
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(c.user_id);
  if (!user) return { error: 'Sign in again.', gone: true };
  const given = String(code || '').trim();
  let ok = /^\d{6}$/.test(given.replace(/\s/g, '')) && safeEq(sha(c.id + ':' + given.replace(/\s/g, '')), c.code_hash);
  let viaRecovery = false;
  if (!ok) {
    const rc = given.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (rc.length === 10) {
      const row = db.prepare('SELECT id FROM recovery_codes WHERE user_id=? AND code_hash=? AND used_at IS NULL').get(user.id, sha(user.id + ':' + rc));
      if (row) { db.prepare("UPDATE recovery_codes SET used_at=datetime('now') WHERE id=?").run(row.id); ok = true; viaRecovery = true; }
    }
  }
  if (!ok) {
    const tries = c.tries + 1;
    if (tries >= 5) { db.prepare('DELETE FROM login_challenges WHERE id=?').run(c.id); return { error: 'Too many wrong codes. Sign in again to get a new one.', gone: true, user }; }
    db.prepare('UPDATE login_challenges SET tries=? WHERE id=?').run(tries, c.id);
    return { error: 'That code is not right. Check it and try again.', user };
  }
  db.prepare('DELETE FROM login_challenges WHERE id=?').run(c.id);
  return { user, remember: !!c.remember, viaRecovery };
}
function newRecoveryCodes(userId) {
  const A = 'abcdefghjkmnpqrstuvwxyz23456789';
  const codes = Array.from({ length: 10 }, () => Array.from({ length: 10 }, () => A[crypto.randomInt(0, A.length)]).join(''));
  db.prepare('DELETE FROM recovery_codes WHERE user_id=?').run(userId);
  const ins = db.prepare('INSERT INTO recovery_codes (user_id, code_hash) VALUES (?,?)');
  codes.forEach(c => ins.run(userId, sha(userId + ':' + c)));
  return codes.map(c => c.slice(0, 5) + '-' + c.slice(5));
}
const recoveryLeft = userId => db.prepare('SELECT COUNT(*) n FROM recovery_codes WHERE user_id=? AND used_at IS NULL').get(userId).n;

module.exports = { sha, getUser, requireAuth, adminOnly, hashPassword, checkPassword, passwordProblem, startSession, endSessions, setCookie, cookieOf,
  lockState, ipBlocked, noteFail, clearFails, audit, ipOf, trusted, trustDevice, startChallenge, resendByText, checkChallenge,
  newRecoveryCodes, recoveryLeft, maskEmail, maskMobile, canText, safeEq, LOCK_TRIES, LOCK_MIN, TRUST_DAYS };
