// v66: one place that keeps the lead History honest about email.
//   - every quote email (first send, resend, revision) is written to the lead History
//   - a failed or bounced email is shown as failed, with the reason
//   - a hard bounce on a quote email moves the lead back to the step it was on
//   - a quote marked sent with no email row in the lead History is reported (gaps)
const crypto = require('crypto');
const { db, settingGet, settingSet } = require('../db');
const { newId } = require('./ids');

const INS = `INSERT INTO lead_messages (id,lead_id,channel,stage,subject,body,sent_by,outcome,note,quote_id,fail_reason,prev_stage,prev_status,prev_followup,backfilled,created_at)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,COALESCE(?, datetime('now')))`;

// The lead a quote belongs to. The link is normally on the quote; older ones only on the lead.
function leadForQuote(q) {
  if (!q) return null;
  if (q.lead_id) { const l = db.prepare('SELECT * FROM leads WHERE id=?').get(q.lead_id); if (l) return l; }
  return db.prepare('SELECT * FROM leads WHERE quote_id=? LIMIT 1').get(q.id)
    || db.prepare('SELECT l.* FROM leads l JOIN quotes x ON x.id=l.quote_id WHERE x.parent_number=? LIMIT 1').get(q.parent_number) || null;
}

// One History row for any email. `lead` may be null (a quote with no lead): the row is still
// kept, against the quote, so opens and bounces have something to land on.
function logEmail({ id, lead, quoteId, stage, subject, body, by, ok, reason, note, prev, backfilled, at }) {
  const mid = id || newId();
  db.prepare(INS).run(mid, lead ? lead.id : null, 'email', stage || (lead && lead.stage) || null, subject || null, body || null, by || 'auto',
    ok ? 'sent' : 'failed', (note || '') + (ok ? '' : `${note ? ' · ' : ''}NOT SENT: ${reason || 'unknown reason'}`), quoteId || null, ok ? null : (reason || 'unknown reason'),
    prev ? prev.stage || null : null, prev ? prev.status || null : null, prev ? prev.followup || null : null, backfilled ? 1 : 0, at || null);
  return mid;
}

// ---- quotes marked sent with no email row in the lead History ---------------------------------
const GAP_SQL = `SELECT q.* FROM quotes q WHERE q.sent_at IS NOT NULL AND COALESCE(q.is_sample,0)=0
  AND NOT EXISTS (SELECT 1 FROM lead_messages m WHERE m.quote_id=q.id AND m.channel='email')`;
function gaps() {
  return db.prepare(GAP_SQL + ' ORDER BY q.sent_at DESC').all().map(q => ({ q, lead: leadForQuote(q) })).filter(x => x.lead);
}
function gapForQuote(q) {
  if (!q || !q.sent_at || q.is_sample) return false;
  if (db.prepare("SELECT 1 FROM lead_messages WHERE quote_id=? AND channel='email' LIMIT 1").get(q.id)) return false;
  return !!leadForQuote(q);
}
function gapsForLead(leadId) { return gaps().filter(x => x.lead.id === leadId).map(x => ({ quoteId: x.q.id, quoteNumber: x.q.quote_number, sentAt: x.q.sent_at })); }

