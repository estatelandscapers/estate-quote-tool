// ---------------------------------------------------------------------------
// The online estimator: the discovery call, done by the client on their phone.
//
// Nothing here invents a second system. The questions are the call script's STEPS reworded
// for the client; the number is the call script's ballpark(); the behaviour tracking is the
// same session-and-signal idea as the client quote link; the lead moves through the same
// stages the rep would move it through. What this file adds:
//
//   · a 4-digit access code per lead (plus the email it was sent to), valid est_code_days
//   · the intro email ("hi, here's how it works") with the code, logged on the lead
//   · answers saved as they go, VERSIONED on every completed run, mirrored into
//     call_answers once the client reaches the ballpark so every existing screen
//     (answers panel, pre-call checklist, quote comparison) just works
//   · the ballpark email, same words as the phone script, logged on the lead
//   · events → sessions → hot / warm / cold, thresholds in Settings (est_*)
//   · a real Friday AM/PM booking that writes site_visits like the Book button does
//
// Everything client-facing is in plain words. Everything a rep sees is in the lead console.
// ---------------------------------------------------------------------------
const crypto = require('node:crypto');
const { db, settingGet, settingSet } = require('../db');
const { newId, newToken } = require('./ids');
const CS = require('./callScript');
const { sendMail } = require('./email');
const { shell, esc } = require('./quoteEmail');
const { nextRef } = require('./refs');
const LA = require('./linkAnalytics');

const n = (k, d) => { const v = parseFloat(settingGet(k)); return isNaN(v) ? d : v; };
const nowIso = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const ms = s => new Date(String(s).replace(' ', 'T') + (String(s).endsWith('Z') ? '' : 'Z')).getTime();
const first = l => String((l && l.name) || 'there').trim().split(/\s+/)[0] || 'there';
const lower = s => String(s || '').trim().toLowerCase();

// ---- settings (all editable in Settings → Online estimator) ----------------------------
const DEFAULTS = {
  close_small_under: '10000',     // closing out: suggest 'too small' under this ballpark
  close_large_over: '300000',     // and 'too large' over this
  est_priority_from: '25000',     // online ballpark (middle of the range) at or above this = priority lead
  est_enabled: '1',               // master switch: 0 = no automatic emails, estimator paused
  est_url: 'https://www.estatelandscapers.com.au/estimate/',
  est_code_days: '7',            // the code works for this long; the rep can reissue
  est_lockout_tries: '5',        // wrong code + email attempts before a lockout
  est_lockout_min: '15',
  est_slots_per_half: '2',       // Friday bookings accepted per AM / PM half
  est_hot_sessions: '2',         // sessions in the hot window = hot
  est_hot_window_h: '48',
  est_hot_toggles: '2',          // Essential/Premium/Luxe comparisons after the ballpark = hot
  est_warm_active_sec: '60',
  est_warm_answer_pct: '60',     // answered this much of the questions in one session = warm
  est_hot_fade_days: '3',
  est_warm_fade_days: '7',
  est_intro_subject: 'Your landscaping estimate, {{first}}: your access code inside',
  est_invite_delay_min: '15',    // the code email waits this long after the lead arrives (0 = instant)
  est_warm_email_opens: '3',     // opened the code email this many times (no code used) = warm
  pixel_url: 'https://track.estatelandscapers.com.au/',
};
// Auto lead processing on/off. Off: no lead gets a code automatically, the public estimator
// answers "paused" to every call, and the website falls back to the plain acknowledgement.
// Leads keep flowing in exactly as before the estimator existed.
function enabled() { return settingGet('est_enabled') !== '0'; }
// The three automatic doors (website form, hipages/email ingest, typed-in lead) call this.
async function autoInvite(leadId, opts) {
  if (!enabled()) return { ok: false, paused: true };
  const delay = n('est_invite_delay_min', 15);
  if (delay <= 0) return invite(leadId, opts);
  return schedule(leadId, delay);
}

// ---- the delayed code email -------------------------------------------------------------------
// A new lead gets its code email est_invite_delay_min minutes after arriving, not instantly.
// The scheduler below runs every 30 s. If the lead has moved on before it is due (someone
// called, booked, closed it, or sent the code by hand) the email is cancelled and the card
// says so. The rep can still send it from the card.
function schedule(leadId, delayMin) {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(leadId);
  if (!l) return { ok: false, error: 'lead not found' };
  if (!canInvite(l)) { db.prepare("UPDATE leads SET est_status='noemail' WHERE id=?").run(l.id); return { ok: false, error: 'no email address on the lead' }; }
  cancelPending(l.id, 'rescheduled');
  const due = new Date(Date.now() + delayMin * 60e3).toISOString().slice(0, 19).replace('T', ' ');
  db.prepare('INSERT INTO scheduled_emails (id,lead_id,kind,due_at) VALUES (?,?,?,?)').run(newId(), l.id, 'invite', due);
  db.prepare("UPDATE leads SET est_status=COALESCE(NULLIF(est_status,''),'scheduled'), updated_at=datetime('now') WHERE id=?").run(l.id);
  if (!l.est_status) db.prepare("UPDATE leads SET est_status='scheduled' WHERE id=?").run(l.id);
  return { ok: true, scheduled: true, due };
}
function pending(leadId) {
  return db.prepare("SELECT * FROM scheduled_emails WHERE lead_id=? AND kind='invite' AND sent_at IS NULL AND cancelled_at IS NULL ORDER BY due_at LIMIT 1").get(leadId) || null;
}
function cancelPending(leadId, reason) {
  const r = db.prepare("UPDATE scheduled_emails SET cancelled_at=datetime('now'), reason=? WHERE lead_id=? AND kind='invite' AND sent_at IS NULL AND cancelled_at IS NULL").run(String(reason || '').slice(0, 80), leadId);
  if (r.changes) db.prepare("UPDATE leads SET est_status=CASE WHEN est_status='scheduled' THEN NULL ELSE est_status END WHERE id=?").run(leadId);
  return r.changes;
}
// Why a pending code email should not go: the lead has already been dealt with.
function blockedReason(l) {
  if (['Won', 'Lost'].includes(l.status)) return 'lead closed';
  if (l.est_invited_at) return 'code already sent';
  const touched = db.prepare("SELECT 1 FROM lead_messages WHERE lead_id=? AND channel IN ('call','whatsapp','sms','email') AND COALESCE(sent_by,'') NOT IN ('auto','client','') LIMIT 1").get(l.id);
  if (touched) return 'lead already contacted';
  // A client who came in through the quote page is already in the estimator: their own
  // progress (ballpark reached, Friday booked) is not a reason to withhold the code email,
  // because the code is how they come back to change answers.
  if (['started', 'completed', 'booked'].includes(l.est_status)) return null;
  const { phaseOf } = require('./leadTemplates');
  if (phaseOf(l.stage || 'call1') > 1 || ['callback', 'details', 'confirm'].includes(l.stage)) return 'lead already contacted';
  const visit = db.prepare("SELECT 1 FROM site_visits WHERE lead_id=? AND status='booked' LIMIT 1").get(l.id);
  if (visit) return 'site visit already booked';
  return null;
}
async function runScheduler() {
  const due = db.prepare("SELECT * FROM scheduled_emails WHERE kind='invite' AND sent_at IS NULL AND cancelled_at IS NULL AND due_at <= datetime('now') ORDER BY due_at LIMIT 20").all();
  for (const row of due) {
    const l = db.prepare('SELECT * FROM leads WHERE id=?').get(row.lead_id);
    const why = !l ? 'lead deleted' : !enabled() ? 'estimator switched off' : blockedReason(l);
    if (why) {
      db.prepare("UPDATE scheduled_emails SET cancelled_at=datetime('now'), reason=? WHERE id=?").run(why, row.id);
      if (l) {
        db.prepare("UPDATE leads SET est_status=CASE WHEN est_status='scheduled' THEN NULL ELSE est_status END WHERE id=?").run(l.id);
        db.prepare('INSERT INTO lead_messages (id,lead_id,channel,stage,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?)')
          .run(newId(), l.id, 'note', l.stage, 'auto', 'logged', 'Code email cancelled: ' + why);
      }
      continue;
    }
    db.prepare("UPDATE scheduled_emails SET sent_at=datetime('now') WHERE id=?").run(row.id);
    try { await invite(l.id, { reason: 'new', by: 'auto' }); }
    catch (e) { console.log('[estimator] scheduled invite failed:', e.message); }
  }
}
// ---- the 48-hour nudge: 25% or less of the estimate filled in (v63) ------------------------------
// Clock starts when the client first opened the estimator; if they never did, when they were
// invited (the enquiry). 48 hours later, between 9 am and 6 pm Sydney, they get one email and
// one text. Once only. Not after the estimate is finished, the lead is closed, won or parked,
// and not for enquiries that came in before this was switched on.
for (const c of ['est_nudged_at TEXT', 'est_nudge_how TEXT']) { try { db.exec(`ALTER TABLE leads ADD COLUMN ${c}`); } catch (e) {} }
const NUDGE_PCT = 25;
const nudgeOn = () => settingGet('sms_on_est_nudge') === '1';
const nudgeHours = () => { const d = parseFloat(settingGet('sms_days_est_nudge')); return (isFinite(d) && d > 0 ? d : 2) * 24; };
function nudgeState(l) {
  const sessions = sessionsFor(l.id);
  const a = answersOf(l), ac = answeredCount(a.current || {});
  const pct = ac.total ? Math.round(100 * ac.answered / ac.total) : 0;
  const done = ['completed', 'booked'].includes(l.est_status) || !!a.completedAt || sessions.some(s => s.reached_ballpark);
  const opened = sessions.length ? sessions.reduce((m, s) => s.started_at < m ? s.started_at : m, sessions[0].started_at) : null;
  const anchor = opened || l.est_invited_at || null;
  const dueAt = anchor ? new Date(ms(anchor) + nudgeHours() * 3600e3).toISOString() : null;
  const closed = ['Won', 'Lost'].includes(l.status) || !!l.parked;
  let state, why;
  if (l.est_nudged_at) { state = 'sent'; why = `sent ${l.est_nudge_how || ''}`.trim(); }
  else if (!nudgeOn()) { state = 'off'; why = 'switched off in Editor → Settings → Text messages'; }
  else if (!l.est_invited_at) { state = 'none'; why = 'not invited to the estimator'; }
  else if (done) { state = 'none'; why = 'estimate finished'; }
  else if (closed) { state = 'none'; why = 'enquiry closed, won or on hold'; }
  else if (pct > NUDGE_PCT) { state = 'none'; why = `${pct}% filled in: gets the ordinary estimate reminder instead`; }
  else if (anchor < (settingGet('sms_on_at_est_nudge') || '9999')) { state = 'none'; why = 'enquiry came in before this reminder was switched on'; }
  else { state = Date.now() >= ms(dueAt) ? 'due' : 'waiting'; why = opened ? 'opened the estimate' : 'never opened the estimate'; }
  return { state, why, pct, low: !done && pct <= NUDGE_PCT, opened: !!opened, anchor, dueAt, sentAt: l.est_nudged_at || null, how: l.est_nudge_how || null };
}
// What would be (or was) sent: the email from the estnudge template, the text from the text editor.
function nudgeMessage(l, by) {
  const T = require('./leadTemplates'), sms = require('./sms');
  const live = !!(l.est_code && l.est_code_expires && ms(l.est_code_expires) > Date.now());
  const link = String(settingGet('est_url') || 'https://estatelandscapers.com.au/residential/quote/').split('?')[0];
  const codeline = live ? ` Your code is ${l.est_code}.` : '';
  const msg = T.buildMessage({ lead: l, stage: 'estnudge', sender: by || settingGet('sms_sign_name') || 'Smit', estLink: link, extra: { codeline: live ? `\nYour code is ${l.est_code}.` : '' } });
  const text = sms.shape(sms.firstName(l.name), sms.fill(sms.textOf('est_nudge'), { first: sms.firstName(l.name), link, codeline, phone: sms.companyPhone() }), sms.closeOf('est_nudge'));
  return { subject: msg.subject, body: msg.body, signoff: msg.signoff, sms: text };
}
async function sendNudge(leadId, by) {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(leadId);
  if (!l) return { ok: false, error: 'lead not found' };
  const m = nudgeMessage(l, by), T = require('./leadTemplates'), out = [];
  // Marked first, so a slow send can never be picked up and sent twice.
  db.prepare("UPDATE leads SET est_nudged_at=datetime('now') WHERE id=?").run(l.id);
  if (canInvite(l)) {
    const { shell, esc, signatureHtml } = require('./quoteEmail');
    const html = shell(T.forEmail(m.body, m.signoff).split(/\n{2,}/).map(p => `<p style="margin:0 0 14px;">${esc(p).replace(/\n/g, '<br>')}</p>`).join('') + signatureHtml());
    const mid = newId(); let outcome = 'sent', err = null;
    try { const r = await sendMail({ to: l.email, subject: m.subject, html, track: mid }); if (r && r.skipped) { outcome = 'failed'; err = r.reason; } } catch (e) { outcome = 'failed'; err = e.message; }
    db.prepare('INSERT INTO lead_messages (id,lead_id,channel,stage,subject,body,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(mid, l.id, 'email', 'estnudge', m.subject, m.body, by || 'auto', outcome, 'Estimate reminder (25% or less filled in)' + (err ? ' · NOT SENT: ' + err : ''));
    out.push({ channel: 'email', ok: outcome === 'sent', error: err });
  }
  if (l.phone) {
    try {
      const r = await require('./sms').send({ type: 'est_nudge', ref: 'est_nudge:' + l.id, lead: l, body: m.sms, ...(by ? { by } : {}) });
      if (r.status !== 'off' && r.status !== 'unconfigured' && r.status !== 'duplicate') out.push({ channel: 'text', ok: !!r.ok, error: r.error || null });
    } catch (e) { out.push({ channel: 'text', ok: false, error: e.message }); }
  }
  const how = out.filter(o => o.ok).map(o => o.channel).join(' and ');
  db.prepare('UPDATE leads SET est_nudge_how=? WHERE id=?').run(how ? 'by ' + how : 'nothing could be sent', l.id);
  console.log(`[estimator] 48-hour nudge for ${l.name}: ${how || 'nothing sent'}${out.filter(o => !o.ok).map(o => ` (${o.channel} failed: ${o.error})`).join('')}`);
  return { ok: out.some(o => o.ok), sent: out };
}
let nudgeAt = 0;
async function runNudges() {
  if (!enabled() || !nudgeOn() || Date.now() - nudgeAt < 10 * 60e3) return;
  nudgeAt = Date.now();
  const hour = parseInt(new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Sydney', hour: '2-digit', hour12: false }).format(new Date()), 10) % 24;
  if (hour < 9 || hour >= 18) return;
  const rows = db.prepare(`SELECT * FROM leads WHERE est_invited_at IS NOT NULL AND est_nudged_at IS NULL AND est_invited_at >= datetime('now','-21 days')
    AND COALESCE(est_status,'') IN ('invited','started') AND status NOT IN ('Won','Lost') AND COALESCE(parked,0)=0 LIMIT 200`).all();
  let n = 0;
  for (const l of rows) { if (n >= 15) break; if (nudgeState(l).state === 'due') { await sendNudge(l.id); n++; } }
}
function startScheduler() {
  setInterval(() => { runScheduler().catch(e => console.error('[estimator] scheduler:', e.message)); runNudges().catch(e => console.error('[estimator] nudges:', e.message)); }, 30e3).unref();
  setTimeout(() => { runScheduler().catch(() => {}); }, 5e3).unref();
}

// ---- email opens (from the pixel Worker) -------------------------------------------------------
function recordOpen(messageId, { at, country, ua } = {}) {
  const m = db.prepare('SELECT id, lead_id FROM lead_messages WHERE id=?').get(messageId);
  if (!m) return false;
  // Mail clients often fetch the image twice within seconds; count that once.
  const recent = db.prepare("SELECT 1 FROM email_opens WHERE message_id=? AND created_at > datetime('now','-45 seconds')").get(messageId);
  if (recent) return true;
  db.prepare('INSERT INTO email_opens (id,message_id,lead_id,opened_at,country,ua) VALUES (?,?,?,?,?,?)')
    .run(newId(), messageId, m.lead_id, (at && String(at).slice(0, 19).replace('T', ' ')) || nowIso(), String(country || '').slice(0, 4), String(ua || '').slice(0, 200));
  return true;
}
function opensFor(messageIds) {
  if (!messageIds.length) return {};
  const out = {};
  const rows = db.prepare(`SELECT message_id, COUNT(*) n, MIN(opened_at) first, MAX(opened_at) last, MAX(country) country FROM email_opens WHERE message_id IN (${messageIds.map(() => '?').join(',')}) GROUP BY message_id`).all(...messageIds);
  rows.forEach(r => out[r.message_id] = { count: r.n, first: r.first, last: r.last, country: r.country });
  return out;
}
// The code email(s) for a lead: sent when, opened how often, code used or not.
function introEmailStatus(l) {
  const msgs = db.prepare("SELECT id, created_at, outcome FROM lead_messages WHERE lead_id=? AND channel='email' AND stage='estinvite' ORDER BY created_at DESC").all(l.id);
  const opens = opensFor(msgs.map(m => m.id));
  let count = 0, first = null, last = null, country = '';
  msgs.forEach(m => { const o = opens[m.id]; if (o) { count += o.count; if (!first || o.first < first) first = o.first; if (!last || o.last > last) last = o.last; country = country || o.country; } });
  const p = pending(l.id);
  return { sent: msgs.length, lastSentAt: msgs.length ? msgs[0].created_at : null, delivered: msgs.some(m => m.outcome === 'sent'),
    opens: count, firstOpen: first, lastOpen: last, country, pending: p ? { dueAt: p.due_at } : null };
}
function seedDefaults() {
  Object.entries(DEFAULTS).forEach(([k, v]) => { if (settingGet(k) == null) settingSet(k, v); });
}

// ---- the questions, in the client's words ------------------------------------------------
// Keys and option values are IDENTICAL to the call script's, so an answer set from the
// estimator is an answer set from the call: ballpark(), the answers panel and the quote
// comparison read it without knowing who typed it. Only the wording changes.
const SAY = {
  address:  { title: 'What is the address of the property?', hint: 'Street number and suburb is enough. This is where we will come for the site visit.' },
  property: { title: 'Is this a new build, or an existing home?', hint: 'This decides which questions come next.' },
  builder:  { title: 'Who is the builder?', hint: 'Pick one, or type the name.' },
  handover: { title: 'When is handover?', hint: 'Roughly is fine.' },
  start:    { title: 'When would you want us on site?', hint: '' },
  plans:    { title: 'Which drawings do you have?', hint: 'Tap all that apply. You can upload them at the end, or email them later.' },
  existing: { title: 'Is there anything that needs to come out first?', hint: 'Old paving, a shed, dead lawn, an existing wall.' },
  scope:    { title: 'What would you like done?', hint: 'Tap everything that applies. You will size each one next.' },
  area:     { title: 'Which part of the block?', hint: '' },
  sizes:    { title: 'Roughly how much of each?', hint: 'Rough is fine. If you do not know, tap "Not sure" and we will measure it on the visit.' },
  access:   { title: 'How wide is the side access at its narrowest point?', hint: 'Usually the gate. If you are not sure, is it wider or narrower than a wheelie bin? A bin is about 600 mm wide.' },
  steps:    { title: 'How many steps will we have to work across to reach the furthest work area?', hint: 'Count the steps on the side access or the main access, from where a vehicle can park to the far end of the job. Zero if it is all on the flat.' },
  fall:     { title: 'Stand on the front boundary. How much higher or lower is the back boundary?', hint: 'Your best guess is fine. One step is about 0.15 m; a standard fence is about 1.8 m.' },
  vehicle:  { title: 'Can a ute and trailer get to where the work is?', hint: '' },
  services: { title: 'Anything underground or in the way we should know about?', hint: 'Tap all that apply.' },
  timing:   { title: 'When are you hoping to start?', hint: '' },
  driver:   { title: 'Is anything driving that date?', hint: '' },
  quotes:   { title: 'Have you had other quotes?', hint: 'Optional. It helps us pitch the right level of detail.' },
  decision: { title: 'Who is deciding?', hint: 'Optional.' },
};
// Option wording that reads as the rep's shorthand gets the client's version here.
const OPT = {
  scope: { unsure: 'Not sure, I want advice' }, existing: { nothing: 'Nothing, it is bare' },
  plans: { unknown: 'Not sure' }, services: { unknown: 'Not sure', neighbour: 'Retaining wall shared with a neighbour' },
  quotes: { first: "No, you're the first", wontsay: 'Rather not say' },
  decision: { them: 'Just me', partner: 'My partner too', builder: 'The builder', owner: 'The landlord / owner' },
  vehicle: { drive: 'Yes, drives right in', side: 'No, side access only', house: 'No, through the house only', unknown: 'Not sure' },
};
const ONLINE_SKIP = ['open', 'ballpark', 'book', 'source'];
const OPTIONAL = ['quotes', 'decision'];
// Body-scale answers map to a fall in mm the calculator understands. The script's slider
// is 0 to 2500 in 100 mm steps; these are the same marks the rep uses on the phone.
// Metres, as asked on the front boundary; stored in mm like the rep's slider. 0.8 m and
// above is the script's steep-slope surcharge, 1.2 m and above its engineering line.
const FALL_SCALE = [
  { v: 0, label: 'Level (0 m)' }, { v: 300, label: '0.3 m' }, { v: 600, label: '0.6 m' }, { v: 900, label: '0.9 m' },
  { v: 1200, label: '1.2 m' }, { v: 1500, label: '1.5 m' }, { v: 2000, label: '2 m' }, { v: 2500, label: '2.5 m or more' },
];
function onlineSteps() {
  return CS.STEPS.filter(s => !ONLINE_SKIP.includes(s.id)).map(s => {
    const o = SAY[s.id] || {};
    const out = { id: s.id, key: s.key, type: s.type, section: s.section, title: o.title || s.title, hint: o.hint || '',
      showIf: s.showIf || null, optional: OPTIONAL.includes(s.id), other: !!s.other };
    if (s.options) out.options = s.options.map(x => ({ v: x.v, label: ((OPT[s.id] || {})[x.v]) || x.label || x.v }));
    if (s.type === 'slider') Object.assign(out, { min: s.min, max: s.max, step: s.step, def: s.def, unit: s.unit, unknown: !!s.unknown });
    if (s.id === 'fall') { out.type = 'scale'; out.scale = FALL_SCALE; }
    return out;
  });
}
function sizesFor() {
  return CS.SIZES.map(s => ({ id: s.id, label: s.label, unit: s.unit, max: s.max, step: s.step, ask: s.ask, typical: TYPICAL[s.id] || '' }));
}
const TYPICAL = {
  turf: 'A typical Sydney backyard is 60 to 120 m².', aturf: 'A courtyard is usually 20 to 50 m².',
  beds: 'A bed along one fence is usually 10 to 30 m².', wall: 'Across the back of a block is usually 10 to 15 m.',
  drive: 'A double driveway is usually 40 to 70 m².', rock: 'Side strips are usually 10 to 30 m².',
  fence: 'One side boundary is usually 30 to 40 m.', gates: '', steppers: '',
  removal: 'One 10-tonne truck load is roughly a trailer-and-a-half of material, six or seven times over.',
  excav: 'Most yards are one or two excavator shifts.',
};
// Which questions this client actually sees, given their answers. Used for the "answered
// X of Y" progress measure in the signal rules.
function applicable(steps, a) {
  return steps.filter(s => !s.showIf || Object.entries(s.showIf).every(([k, vals]) => vals.includes(a[k])));
}
function answeredCount(a) {
  const steps = applicable(onlineSteps(), a || {});
  const done = steps.filter(s => s.type === 'sizes' ? Object.keys(a.sizes || {}).length > 0 : a[s.key] != null && a[s.key] !== '' && !(Array.isArray(a[s.key]) && !a[s.key].length));
  return { answered: done.length, total: steps.length };
}

// The questions this client was shown and has left blank, in their short names.
function unanswered(a) {
  a = a || {};
  return applicable(onlineSteps(), a).filter(s => !s.optional && !(s.type === 'sizes' ? Object.keys(a.sizes || {}).length > 0 : a[s.key] != null && a[s.key] !== '' && !(Array.isArray(a[s.key]) && !a[s.key].length)))
    .map(s => DIFF_LABEL[s.key] || s.id);
}

// ---- the access code -----------------------------------------------------------------------
function codeFor() {
  // 4 digits, never shared with another live code. Leading zeros allowed: "0417" is fine.
  for (let i = 0; i < 50; i++) {
    const c = String(crypto.randomInt(0, 10000)).padStart(4, '0');
    const clash = db.prepare("SELECT 1 FROM leads WHERE est_code=? AND est_code_expires > datetime('now')").get(c);
    if (!clash) return c;
  }
  return String(crypto.randomInt(0, 10000)).padStart(4, '0');
}
function expiryFor() {
  const d = new Date(Date.now() + n('est_code_days', 7) * 864e5);
  return d.toISOString().slice(0, 19).replace('T', ' ');
}
// A lead with no email cannot be invited: there is nowhere to send the code. The lead card
// says so, and the rep adds the email and taps Send.
function canInvite(l) { return !!(l && lower(l.email) && /@/.test(l.email)); }

// Give the lead a code (or a fresh one) and send the intro email. Returns what happened so
// callers can log it; never throws for a mail failure, because the lead already exists and
// the rep can resend from the card.
async function invite(leadId, { reason = 'new', by = '' } = {}) {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(leadId);
  if (!l) return { ok: false, error: 'lead not found' };
  if (!canInvite(l)) {
    db.prepare("UPDATE leads SET est_status='noemail' WHERE id=?").run(l.id);
    return { ok: false, error: 'no email address on the lead' };
  }
  if (!l.enquiry_ref) { const ref = nextRef(); db.prepare('UPDATE leads SET enquiry_ref=? WHERE id=?').run(ref, l.id); l.enquiry_ref = ref; }
  // A live code is kept (a resend repeats the same code, and a client already in the
  // estimator keeps their session). Otherwise, or once expired, mint a fresh one.
  const live = l.est_code && l.est_token && l.est_code_expires && l.est_code_expires > new Date().toISOString().slice(0, 19).replace('T', ' ');
  const code = live ? l.est_code : codeFor(), exp = live ? l.est_code_expires : expiryFor(), tok = live ? l.est_token : newToken();
  db.prepare("UPDATE leads SET est_code=?, est_code_expires=?, est_token=?, est_status=?, est_invited_at=datetime('now'), updated_at=datetime('now') WHERE id=?")
    .run(code, exp, tok, ['started', 'completed', 'booked'].includes(l.est_status) ? l.est_status : 'invited', l.id);
  l.est_code = code; l.est_code_expires = exp;
  const mail = introEmail(l);
  let outcome = 'sent', err = null;
  const msgId = newId();      // known before sending, so the pixel in the email points at this row
  try { const r = await sendMail({ to: l.email, subject: mail.subject, html: mail.html, track: msgId }); if (r && r.skipped) { outcome = 'failed'; err = r.reason; } }
  catch (e) { outcome = 'failed'; err = e.message; console.log(`[estimator] intro email failed for ${l.name}: ${e.message}`); }
  cancelPending(l.id, 'sent now');
  db.prepare(`INSERT INTO lead_messages (id,lead_id,channel,stage,subject,body,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(msgId, l.id, 'email', 'estinvite', mail.subject, mail.text, by || 'auto', outcome,
      `Online estimator ${reason === 'resend' ? 'code resent' : 'invitation'} · code ${code} · valid to ${exp.slice(0, 10)}${err ? ' · NOT SENT: ' + err : ''}`);
  // The same invitation by text, when that message is switched on. Never blocks or fails the email.
  try { require('./sms').invite({ ...l, est_code: code }, { resend: reason === 'resend' }); } catch (e) {}
  return { ok: outcome === 'sent', code, expires: exp, error: err };
}

// ---- the intro email -----------------------------------------------------------------------
// The sample quote link: needs a quote marked "sample" with its link on, and the tool's
// public address in Settings (tool_url). A pasted address missing https:// or carrying a
// trailing /admin is repaired rather than producing a dead link.
function toolBase() {
  let b = String(settingGet('tool_url') || process.env.PUBLIC_URL || '').trim();
  if (!b) return '';
  if (!/^https?:\/\//i.test(b)) b = 'https://' + b;
  b = b.replace(/\/(admin|q)(\/.*)?$/i, '').replace(/\/+$/, '');
  return b;
}
function sampleQuote() {
  return db.prepare("SELECT token, quote_number FROM quotes WHERE COALESCE(is_sample,0)=1 AND COALESCE(link_off,0)=0 ORDER BY created_at DESC LIMIT 1").get() || null;
}
function sampleQuoteLink() {
  const s = sampleQuote(), base = toolBase();
  return s && base ? `${base}/q/${s.token}` : '';
}
// For the Settings page: says plainly why the sample link would be missing.
function sampleStatus() {
  const s = sampleQuote(), base = toolBase();
  return { ok: !!(s && base), sampleNumber: s ? s.quote_number : null, base, link: sampleQuoteLink(),
    why: !s ? 'No quote is marked as the sample (open a quote → Make sample copy), or its link is switched off.' : !base ? 'Set "This tool\'s public URL" below.' : '' };
}
function estimatorLink(l) {
  const u = new URL(settingGet('est_url') || DEFAULTS.est_url);
  if (l.email) u.searchParams.set('e', l.email);
  return u.toString();
}
const STEPS7 = [
  ['Enquiry', 'Done. Your reference is {{ref}}.'],
  ['Your estimate, online', 'About 8 minutes. You tell us what you want done, roughly how much, and what the access is like. You get a ballpark range straight away, at three levels of finish.'],
  ['Site visit', 'Fridays. Pick one at the end of the estimate. We measure, check falls and access, and photograph the site.'],
  ['Quote in 48 hours', 'Itemised, element by element, so you can add, cut or stage it.'],
  ['Contract and scheduling', 'Written contract, HBC cover where required, and a start date you can plan around.'],
  ['Construction', 'Set-out and levels first, drainage before surfaces, progress photos as we go, one point of contact.'],
  ['Handover', 'Walk-through, engineer certification where walls need it, and care notes for the first season.'],
];
function introEmail(l) {
  const f = first(l), ref = l.enquiry_ref || '', phone = settingGet('company_phone') || '0414 147 008';
  const link = estimatorLink(l), sample = sampleQuoteLink();
  const subject = (settingGet('est_intro_subject') || DEFAULTS.est_intro_subject).replace('{{first}}', f);
  const where = l.suburb ? ` about your ${esc(l.suburb.split(',')[0])} project` : '';
  const steps = STEPS7.map(([t, d], i) => `<tr><td style="vertical-align:top;padding:6px 10px 6px 0;color:#1E5BFF;font-weight:800;">${i + 1}</td><td style="padding:6px 0;"><b>${esc(t)}.</b> ${esc(d.replace('{{ref}}', ref))}</td></tr>`).join('');
  const html = shell(`
    <p style="margin:0 0 14px;">Hi ${esc(f)},</p>
    <p style="margin:0 0 14px;">Thanks for getting in touch${where}. Here is how it works from here, and the first step is one you can do right now, on your phone.</p>
    <div style="background:#F5F5F5;border-radius:10px;padding:16px 18px;margin:0 0 16px;">
      <div style="font-size:10px;letter-spacing:2px;text-transform:uppercase;color:#888;font-weight:800;">Your access code</div>
      <div style="font-size:30px;font-weight:800;letter-spacing:10px;margin:6px 0 4px;color:#000;">${esc(l.est_code)}</div>
      <div style="font-size:12px;color:#5A6068;">Use it with this email address. It works as many times as you like for ${n('est_code_days', 7)} days, and your answers are saved as you go.</div>
    </div>
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 20px;"><tr><td style="border-radius:999px;background:#1E5BFF;">
      <a href="${esc(link)}" style="display:inline-block;padding:14px 28px;color:#fff;text-decoration:none;font-weight:800;font-size:12px;letter-spacing:1px;text-transform:uppercase;">Start your estimate</a></td></tr></table>
    <div style="font-size:11px;font-weight:800;letter-spacing:2px;text-transform:uppercase;color:#1E5BFF;margin:0 0 6px;">The seven steps</div>
    <table role="presentation" cellpadding="0" cellspacing="0" style="font-size:13.5px;line-height:1.55;">${steps}</table>
    ${sample ? `<p style="margin:16px 0 0;font-size:13px;color:#5A6068;">Curious what the quote looks like at step 4? <a href="${esc(sample)}" style="color:#1E5BFF;font-weight:700;">Here is a sample quote</a> from another job, so you know what to expect.</p>` : ''}
    <p style="margin:16px 0 0;font-size:13px;color:#5A6068;">Rather talk it through? Call ${esc(phone)}, Monday to Saturday, 7am to 5pm.</p>
    <p style="margin:18px 0 0;">Estate Landscapers<br><span style="color:#888;font-size:12px;">Licensed Landscapers · LIC 487076C · enquiry@estatelandscapers.com.au</span></p>`);
  const text = `Hi ${f},\n\nThanks for getting in touch. Your access code for the online estimate is ${l.est_code} (use it with this email address, valid ${n('est_code_days', 7)} days).\n\n${link}\n\n` +
    STEPS7.map(([t, d], i) => `${i + 1}. ${t}. ${d.replace('{{ref}}', ref)}`).join('\n') + (sample ? `\n\nSample quote: ${sample}` : '') + `\n\nEstate Landscapers · ${phone}`;
  return { subject, html, text };
}

// ---- verifying a code -----------------------------------------------------------------------
const TRIES = new Map();   // ip → [timestamps of wrong attempts]
function lockedOut(ip) {
  const win = n('est_lockout_min', 15) * 60e3, now = Date.now();
  const arr = (TRIES.get(ip) || []).filter(t => now - t < win); TRIES.set(ip, arr);
  return arr.length >= n('est_lockout_tries', 5);
}
function wrongTry(ip) { const a = TRIES.get(ip) || []; a.push(Date.now()); TRIES.set(ip, a); }
setInterval(() => { const now = Date.now(); for (const [k, v] of TRIES) { const a = v.filter(t => now - t < 3600e3); a.length ? TRIES.set(k, a) : TRIES.delete(k); } }, 600e3).unref();

function verify(code, email, ip) {
  if (lockedOut(ip)) return { ok: false, locked: true };
  const c = String(code || '').replace(/\D/g, '');
  const rows = db.prepare("SELECT * FROM leads WHERE est_code=? AND est_code_expires > datetime('now')").all(c);
  const l = rows.find(r => lower(r.email) === lower(email));
  if (!l || c.length !== 4) { wrongTry(ip); return { ok: false }; }
  if (['Won', 'Lost'].includes(l.status)) return { ok: false, closed: true };
  TRIES.delete(ip);
  return { ok: true, lead: l };
}
function byToken(tok) {
  if (!tok || String(tok).length < 16) return null;
  const l = db.prepare("SELECT * FROM leads WHERE est_token=? AND est_code_expires > datetime('now')").get(String(tok));
  return l && !['Won', 'Lost'].includes(l.status) ? l : null;
}

// ---- answers: saved as they go, versioned when a run completes -----------------------------
function answersOf(l) {
  let a = {}; try { a = JSON.parse(l.est_answers || '{}') || {}; } catch (e) {}
  if (!a.current) a.current = {};
  if (!a.versions) a.versions = [];
  return a;
}
function prefillFrom(l) {
  // Start the client off with what we already know: the address, and the scope words
  // from a hipages or website enquiry, if the lead carried them.
  let ca = {}; try { ca = JSON.parse(l.call_answers || '{}') || {}; } catch (e) {}
  const out = {};
  if (l.address) out.siteAddress = l.address;
  else if (l.suburb) out.siteAddress = l.suburb;
  if (Array.isArray(ca.scope) && ca.scope.length) out.scope = ca.scope;
  return out;
}
function saveAnswers(l, incoming) {
  const a = answersOf(l);
  a.current = { ...(a.current || {}), ...(incoming || {}) };
  a.updatedAt = nowIso();
  db.prepare("UPDATE leads SET est_answers=?, est_status=CASE WHEN COALESCE(est_status,'')='invited' THEN 'started' ELSE est_status END, updated_at=datetime('now') WHERE id=?")
    .run(JSON.stringify(a), l.id);
  return a;
}
function sameAnswers(x, y) { return JSON.stringify(x || {}) === JSON.stringify(y || {}); }
const DIFF_LABEL = { siteAddress: 'address', propertyType: 'property', builder: 'builder', handover: 'handover', startWhen: 'start', plans: 'drawings', toRemove: 'to remove', scope: 'scope', areaOfBlock: 'part of block',
  sizes: 'sizes', accessMm: 'access', steps: 'steps', fallMm: 'fall', vehicle: 'vehicle access', services: 'services', timing: 'timing', driver: 'driver', otherQuotes: 'other quotes', decisionMaker: 'decision', notes: 'notes', priceReaction: 'reaction' };
function diffKeys(prev, cur) {
  const keys = new Set([...Object.keys(prev || {}), ...Object.keys(cur || {})]);
  return [...keys].filter(k => k !== 'priceReaction' && JSON.stringify(prev[k]) !== JSON.stringify(cur[k])).map(k => DIFF_LABEL[k] || k);
}

// The client reached the ballpark: freeze a version, mirror into call_answers, move the lead.
function complete(l, visitorKey) {
  const a = answersOf(l);
  const cur = a.current || {};
  const bp = CS.ballpark(cur);
  const last = a.versions[a.versions.length - 1];
  let changed = [], pushed = false;
  if (!last || !sameAnswers(last.answers, cur)) {
    pushed = true;
    changed = last ? diffKeys(last.answers, cur) : [];
    a.versions.push({ at: nowIso(), answers: JSON.parse(JSON.stringify(cur)), changed,
      ballpark: bp.decline ? { decline: true } : { lo: bp.incLo, hi: bp.incHi, tooUnknown: !!bp.tooUnknown }, emailed: false, visitor: visitorKey || null });
  }
  a.completedAt = a.completedAt || nowIso(); a.lastCompletedAt = nowIso();
  // Mirror into call_answers so the rest of the tool sees it as discovery done. _prefill
  // (hipages / website facts) is kept; the client's answers win on every real key.
  let ca = {}; try { ca = JSON.parse(l.call_answers || '{}') || {}; } catch (e) {}
  const merged = { ...ca, ...cur, _prefill: ca._prefill || {}, _estimator: { at: nowIso(), version: a.versions.length } };
  const { stageById, phaseOf } = require('./leadTemplates');
  const cur_stage = l.stage || 'call1';
  const sets = ['est_answers=?', 'call_answers=?', "est_status=CASE WHEN est_status='booked' THEN 'booked' ELSE 'completed' END", "updated_at=datetime('now')"];
  const vals = [JSON.stringify(a), JSON.stringify(merged)];
  // Only a lead still at step 1 moves. One already past discovery (drawings in, visit
  // booked, quote out) keeps its place: the new answers show on the card either way.
  if (phaseOf(cur_stage) <= 1 && !['Won', 'Lost'].includes(l.status)) {
    sets.push("stage='estimatedone'", "next_followup=?", "status=CASE WHEN status='New' THEN 'Contacted' ELSE status END");
    // A small job is not put in front of the rep to phone: it stays open, not due, and the
    // card says why. The rep can still close it out with one click or pick it up.
    vals.push(isSmall(bp) ? null : require('./refs').sydneyParts().ymd);
  }
  if (cur.scope && cur.scope.length) { sets.push('job_type=?'); vals.push(cur.scope.map(s => (CS.SIZES.find(x => x.id === s) || { label: s }).label).join(', ')); }
  // The client's address replaces the one on file only when it is at least as complete: a
  // full street address typed in by the office must not be overwritten by "Mortdale".
  const hasNumber = x => /\d/.test(String(x || ''));
  if (cur.siteAddress && cur.siteAddress !== l.address && (hasNumber(cur.siteAddress) || !hasNumber(l.address))) { sets.push('address=?'); vals.push(String(cur.siteAddress).slice(0, 200)); }
  vals.push(l.id);
  db.prepare(`UPDATE leads SET ${sets.join(', ')} WHERE id=?`).run(...vals);
  if (bp.decline) db.prepare('UPDATE leads SET declined_reason=? WHERE id=?').run(bp.reason, l.id);
  db.prepare(`INSERT INTO lead_messages (id,lead_id,channel,stage,subject,body,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(newId(), l.id, 'note', 'estimatedone', null, null, 'client', 'logged',
      `Online estimate completed (version ${a.versions.length})${changed.length ? ' · changed: ' + changed.join(', ') : ''} · ${bp.decline ? 'DECLINED: ' + bp.reason : bp.tooUnknown ? 'too little known for a number' : `ballpark $${bp.incLo.toLocaleString()} to $${bp.incHi.toLocaleString()} inc GST`}`);
  if (pushed && isSmall(bp)) {
    db.prepare(`INSERT INTO lead_messages (id,lead_id,channel,stage,subject,body,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(newId(), l.id, 'note', 'estimatedone', null, null, 'client', 'logged',
        `SMALL JOB: online ballpark $${bp.incLo.toLocaleString()} to $${bp.incHi.toLocaleString()}, under the $${smallUnder().toLocaleString()} minimum. Told "not the right fit" with a polite email. No phone screen, no Friday booking. Left open for you to close out or pick up.`);
  }
  return { answers: a, ballpark: bp, version: a.versions.length };
}

// ---- the number, in the client's words ---------------------------------------------------
// Same structure and the same figures as ballparkScript(), which is what the rep reads out.
// Second person, no "I", and the site visit offered in every case, as agreed.
function clientText(bp, a) {
  const sizeNames = bp.inc ? bp.inc.filter(i => !/Establishment/.test(i.name)).map(i => i.name.toLowerCase()) : [];
  const scope = sizeNames.length > 1 ? sizeNames.slice(0, -1).join(', ') + ' and ' + sizeNames[sizeNames.length - 1] : (sizeNames[0] || 'the works');
  if (bp.decline) {
    return { headline: 'We need to be upfront with you.', body:
      `With access under ${CS.T().minAccess} mm we cannot get any machinery down the side at all, so everything would be hand-carried. That pushes the cost up to a point where it stops being fair value for you, so it is not a job we would normally take on.\n\nIf the access can be opened up, a fence panel out or through the neighbour for a day, we would be glad to take another look. You can still book a site visit below and we will check it on the day.` };
  }
  if (bp.tooUnknown) {
    return { headline: 'There is a bit we need to see first.', body:
      `From what you have told us there is not enough to put a fair number on yet, and we would rather look at it properly than give you a figure that turns out to be wrong.\n\nSite visits are Fridays. Pick one below and we will measure it up and give you a proper range on the day.` };
  }
  if (isSmall(bp)) {
    return { headline: `Based on what you have told us, this usually lands between $${bp.incLo.toLocaleString()} and $${bp.incHi.toLocaleString()}.`, body:
      `That is including GST, and it is a ballpark from your answers.\n\n${SMALL_TEXT}\n\n${SMALL_HELP}` };
  }
  const excl = bp.exc.length
    ? `\n\nThat does not include the ${bp.exc.map(e => e.split(' — ')[0].toLowerCase()).join(' or the ')}. We need to see ${bp.exc.length > 1 ? 'those' : 'that'} on site before we can put a number on ${bp.exc.length > 1 ? 'them' : 'it'}.`
    : '';
  return { headline: `Based on what you have told us, the ${scope} usually lands between $${bp.incLo.toLocaleString()} and $${bp.incHi.toLocaleString()}.`,
    body: `That is including GST, at Essential finishes on the low side and Luxe on the high side.${excl}\n\nIt is a ballpark from your answers, subject to the site visit, final measurements and which finishes you choose. Does that sound about right for you?` };
}

// The fork after the ballpark. "Yes, that works" and "lower than I expected" go on to book a
// Friday. Everything else stops the run short of booking: the client is thanked and told we
// will be in touch, and the lead stays OPEN, due today, with the reaction on the card — the
// decision to proceed or close is the rep's, never the tool's. (It used to close the lead as
// declined here; enquiries were disappearing from the board before anyone had looked.)
// A decline on access or a run with too little to price skips the reaction and goes
// straight to booking.
const FIT_REACTIONS = ['works', 'low'];
function isFit(reaction, bp) {
  if (bp && (bp.decline || bp.tooUnknown)) return true;
  if (isSmall(bp)) return false;
  return !reaction || FIT_REACTIONS.includes(reaction);
}

// ---- size tier of an online ballpark ---------------------------------------------------
// small    : the HIGH end of the range is under close_small_under (Settings, default $10,000),
//            the same rule the close-out button uses. Polite "not the right fit", no phone
//            screen, no Friday booking.
// priority : the middle of the range is est_priority_from (default $25,000) or more.
// standard : everything else with a number (the $10k to $25k work we still want).
// unknown  : access decline or too little known to price; it carries no size signal.
// value    : the middle of the range, sent to Google Ads as the conversion value.
function smallUnder() { return n('close_small_under', 10000); }
function isSmall(bp) { return !!(bp && !bp.decline && !bp.tooUnknown && bp.incHi && bp.incHi < smallUnder()); }
function tierOf(bp) {
  if (!bp || bp.decline || bp.tooUnknown || !bp.incHi) return { tier: 'unknown', value: 0 };
  const value = Math.round(((bp.incLo || bp.incHi) + bp.incHi) / 2);
  if (isSmall(bp)) return { tier: 'small', value };
  return { tier: value >= n('est_priority_from', 25000) ? 'priority' : 'standard', value };
}
const SMALL_TEXT = 'Thank you for taking the time to fill in the estimator and for the detail you put into it. From what you have told us, this is a smaller project than our crews and setup are built around, so we are not the right fit for it.';
const SMALL_HELP = 'We would rather say so now than have you waiting on a quote that would not serve you well. If it helps, reply to our email and we are glad to point you towards a landscaper better matched to the job.';
const REACT_LABEL = { works: 'that works', high: 'higher than expected', low: 'lower than expected', cheaper: 'wants it cheaper', nocommit: 'not sure yet', 'definite-no': 'out of budget' };
const NOT_FIT_REACTIONS = Object.keys(REACT_LABEL).filter(k => !FIT_REACTIONS.includes(k));
const NOT_FIT_TEXT = 'Thank you for taking the time to fill in the estimator — we have noted your answer. We will look over what you have told us and be in touch within a business day to talk it through.';
const NOT_FIT_HELP = 'If anything changes in the meantime, or you would like some advice on the project, just reply to our email and we will take it from there.';
function applyReaction(l, v) {
  const a = answersOf(l); const bp = CS.ballpark(a.current || {});
  const fit = isFit(v, bp);
  if (!fit && !['Won', 'Lost'].includes(l.status)) {
    // Keep it in front of the rep: due today, back at the estimate step if still qualifying.
    const { phaseOf } = require('./leadTemplates');
    const today = require('./refs').sydneyParts().ymd;
    if (phaseOf(l.stage || 'call1') <= 2) db.prepare("UPDATE leads SET stage='estimatedone', next_followup=?, updated_at=datetime('now') WHERE id=?").run(today, l.id);
    else db.prepare("UPDATE leads SET next_followup=COALESCE(next_followup, ?), updated_at=datetime('now') WHERE id=?").run(today, l.id);
  }
  return { fit, label: REACT_LABEL[v] || v, NOT_FIT_TEXT, NOT_FIT_HELP };
}
const reactionLabel = v => REACT_LABEL[v] || v || null;

// The ballpark email: the same words, sent once per reaction, logged on the lead.
async function sendBallparkEmail(l, bp, a, version) {
  if (!canInvite(l)) return { ok: false };
  const f = first(l), t = clientText(bp, a), sample = sampleQuoteLink(), link = estimatorLink(l);
  const phone = settingGet('company_phone') || '0414 147 008';
  const incRows = (bp.inc || []).filter(i => !/Establishment/.test(i.name)).map(i => `<tr><td style="padding:5px 0;border-bottom:1px solid #E4E7EC;">✓ ${esc(i.name)}</td><td style="padding:5px 0;border-bottom:1px solid #E4E7EC;text-align:right;color:#5A6068;">${esc(i.qty)}</td></tr>`).join('');
  const surRows = (bp.sur || []).map(s => `<tr><td style="padding:5px 0;border-bottom:1px solid #E4E7EC;">✓ ${esc(s.name.replace(/ — /g, ', '))}</td><td style="padding:5px 0;border-bottom:1px solid #E4E7EC;text-align:right;color:#5A6068;">allowed for</td></tr>`).join('');
  const excRows = (bp.exc || []).map(e => `<tr><td style="padding:5px 0;border-bottom:1px solid #E4E7EC;color:#8A8A8A;">— ${esc(e.split(' — ')[0])}</td><td style="padding:5px 0;border-bottom:1px solid #E4E7EC;text-align:right;color:#8A8A8A;">${esc(e.split(' — ')[1] || 'checked on site')}</td></tr>`).join('');
  const range = (!bp.decline && !bp.tooUnknown)
    ? `<div style="background:#0B1220;color:#fff;border-radius:12px;padding:18px 20px;margin:0 0 16px;"><div style="font-size:10px;letter-spacing:2px;text-transform:uppercase;color:#9fb3e8;font-weight:800;">Your ballpark</div>
       <div style="font-size:28px;font-weight:800;margin:4px 0 2px;">$${bp.incLo.toLocaleString()} <span style="color:#7FA3FF;">to</span> $${bp.incHi.toLocaleString()}</div><div style="font-size:12px;color:#c9d3ee;">Including GST. Essential finishes to Luxe finishes.</div></div>` : '';
  const fit = isFit(a.priceReaction, bp);
  const next = fit
    ? `<p style="margin:0 0 14px;"><b>What happens next.</b> A site visit on a Friday, then an itemised quote within 48 hours of it. ${sample ? `<a href="${esc(sample)}" style="color:#1E5BFF;font-weight:700;">Here is a sample quote</a> from another job so you know what to expect.` : ''}</p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 18px;"><tr><td style="border-radius:999px;background:#1E5BFF;">
      <a href="${esc(link)}" style="display:inline-block;padding:13px 26px;color:#fff;text-decoration:none;font-weight:800;font-size:12px;letter-spacing:1px;text-transform:uppercase;">Back to your estimate</a></td></tr></table>`
    : isSmall(bp)
      ? `<p style="margin:0 0 14px;">${esc(SMALL_HELP)} <a href="mailto:enquiry@estatelandscapers.com.au" style="color:#1E5BFF;font-weight:700;">enquiry@estatelandscapers.com.au</a></p>`
      : `<p style="margin:0 0 14px;">${esc(NOT_FIT_TEXT)}</p>
    <p style="margin:0 0 14px;">${esc(NOT_FIT_HELP)} <a href="mailto:enquiry@estatelandscapers.com.au" style="color:#1E5BFF;font-weight:700;">enquiry@estatelandscapers.com.au</a></p>`;
  const html = shell(`
    <p style="margin:0 0 14px;">Hi ${esc(f)},</p>
    <p style="margin:0 0 14px;">Thanks for completing your online estimate. Here is a copy of what you saw, so you have it in writing.</p>
    ${range}
    <p style="margin:0 0 14px;font-weight:700;">${esc(t.headline)}</p>
    ${t.body.split('\n\n').map(p => `<p style="margin:0 0 12px;">${esc(p)}</p>`).join('')}
    ${incRows || excRows ? `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;font-size:13px;margin:6px 0 16px;">${incRows}${surRows}${excRows}</table>` : ''}
    ${next}
    <p style="margin:0;font-size:13px;color:#5A6068;">${fit ? `Your code ${esc(l.est_code)} keeps working until ${esc(String(l.est_code_expires).slice(0, 10))}, so you can change answers or book a Friday any time. ` : ''}Questions? Call ${esc(phone)}.</p>
    <p style="margin:18px 0 0;">Estate Landscapers<br><span style="color:#888;font-size:12px;">Licensed Landscapers · LIC 487076C</span></p>`);
  const subject = bp.decline ? 'Your landscaping estimate: a note about access' : bp.tooUnknown ? 'Your landscaping estimate: next step is the site visit' : `Your landscaping ballpark: $${bp.incLo.toLocaleString()} to $${bp.incHi.toLocaleString()}`;
  const text = `${t.headline}\n\n${t.body}` + (bp.inc && bp.inc.length ? '\n\nIncluded: ' + bp.inc.filter(i => !/Establishment/.test(i.name)).map(i => `${i.name} (${i.qty})`).join('; ') : '') + (bp.exc.length ? '\nTo check on site: ' + bp.exc.join('; ') : '') + (fit ? (sample ? `\n\nSample quote: ${sample}` : '') : `\n\n${isSmall(bp) ? SMALL_HELP : NOT_FIT_TEXT + ' ' + NOT_FIT_HELP}`);
  let outcome = 'sent', err = null;
  const msgId = newId();
  try { const r = await sendMail({ to: l.email, subject, html, track: msgId }); if (r && r.skipped) { outcome = 'failed'; err = r.reason; } } catch (e) { outcome = 'failed'; err = e.message; }
  db.prepare(`INSERT INTO lead_messages (id,lead_id,channel,stage,subject,body,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(msgId, l.id, 'email', 'estimatedone', subject, text, 'auto', outcome, `Ballpark email after online estimate (version ${version})${err ? ' · NOT SENT: ' + err : ''}`);
  const a2 = answersOf(db.prepare('SELECT est_answers FROM leads WHERE id=?').get(l.id));
  if (a2.versions[version - 1]) { a2.versions[version - 1].emailed = outcome === 'sent'; db.prepare('UPDATE leads SET est_answers=? WHERE id=?').run(JSON.stringify(a2), l.id); }
  return { ok: outcome === 'sent', error: err };
}

// ---- Friday booking: AM or PM, real rows in site_visits --------------------------------------
const HALF = { AM: { time: '9:00am', slots: ['7:30am', '9:00am', '10:30am'] }, PM: { time: '1:30pm', slots: ['12:00pm', '1:30pm', '3:00pm'] } };
// Dates in Sydney time, whatever the server's clock says. The call script's nextFridays()
// uses the server's UTC date, which is a day behind Sydney every evening.
function nextFridaysSydney(count = 3) {
  const out = []; const d = new Date();
  for (let i = 1; out.length < count && i < 40; i++) {
    const t = new Date(d.getTime() + i * 864e5);
    const p = new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Sydney', weekday: 'long', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(t).reduce((a, x) => (a[x.type] = x.value, a), {});
    if (p.weekday !== 'Friday') continue;
    const iso = `${p.year}-${p.month}-${p.day}`;
    if (out.some(o => o.iso === iso)) continue;
    out.push({ iso, label: new Date(iso + 'T12:00:00').toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long' }) });
  }
  return out;
}
function fridaySlots() {
  const cap = n('est_slots_per_half', 2);
  return nextFridaysSydney(3).map(f => {
    // A visit counts toward the half the client asked for; one with no preference counts toward neither.
    const taken = db.prepare("SELECT visit_time, pref FROM site_visits WHERE visit_date=? AND status='booked'").all(f.iso)
      .map(r => r.pref || (HALF.AM.slots.includes(String(r.visit_time || '').toLowerCase()) ? 'AM' : HALF.PM.slots.includes(String(r.visit_time || '').toLowerCase()) ? 'PM' : ''));
    const count = h => taken.filter(t => t === h).length;
    return { date: f.iso, label: f.label, am: count('AM') < cap, pm: count('PM') < cap };
  });
}
function book(l, date, half, by = 'client') {
  const h = HALF[String(half || '').toUpperCase()];
  const ok = fridaySlots().find(s => s.date === date);
  if (!h || !ok) return { ok: false, error: 'That date is not available.' };
  if (!(half.toUpperCase() === 'AM' ? ok.am : ok.pm)) return { ok: false, error: 'That half of the day is now full. Pick another.' };
  const existing = db.prepare("SELECT id FROM site_visits WHERE lead_id=? AND status='booked'").get(l.id);
  // The half of the day is the client's preference, not a time: the arrival window is set
  // when the route is locked in the day before.
  if (existing) db.prepare("UPDATE site_visits SET visit_date=?, visit_time='', pref=?, win_from=NULL, win_to=NULL, win_sent_at=NULL, note=?, updated_at=datetime('now') WHERE id=?").run(date, half.toUpperCase(), 'Booked online via the estimator', existing.id);
  else db.prepare("INSERT INTO site_visits (id,lead_id,quote_id,visit_date,visit_time,pref,note,booked_by) VALUES (?,?,?,?,'',?,?,?)")
    .run(newId(), l.id, l.quote_id || null, date, half.toUpperCase(), 'Booked online via the estimator', by);
  db.prepare("UPDATE leads SET stage='visitbooked', status=CASE WHEN status IN ('Won','Lost') THEN status ELSE 'Contacted' END, next_followup=?, est_status='booked', updated_at=datetime('now') WHERE id=?").run(date, l.id);
  const nice = new Date(date + 'T12:00:00').toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long' });
  db.prepare(`INSERT INTO lead_messages (id,lead_id,channel,stage,subject,body,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(newId(), l.id, 'note', 'visitbooked', null, null, 'client', 'logged', `Site visit booked online: ${nice}, ${half.toUpperCase()}`);
  try { require('./push').notify({ title: `Site visit booked online: ${l.name}`, body: `${nice} ${half.toUpperCase()} · ${l.suburb || l.address || ''}`, url: '/admin/?lead=' + l.id, tag: 'visit-' + l.id }).catch(() => {}); } catch (e) {}
  return { ok: true, date, half: half.toUpperCase(), label: nice };
}
async function sendBookingEmail(l, bk) {
  if (!canInvite(l)) return;
  const f = first(l), phone = settingGet('company_phone') || '0414 147 008';
  const when = `${bk.label}, ${bk.half === 'AM' ? 'morning' : 'afternoon'}`;
  const html = shell(`<p style="margin:0 0 14px;">Hi ${esc(f)},</p>
    <p style="margin:0 0 14px;">Thank you, your site visit request is in for <b>${esc(when)}</b>.</p>
    <p style="margin:0 0 14px;">We have noted your preference and will do our best to fit it in. We plan the route the day before, once all the visits for that day are in, so you will get your arrival window by email and text that afternoon.</p>
    <p style="margin:0 0 14px;">On the day we measure up, check the access and falls, and photograph the site. Your itemised quote follows within 48 hours.</p>
    <p style="margin:0;font-size:13px;color:#5A6068;">Need to change it? Reply to this email or call ${esc(phone)}.</p>
    <p style="margin:18px 0 0;">Estate Landscapers<br><span style="color:#888;font-size:12px;">Licensed Landscapers · LIC 487076C</span></p>`);
  const subject = `Site visit request: ${when}`;
  let outcome = 'sent', err = null;
  const msgId = newId();
  try { const r = await sendMail({ to: l.email, subject, html, track: msgId }); if (r && r.skipped) { outcome = 'failed'; err = r.reason; } } catch (e) { outcome = 'failed'; err = e.message; }
  db.prepare(`INSERT INTO lead_messages (id,lead_id,channel,stage,subject,body,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(msgId, l.id, 'email', 'visitbooked', subject, `Site visit request received for ${when}. We will confirm the day before with an ETA.`, 'auto', outcome, err ? 'NOT SENT: ' + err : null);
}

// ---- tracking: events → sessions → signal -----------------------------------------------------
const GAP = 30 * 60e3;
function logEvent(leadId, visitorKey, type, payload) {
  db.prepare('INSERT INTO estimate_events (id,lead_id,visitor_key,event_type,payload) VALUES (?,?,?,?,?)')
    .run(newId(), leadId, visitorKey || 'unknown', String(type).slice(0, 40), JSON.stringify(payload || {}).slice(0, 4000));
}
function sessionsFor(leadId) {
  const rows = db.prepare('SELECT * FROM estimate_events WHERE lead_id=? ORDER BY created_at ASC').all(leadId);
  const by = {};
  rows.forEach(r => {
    let p = {}; try { p = JSON.parse(r.payload || '{}'); } catch (e) {}
    const list = by[r.visitor_key] || (by[r.visitor_key] = []);
    let s = list[list.length - 1];
    if (!s || ms(r.created_at) - ms(s.ended_at) > GAP) {
      s = { visitor_key: r.visitor_key, started_at: r.created_at, ended_at: r.created_at, active_seconds: 0, screens: {}, answers: 0, unknowns: [], reached_ballpark: false, toggles: 0, booked: false, reaction: null, uploads: 0, events: 0, furthest: '' };
      list.push(s);
    }
    s.ended_at = r.created_at; s.events++;
    switch (r.event_type) {
      case 'heartbeat': s.active_seconds += Number(p.seconds) || 0; Object.entries(p.screens || {}).forEach(([k, v]) => s.screens[k] = (s.screens[k] || 0) + (Number(v) || 0)); break;
      case 'answer': s.answers++; if (p.step) s.furthest = p.step; break;
      case 'unknown': if (p.step && !s.unknowns.includes(p.step)) s.unknowns.push(p.step); break;
      case 'ballpark': s.reached_ballpark = true; s.furthest = 'ballpark'; break;
      case 'tier': s.toggles++; break;
      case 'booked': s.booked = true; s.furthest = 'booked'; break;
      case 'reaction': s.reaction = p.v || null; break;
      case 'upload': s.uploads += Number(p.count) || 0; break;
    }
  });
  const all = [].concat(...Object.values(by));
  all.forEach(s => { const m = visitorMeta(s.visitor_key); s.device = m.device; s.city = m.city; });
  return all.sort((a, b) => ms(b.started_at) - ms(a.started_at));
}
function visitorMeta(k) {
  const r = db.prepare('SELECT device, city FROM visitor_geo WHERE visitor_key=?').get(k) || {};
  return { device: r.device || '', city: r.city || '' };
}
// Rules (all in Settings):
//   hot    booked a Friday; or reached the ballpark and compared tiers est_hot_toggles+ times;
//          or est_hot_sessions+ sessions inside est_hot_window_h
//   warm   reached the ballpark; or answered est_warm_answer_pct % of the questions with
//          est_warm_active_sec+ seconds in one session
//   cold   everything else; "out of budget" reaction is cold whatever else happened
//   hot fades to warm after est_hot_fade_days without a session; warm to cold after est_warm_fade_days
function signalFor(l, sessions) {
  if (!sessions.length) {
    // No session yet: the email opens are the only behaviour there is. Opened several times
    // without using the code is interest worth a call; never opened is the honest "unopened".
    if (l.est_status === 'noemail') return { signal: 'unopened', why: 'no email to send a code to' };
    if (!l.est_invited_at) return { signal: 'unopened', why: pending(l.id) ? 'code email scheduled' : 'not invited' };
    const em = introEmailStatus(l);
    const win = n('est_hot_window_h', 48) * 3600e3;
    const recentOpens = em.lastOpen && (Date.now() - ms(em.lastOpen) <= win);
    if (em.opens >= n('est_warm_email_opens', 3) && recentOpens) return { signal: 'warm', why: `opened the code email ${em.opens}×, code not used yet` };
    if (em.opens) return { signal: 'cold', why: `opened the code email ${em.opens}×, code not used` };
    const sinceSent = em.lastSentAt ? Date.now() - ms(em.lastSentAt) : 0;
    return { signal: 'unopened', why: sinceSent > 864e5 ? `code email not opened in ${Math.floor(sinceSent / 864e5)} d` : 'code email sent, not opened yet' };
  }
  const now = Date.now(), last = ms(sessions[0].started_at), since = now - last;
  const a = answersOf(l), ac = answeredCount(a.current || {});
  const pct = ac.total ? Math.round(100 * ac.answered / ac.total) : 0;
  const reaction = (a.current || {}).priceReaction;
  if (reaction === 'definite-no') return { signal: 'cold', why: 'said the ballpark is out of budget — your call' };
  const said = NOT_FIT_REACTIONS.includes(reaction) ? `said "${REACT_LABEL[reaction]}" — your call` : '';
  const inWin = sessions.filter(s => now - ms(s.started_at) <= n('est_hot_window_h', 48) * 3600e3);
  const reached = sessions.some(s => s.reached_ballpark) || !!a.completedAt;
  const toggles = sessions.reduce((t, s) => t + s.toggles, 0);
  let hot = false, why = '';
  if (sessions.some(s => s.booked) || l.est_status === 'booked') { hot = true; why = 'booked a Friday site visit'; }
  else if (reached && toggles >= n('est_hot_toggles', 2)) { hot = true; why = `reached the ballpark, compared tiers ${toggles}×`; }
  else if (inWin.length >= n('est_hot_sessions', 2)) { hot = true; why = `${inWin.length} sessions in ${n('est_hot_window_h', 48)} h`; }
  if (hot && since > n('est_hot_fade_days', 3) * 864e5 && !sessions.some(s => s.booked)) { hot = false; why = `was hot, no session for ${Math.floor(since / 864e5)} d`; }
  if (hot) return { signal: 'hot', why: said ? said + ' · ' + why : why };
  let warm = false;
  if (reached) { warm = true; why = why || 'reached the ballpark, did not book'; }
  else if (sessions.some(s => s.active_seconds >= n('est_warm_active_sec', 60)) && pct >= n('est_warm_answer_pct', 60)) { warm = true; why = why || `answered ${pct}% of the questions`; }
  if (warm && since > n('est_warm_fade_days', 7) * 864e5) { warm = false; why = `was warm, last session ${Math.floor(since / 864e5)} d ago`; }
  if (warm) return { signal: 'warm', why: said ? said + ' · ' + why : why };
  return { signal: 'cold', why: why || (since > 864e5 ? `last session ${Math.floor(since / 864e5)} d ago, ${pct}% answered` : `started, ${pct}% answered`) };
}
const fmt = LA.fmt;
const SCREEN = { gate: 'code entry', address: 'address', property: 'property', builder: 'builder', handover: 'handover', start: 'start', plans: 'drawings', existing: 'to remove', scope: 'scope', area: 'part of block', sizes: 'sizes', access: 'access', steps: 'steps', fall: 'fall', vehicle: 'vehicle', services: 'services', timing: 'timing', driver: 'driver', quotes: 'other quotes', decision: 'decision', review: 'review', ballpark: 'ballpark', reaction: 'reaction', book: 'booking', files: 'uploads', done: 'done' };
function describe(s) {
  const bits = [];
  const top = Object.entries(s.screens).sort((a, b) => b[1] - a[1])[0];
  if (s.booked) bits.push('BOOKED a Friday');
  else if (s.reached_ballpark) bits.push('reached the ballpark');
  else if (s.furthest) bits.push('got to ' + (SCREEN[s.furthest] || s.furthest));
  else bits.push('entered the code, left');
  if (s.answers) bits.push(`${s.answers} answers`);
  if (s.toggles) bits.push(`compared tiers ${s.toggles}×`);
  if (s.reaction) bits.push('reaction: ' + s.reaction);
  if (s.unknowns.length) bits.push(`not sure on ${s.unknowns.map(u => SCREEN[u] || u).join(', ')}`);
  if (top && top[1] >= 20) bits.push(`longest on ${SCREEN[top[0]] || top[0]} (${fmt(top[1])})`);
  if (s.uploads) bits.push(`${s.uploads} file${s.uploads > 1 ? 's' : ''} uploaded`);
  return bits.join(' · ');
}

// Everything the lead card needs, in one object.
function summary(l) {
  const sessions = sessionsFor(l.id);
  const sig = signalFor(l, sessions);
  const a = answersOf(l);
  const ac = answeredCount(a.current || {});
  const live = !!(l.est_code && l.est_code_expires && ms(l.est_code_expires) > Date.now());
  const last = a.versions[a.versions.length - 1];
  return {
    enabled: enabled(),
    email: introEmailStatus(l),
    invited: !!l.est_invited_at, invitedAt: l.est_invited_at || null, canInvite: canInvite(l),
    code: l.est_code || null, expires: l.est_code_expires || null, live, status: l.est_status || null,
    signal: sig.signal, why: sig.why, nudge: nudgeState(l),
    sessions: sessions.map(s => ({ startedAt: s.started_at, activeLabel: fmt(s.active_seconds), device: s.device, city: s.city, summary: describe(s) })),
    opens: sessions.length, activeLabel: fmt(sessions.reduce((t, s) => t + s.active_seconds, 0)),
    lastSession: sessions.length ? sessions[0].started_at : null,
    answered: ac.answered, total: ac.total, versions: a.versions.length,
    changed: last ? last.changed || [] : [], lastCompletedAt: a.lastCompletedAt || null,
    ballpark: last ? last.ballpark : null, reaction: (a.current || {}).priceReaction || null,
    notes: (a.current || {}).notes || '',
    history: a.versions.map((v, i) => ({ n: i + 1, at: v.at, changed: v.changed || [], ballpark: v.ballpark, emailed: !!v.emailed })),
  };
}
// Compact form for the pipeline board chip.
function quick(l) {
  if (!l.est_invited_at && !l.est_status && !pending(l.id)) return null;
  const sessions = sessionsFor(l.id);
  const sig = signalFor(l, sessions);
  // A not-fit answer to the ballpark is always on the card, whatever the signal: the
  // lead is waiting on the rep's decision.
  const reaction = (answersOf(l).current || {}).priceReaction;
  const said = NOT_FIT_REACTIONS.includes(reaction) && !/said "/.test(sig.why || '') && !/out of budget/.test(sig.why || '') ? `said "${REACT_LABEL[reaction]}" — your call` : '';
  return { signal: sig.signal, why: said ? (sig.why ? said + ' · ' + sig.why : said) : sig.why, opens: sessions.length, lastSession: sessions.length ? sessions[0].started_at : null, status: l.est_status || null, reaction: reaction || null };
}

// Last N days: how many code emails went out, were opened, led to a code being used, a
// ballpark, a booking. The honest read of whether the email approach is working.
function funnel(days = 30) {
  const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 19).replace('T', ' ');
  const leads = db.prepare("SELECT id FROM leads WHERE est_invited_at >= ?").all(since).map(r => r.id);
  if (!leads.length) return { days, invited: 0, opened: 0, used: 0, ballpark: 0, booked: 0, notFit: 0, pending: 0 };
  const q = leads.map(() => '?').join(',');
  const opened = db.prepare(`SELECT COUNT(DISTINCT lead_id) n FROM email_opens WHERE lead_id IN (${q}) AND message_id IN (SELECT id FROM lead_messages WHERE stage='estinvite')`).get(...leads).n;
  const used = db.prepare(`SELECT COUNT(DISTINCT lead_id) n FROM estimate_events WHERE lead_id IN (${q}) AND event_type='auth'`).get(...leads).n;
  const ballpark = db.prepare(`SELECT COUNT(DISTINCT lead_id) n FROM estimate_events WHERE lead_id IN (${q}) AND event_type='ballpark'`).get(...leads).n;
  const booked = db.prepare(`SELECT COUNT(DISTINCT lead_id) n FROM estimate_events WHERE lead_id IN (${q}) AND event_type='booked'`).get(...leads).n;
  const notFit = db.prepare(`SELECT * FROM leads WHERE id IN (${q})`).all(...leads).filter(l => NOT_FIT_REACTIONS.includes((answersOf(l).current || {}).priceReaction)).length;
  const pendingN = db.prepare("SELECT COUNT(*) n FROM scheduled_emails WHERE kind='invite' AND sent_at IS NULL AND cancelled_at IS NULL").get().n;
  const cancelled = db.prepare("SELECT COUNT(*) n FROM scheduled_emails WHERE kind='invite' AND cancelled_at IS NOT NULL AND created_at >= ?").get(since).n;
  return { days, invited: leads.length, opened, used, ballpark, booked, notFit, pending: pendingN, cancelled };
}

module.exports = { nudgeState, nudgeMessage, sendNudge, runNudges, reactionLabel, NOT_FIT_REACTIONS, funnel, schedule, pending, cancelPending, runScheduler, startScheduler, recordOpen, opensFor, introEmailStatus, isFit, isSmall, tierOf, applyReaction, sampleStatus, toolBase, NOT_FIT_TEXT, NOT_FIT_HELP, enabled, autoInvite, nextFridaysSydney, seedDefaults, DEFAULTS, onlineSteps, sizesFor, applicable, answeredCount, FALL_SCALE,
  invite, canInvite, introEmail, verify, byToken, answersOf, prefillFrom, saveAnswers, complete, clientText, sendBallparkEmail,
  fridaySlots, book, sendBookingEmail, logEvent, sessionsFor, signalFor, summary, quick, estimatorLink, sampleQuoteLink };