// Write the missing row from the quote's own sent record. The email itself carried no tracking
// image, so opens cannot be shown for it.
function fillGap(q, why) {
  const lead = leadForQuote(q); if (!lead || !gapForQuote(q)) return null;
  const n = q.send_count || 1;
  return logEmail({ lead, quoteId: q.id, stage: 'quotesent', subject: q.sent_subject || `Quote ${q.quote_number} — Estate Landscapers`, body: q.sent_message || '',
    by: q.sent_by || '', ok: true, backfilled: true, at: q.sent_at,
    note: `Quote ${q.quote_number} emailed to ${q.sent_to || 'the client'}${n > 1 ? ` (sent ${n} times; this is the latest)` : ''} · ${why || 'added afterwards from the quote\'s sent record'}; opens were not tracked for this email` });
}
// Runs once after the v66 release. Later gaps are flagged on screen instead, never filled silently.
function backfillOnce() {
  if (settingGet('v66_history_backfill')) return null;
  const list = gaps(); let n = 0; const nums = [];
  list.forEach(x => { try { if (fillGap(x.q)) { n++; nums.push(x.q.quote_number); } } catch (e) { console.error('[history] backfill', x.q.quote_number, e.message); } });
  const noLead = db.prepare(GAP_SQL).all().length;      // what is left has no lead to write to
  settingSet('v66_history_backfill', JSON.stringify({ at: new Date().toISOString(), filled: n, noLead, quotes: nums.slice(0, 200) }));
  console.log(`[history] backfill: ${n} quote email(s) added to lead History${nums.length ? ' (' + nums.join(', ') + ')' : ''}; ${noLead} sent quote(s) have no lead to write to`);
  return { filled: n, noLead };
}

// ---- bounce reports from ZeptoMail ---------------------------------------------------------------
function hookKey() {
  let k = settingGet('mail_hook_key');
  if (!k || String(k).length < 24) { k = crypto.randomBytes(24).toString('hex'); settingSet('mail_hook_key', k); }
  return k;
}
const arr = v => (v == null ? [] : Array.isArray(v) ? v : [v]);
const first = v => arr(v)[0];
// ZeptoMail's samples differ on what is a list and what is a single object, so read both.
function parseEvents(p) {
  const out = [];
  const names = arr(p && p.event_name).map(s => String(s || '').toLowerCase().replace(/[\s_]/g, ''));
  arr(p && p.event_message).forEach((em, i) => {
    if (!em || typeof em !== 'object') return;
    const info = em.email_info || {};
    arr(em.event_data).forEach(ed => {
      const kind = String((ed && ed.object) || names[i] || names[0] || '').toLowerCase().replace(/[\s_]/g, '');
      const details = arr(ed && ed.details);
      (details.length ? details : [{}]).forEach(d => {
        const toList = arr(info.to).flatMap(t => arr(t && t.email_address)).map(a => a && a.address).filter(Boolean);
        out.push({ kind, ref: info.client_reference || '', subject: info.subject || '',
          recipient: String(d.bounced_recipient || toList[0] || '').toLowerCase(),
          reason: [d.reason, d.diagnostic_message].filter(Boolean).join(': ').slice(0, 300), at: d.time || info.processed_time || '' });
      });
    });
  });
  if (!out.length && names.length) out.push({ kind: names[0], ref: '', subject: '', recipient: '', reason: '', at: '' });
  return out;
}
const todaySydney = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney' }).format(new Date());

function applyBounce(ev) {
  const hard = ev.kind === 'hardbounce';
  let m = ev.ref ? db.prepare("SELECT * FROM lead_messages WHERE id=? AND channel='email'").get(ev.ref) : null;
  if (!m && ev.recipient) {
    // No reference on the report: the latest email to that address, preferring the same subject.
    const s = db.prepare("SELECT track FROM mail_sent WHERE to_addr=? AND created_at > datetime('now','-7 days') ORDER BY (subject=?) DESC, created_at DESC, rowid DESC LIMIT 1").get(ev.recipient, ev.subject || '');
    if (s) m = db.prepare("SELECT * FROM lead_messages WHERE id=? AND channel='email'").get(s.track);
  }
  const reason = (hard ? 'Bounced' : 'Delayed (soft bounce, ZeptoMail may retry)') + (ev.reason ? ': ' + ev.reason : '');
  db.prepare('INSERT INTO mail_events (id,kind,ref,recipient,subject,reason,message_id) VALUES (?,?,?,?,?,?,?)').run(newId(), ev.kind, ev.ref || null, ev.recipient || null, ev.subject || null, ev.reason || null, m ? m.id : null);
  const push = (title, body, leadId) => { try { require('./push').notify({ title, body, url: leadId ? '/admin/?lead=' + leadId : '/admin/', tag: 'mail-bounce' }).catch(() => {}); } catch (e) {} };
  if (!m) { push(hard ? 'An email bounced' : 'An email was delayed', `${ev.recipient || 'A recipient'}: ${ev.subject || ''} ${ev.reason || ''}`.trim()); return { matched: false }; }
  if (m.bounce_kind === 'hardbounce') return { matched: true, repeat: true };       // already dealt with
  if (hard) db.prepare("UPDATE lead_messages SET outcome='failed', fail_reason=?, bounce_kind=? WHERE id=?").run(reason, ev.kind, m.id);
  else db.prepare('UPDATE lead_messages SET fail_reason=?, bounce_kind=? WHERE id=?').run(reason, ev.kind, m.id);
  const lead = m.lead_id ? db.prepare('SELECT * FROM leads WHERE id=?').get(m.lead_id) : null;
  let moved = null;
  if (hard && m.quote_id) {
    db.prepare('UPDATE quotes SET send_fail=? WHERE id=?').run(reason, m.quote_id);
    // Back to the step it was on, unless a later quote email went through or the lead has moved on.
    const later = lead && db.prepare("SELECT 1 FROM lead_messages WHERE lead_id=? AND channel='email' AND quote_id IS NOT NULL AND outcome='sent' AND created_at > ? LIMIT 1").get(lead.id, m.created_at);
    if (lead && lead.stage === 'quotesent' && m.prev_stage && m.prev_stage !== 'quotesent' && !later) {
      db.prepare("UPDATE leads SET stage=?, status=COALESCE(?, status), next_followup=?, updated_at=datetime('now') WHERE id=?").run(m.prev_stage, m.prev_status, todaySydney(), lead.id);
      moved = m.prev_stage;
    }
  }
  if (lead) {
    db.prepare('INSERT INTO lead_messages (id,lead_id,channel,stage,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?)').run(newId(), lead.id, 'note', moved || lead.stage || null, 'auto', 'logged',
      `Email ${hard ? 'BOUNCED' : 'delayed'}: "${m.subject || ''}" did not reach the client. ${reason}.${moved ? ' Lead moved back from Quote sent; follow up today.' : hard && m.quote_id && lead.stage === 'quotesent' ? ' Lead left in Quote sent (a later quote email went through, or its earlier step is not on record).' : ''}`);
  }
  push(hard ? 'Email bounced' : 'Email delayed', `${lead ? lead.name + ': ' : ''}${m.subject || ''}. ${reason}`, lead && lead.id);
  console.log(`[mail] ${ev.kind} for message ${m.id}${lead ? ' (lead ' + (lead.enquiry_ref || lead.id) + ')' : ''}: ${reason}${moved ? ' -> lead back to ' + moved : ''}`);
  return { matched: true, moved };
}
function handleHook(payload) {
  const evs = parseEvents(payload); const res = [];
  settingSet('mail_hook_last', JSON.stringify({ at: new Date().toISOString(), events: evs.map(e => e.kind) }));
  evs.forEach(ev => {
    if (ev.kind === 'hardbounce' || ev.kind === 'softbounce') { try { res.push(applyBounce(ev)); } catch (e) { console.error('[mail] bounce handling:', e.message); } }
  });
  return { events: evs.length, handled: res.length };
}
function hookState() {
  let last = null; try { last = JSON.parse(settingGet('mail_hook_last') || 'null'); } catch (e) {}
  let bf = null; try { bf = JSON.parse(settingGet('v66_history_backfill') || 'null'); } catch (e) {}
  return { key: hookKey(), last, bounces30: db.prepare("SELECT COUNT(*) n FROM mail_events WHERE created_at > datetime('now','-30 days')").get().n, backfill: bf };
}

module.exports = { leadForQuote, logEmail, gaps, gapForQuote, gapsForLead, fillGap, backfillOnce, hookKey, handleHook, hookState, parseEvents };
