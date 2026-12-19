// Leads / enquiries. Manual entry now; a public website form can POST to /api/public/lead later
// without any rework (same table, same fields).
const express = require('express');
const { db, settingGet } = require('../db');
const { newId } = require('../utils/ids');
const router = express.Router();
const STATUS = ['New', 'Contacted', 'Quoted', 'Won', 'Lost'];

// Single place where a lead's true step is worked out AND written back.
//
// The stored `stage` column drifts: a quote gets sent from the quote builder and nothing
// updates the lead, so it sits on "call1" while a quote is live. Every read now recomputes
// from evidence and persists the correction, so the column is the source of truth again
// rather than a stale second opinion.
//
// Deliberately conservative: it never touches a lead whose derived stage already matches,
// and derivedStage preserves the chase position (quotechase1/2/final) rather than
// collapsing everything back to "quote sent".
function evidenceSnapshot(l, quote, docs) {
  let answers = 0; try { answers = Object.keys(JSON.parse(l.call_answers || '{}') || {}).length; } catch (e) {}
  return { quoteId: quote ? quote.id : null, docs: (docs || []).length, answers };
}
function syncLeadStage(l) {
  const { derivedStage } = require('../utils/leadTemplates');
  const quote = l.quote_id ? db.prepare('SELECT id, quote_number, status, parent_number FROM quotes WHERE id=?').get(l.quote_id) : null;
  let docs = []; try { docs = JSON.parse(l.docs_received || '[]') || []; } catch (e) {}
  // The lead row points at one quote of the job; the job's standing is read from all its
  // revisions. A signed revision makes it won — unless a NEWER revision is with the client
  // and not signed yet, in which case the lead is back at step 4 until they sign it. The
  // signed revision stays the won job in the meantime (it shows in Won on its own).
  let stageQuote = quote, revOfWon = null;
  if (quote) {
    try {
      const fam = require('../utils/revisions').familyState(quote.parent_number);
      if (fam.accepted && fam.pendingRev) { stageQuote = { id: fam.pendingRev.id, quote_number: fam.pendingRev.quote_number, status: fam.pendingRev.status }; revOfWon = fam.accepted.quote_number; }
      else if (fam.accepted) stageQuote = { id: fam.accepted.id, quote_number: fam.accepted.quote_number, status: 'accepted' };
    } catch (e) {}
  }
  let want = derivedStage(l, stageQuote, docs.length > 0);
  // A step the owner set by dragging the card holds until NEW evidence arrives. The
  // snapshot taken at drag time (quote id, drawings count, discovery answers) is what
  // "new" is measured against; a won quote always wins.
  if (l.stage_override && want !== 'won' && !['lost','closeout','disqualified'].includes(want)) {
    const snap = evidenceSnapshot(l, quote, docs);
    let at = {}; try { at = JSON.parse(l.override_snapshot || '{}') || {}; } catch (e) {}
    const fresh = snap.quoteId !== (at.quoteId || null) || snap.docs > (at.docs || 0) || snap.answers > (at.answers || 0);
    if (fresh) {
      db.prepare('UPDATE leads SET stage_override=NULL, override_snapshot=NULL WHERE id=?').run(l.id); l.stage_override = null;
    } else {
      const ph = Number(l.stage_override);
      const { phaseOf: po } = require('../utils/leadTemplates');
      want = po(l.stage) === ph ? l.stage : ({ 1: 'call1', 2: 'qualified', 3: 'docsin', 4: 'quotesent' })[ph] || want;
    }
  }
  if (want && want !== l.stage) {
    db.prepare("UPDATE leads SET stage=?, updated_at=datetime('now') WHERE id=?").run(want, l.id);
    console.log(`[lead] ${l.name}: stage ${l.stage} -> ${want}${!quote && l.quote_id ? ' (linked quote no longer exists)' : ''}${revOfWon ? ` (revision of won job ${revOfWon} not signed yet)` : ''}`);
    l.stage = want;
  }
  // A won job is a Won enquiry. Sending a revision re-opens the enquiry (status Quoted); once
  // that revision is signed, lost or withdrawn the job is simply won again, and the enquiry
  // must leave the board — otherwise it sits in Won beside the signed quote's own card.
  if (want === 'won' && !['Won', 'Lost'].includes(l.status)) {
    db.prepare("UPDATE leads SET status='Won', next_followup=NULL, updated_at=datetime('now') WHERE id=?").run(l.id);
    l.status = 'Won'; l.next_followup = null;
  }
  // The other way round: a revision went to the client after the job was won and the
  // enquiry is still filed as Won. It has to be chased like any quote that is out.
  if (revOfWon && l.status === 'Won') {
    const { nextDueFrom: due } = require('../utils/leadTemplates');
    const nf = l.next_followup || due(want);
    db.prepare("UPDATE leads SET status='Quoted', next_followup=?, updated_at=datetime('now') WHERE id=?").run(nf, l.id);
    l.status = 'Quoted'; l.next_followup = nf;
  }
  return { stage: want, quote, docsIn: docs.length > 0, revOfWon };
}

function view(l) {
  const ageDays = Math.max(0, Math.floor((Date.now() - new Date(l.created_at + 'Z').getTime()) / 864e5));
  const { stage, quote: q } = syncLeadStage(l);
  const today = new Date().toISOString().slice(0, 10);
  return { id: l.id, name: l.name, phone: l.phone, email: l.email, address: l.address,
    source: l.source, notes: l.notes, status: l.status, ageDays,
    stage, nextFollowup: l.next_followup || null,
    followupOverdue: !!(l.next_followup && l.next_followup < today && !['Won', 'Lost'].includes(l.status)),
    jobType: l.job_type || '', suburb: l.suburb || '',
    parked: !!l.parked, overridden: !!l.stage_override,
    msgCount: db.prepare('SELECT COUNT(*) c FROM lead_messages WHERE lead_id=?').get(l.id).c,
    filesCount: l.files_count || 0, smallProject: !!l.small_project, enquiryRef: l.enquiry_ref || null, declinedReason: l.declined_reason || null,
    // The lead row points at the first quote made for it. What the team wants to open is the
    // newest revision of that quote, so the number, status and the button all use that one.
    ...(() => { let n = null; try { n = q ? latestRevision(q) : null; } catch (e) {} n = n || q;
      // Link behaviour follows the quote the client currently holds: the newest revision, or
      // while that one is still an unsent draft, the newest revision that was sent. Same rule
      // as the board card, so the two never show different quotes.
      let bq = n; try { if (n && !n.sent_at) bq = db.prepare('SELECT * FROM quotes WHERE parent_number=? AND sent_at IS NOT NULL ORDER BY created_at DESC LIMIT 1').get(n.parent_number) || n; } catch (e) {}
      return { quoteId: l.quote_id, latestQuoteId: n ? n.id : l.quote_id, behaviourQuoteId: bq ? bq.id : l.quote_id, behaviourQuoteNumber: bq ? bq.quote_number : null,
        quoteNumber: n ? n.quote_number : null, quoteStatus: n ? n.status : null }; })(),
    quoteMissing: !!(l.quote_id && !q),
    createdAt: l.created_at };
}
// literal path must be declared before any '/:id' route
router.get('/stages', (req, res) => res.json({ stages: STAGES, phases: PHASES }));
router.get('/', (req, res) => {
  const rows = db.prepare('SELECT * FROM leads ORDER BY created_at DESC').all();
  const open = rows.filter(l => !['Won', 'Lost'].includes(l.status) && !l.parked);
  res.json({ leads: rows.map(view), openCount: open.length, statuses: STATUS });
});
// "12 Example St, Mortdale NSW 2223" -> "Mortdale, 2223". Used wherever an address arrives
// without a suburb, so the board, the calendar and the quote all have something to show.
function suburbFromAddress(addr) {
  const m = String(addr || '').match(/,\s*([A-Za-z][A-Za-z' -]+?)(?:\s+(?:NSW|QLD|VIC|ACT|SA|WA|TAS|NT))?\s*(\d{4})?\s*$/i);
  return m ? m[1].trim() + (m[2] ? ', ' + m[2] : '') : '';
}
router.post('/', (req, res) => {
  const b = req.body || {}; const id = newId();
  db.prepare(`INSERT INTO leads (id,name,phone,email,address,source,notes,status,stage,next_followup,job_type,suburb)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, b.name || '', b.phone || '', b.email || '', b.address || '', b.source || 'Phone',
      b.notes || '', b.status || 'New', b.stage || 'noanswer',
      // A new enquiry is due NOW — that's the whole point of "call within 2 hours".
      b.nextFollowup || new Date().toISOString().slice(0, 10),
      b.jobType || '', b.suburb || suburbFromAddress(b.address));
  // A lead typed in by hand gets the estimator invitation too, if it has an email.
  if (b.email && b.invite !== false) require('../utils/estimator').autoInvite(id, { reason: 'new', by: req.user ? (req.user.name || req.user.username) : '' }).catch(() => {});
  res.status(201).json({ id });
});

// ---- online estimator: what the client did, and (re)sending the code ----------------------
router.get('/:id/estimate', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  res.json(require('../utils/estimator').summary(l));
});
// v63: the 48-hour reminder for an estimate that is 25% or less filled in. What it is waiting
// for, what it says, and a button to send it now.
router.get('/:id/estimate/nudge', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  const E = require('../utils/estimator');
  res.json({ ...E.nudgeState(l), message: E.nudgeMessage(l, req.user ? (req.user.name || req.user.username) : ''), canEmail: E.canInvite(l), canText: !!require('../utils/sms').mobile(l.phone) });
});
router.post('/:id/estimate/nudge', async (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  if (l.est_nudged_at) return res.status(409).json({ error: 'This reminder has already been sent to this client. It only goes once.' });
  const r = await require('../utils/estimator').sendNudge(l.id, req.user ? (req.user.name || req.user.username) : '');
  if (!r.ok) return res.status(502).json({ error: 'Nothing could be sent: ' + ((r.sent || []).map(x => `${x.channel}: ${x.error}`).join('; ') || 'no email or mobile on the lead') });
  res.json(r);
});
router.post('/:id/estimate/cancel', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  const n = require('../utils/estimator').cancelPending(l.id, 'cancelled by ' + (req.user ? (req.user.name || req.user.username) : 'rep'));
  if (n) db.prepare('INSERT INTO lead_messages (id,lead_id,channel,stage,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?)').run(newId(), l.id, 'note', l.stage, req.user ? (req.user.name || req.user.username) : '', 'logged', 'Code email cancelled by hand');
  res.json({ ok: true, cancelled: n });
});
router.post('/:id/estimate/invite', async (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  if (!require('../utils/estimator').enabled()) return res.status(409).json({ error: 'The online estimator is switched off in Settings. Turn it on to send a code.' });
  const b = req.body || {};
  if (b.email) db.prepare('UPDATE leads SET email=? WHERE id=?').run(String(b.email).trim(), l.id);
  const r = await require('../utils/estimator').invite(l.id, { reason: l.est_invited_at ? 'resend' : 'new', by: req.user ? (req.user.name || req.user.username) : '' });
  if (!r.ok) return res.status(400).json({ error: r.error || 'could not send', code: r.code || null });
  res.json({ ok: true, code: r.code, expires: r.expires });
});
router.put('/:id', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  const b = req.body || {};
  db.prepare(`UPDATE leads SET name=?,phone=?,email=?,address=?,source=?,notes=?,status=?,
      stage=?,next_followup=?,job_type=?,suburb=?,updated_at=datetime('now') WHERE id=?`)
    .run(b.name ?? l.name, b.phone ?? l.phone, b.email ?? l.email, b.address ?? l.address,
      b.source ?? l.source, b.notes ?? l.notes, b.status ?? l.status,
      b.stage ?? l.stage, b.nextFollowup !== undefined ? b.nextFollowup : l.next_followup,
      b.jobType ?? l.job_type, (b.suburb ?? l.suburb) || suburbFromAddress(b.address ?? l.address), l.id);
  // A street address typed into Suburb (and nothing better in Address) belongs in Address.
  const now = db.prepare('SELECT address, suburb FROM leads WHERE id=?').get(l.id);
  if (/^\s*\d+[a-z]?[\s/-]/i.test(now.suburb || '') && !/\d/.test(now.address || ''))
    db.prepare('UPDATE leads SET address=?, suburb=? WHERE id=?').run(now.suburb, suburbFromAddress(now.suburb) || now.address || '', l.id);
  res.json({ ok: true });
});
router.delete('/:id', (req, res) => { db.prepare('DELETE FROM leads WHERE id=?').run(req.params.id); res.status(204).end(); });

// Delete many leads at once — for cleaning up a bad import without 110 clicks.
// Two protections: a lead with a quote attached is skipped, never deleted (losing a real
// client to a cleanup sweep is unrecoverable); and the mail_ingest records are KEPT with
// their lead link cleared, because they are the dedupe memory — delete them and the next
// mailbox poll would recreate the very junk that was just removed.
router.post('/bulk-delete', (req, res) => {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'admin only' });
  const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.slice(0, 500) : [];
  if (!ids.length) return res.status(400).json({ error: 'No leads selected' });
  let deleted = 0; const skipped = [];
  const hasQuote = db.prepare('SELECT id FROM quotes WHERE lead_id=? LIMIT 1');
  for (const id of ids) {
    const lead = db.prepare('SELECT id, name FROM leads WHERE id=?').get(id);
    if (!lead) continue;
    if (hasQuote.get(id)) { skipped.push(lead.name || id); continue; }
    db.prepare('UPDATE mail_ingest SET lead_id=NULL WHERE lead_id=?').run(id);
    db.prepare('DELETE FROM lead_messages WHERE lead_id=?').run(id);
    db.prepare('DELETE FROM leads WHERE id=?').run(id);
    deleted++;
  }
  res.json({ ok: true, deleted, skipped });
});

// Convert a lead into a quote — carries the details across, links both ways.
router.post('/:id/convert', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  // Self-heal: a quote deleted outside this route (or by an older build) leaves a
  // dangling link. Only block if the quote is genuinely still there.
  if (l.quote_id) {
    const existing = db.prepare('SELECT id, quote_number FROM quotes WHERE id=?').get(l.quote_id);
    if (existing) return res.status(400).json({ error: `Already linked to quote ${existing.quote_number}.`, quoteId: existing.id });
    db.prepare('UPDATE leads SET quote_id=NULL WHERE id=?').run(l.id);
  }
  const { createQuote, copyQuote } = require('./quotes');
  const details = { client: l.name, clientEmail: l.email, address: l.address, projectTitle: 'Landscape Works', leadId: l.id };
  // Start blank, or copy an existing quote's lines, surcharges, notes and settings onto
  // this lead's details. The copy carries a review list that gates sending.
  const fromId = (req.body || {}).fromQuoteId;
  let q;
  if (fromId) {
    const src = db.prepare('SELECT * FROM quotes WHERE id=?').get(fromId);
    if (!src) return res.status(404).json({ error: 'Source quote not found' });
    q = copyQuote(src, details);
    db.prepare('INSERT INTO lead_messages (id,lead_id,channel,stage,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?)')
      .run(newId(), l.id, 'note', l.stage, req.user ? (req.user.name || req.user.username) : '', 'logged', `Quote ${q.quote_number} created as a copy of ${src.quote_number}`);
  } else q = createQuote(details);
  // Converting means the site visit is behind you — move to Phase 3's end and
  // diarise building the quote.
  db.prepare("UPDATE leads SET quote_id=?, status='Quoted', stage='aftervisit', next_followup=?, updated_at=datetime('now') WHERE id=?")
    .run(q.id, nextDueFrom('aftervisit'), l.id);
  res.status(201).json({ quoteId: q.id, quoteNumber: q.quote_number });
});

// ---- Follow-up console ------------------------------------------------------
const { STAGES, PHASES, buildMessage, gapsFor, stageById, phaseOf, nextDueFrom } = require('../utils/leadTemplates');
const { fullQuote } = require('./quotes');



// ---- Today's list: the single view that makes follow-up consistent -------------
// Client-link activity across every quote, newest first — the Summary tab's feed.
router.get('/link-activity', (req, res) => {
  res.json({ rows: require('../utils/linkAnalytics').feed(parseInt(req.query.limit, 10) || 60) });
});

router.get('/board', (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const wk = new Date(); wk.setDate(wk.getDate() + 7);
  const weekEnd = wk.toISOString().slice(0, 10);
  const showParked = req.query.parked === '1';
  // Sync first: a lead whose job has just become won again leaves the board on this read,
  // and one with an unsigned revision out comes back onto it.
  try { db.prepare("SELECT l.* FROM leads l JOIN quotes q ON q.id=l.quote_id WHERE l.status<>'Lost' AND COALESCE(l.parked,0)=0 AND EXISTS (SELECT 1 FROM quotes a WHERE a.parent_number=q.parent_number AND a.status='accepted')").all().forEach(syncLeadStage); } catch (e) { console.error('[board] won sync', e.message); }
  const rows = db.prepare("SELECT * FROM leads WHERE status NOT IN ('Won','Lost') AND COALESCE(parked,0)=0 ORDER BY next_followup").all();
  const LA = require('../utils/linkAnalytics');
  const REV = require('../utils/revisions');
  const decorate = l => {
    const { stage, quote, revOfWon } = syncLeadStage(l);
    const s = stageById(stage);
    let value = null, link = null, fullQ = null;
    if (quote) {
      fullQ = latestRevision(quote);
      if (fullQ) try { value = require('./quotes').cachedTotals(fullQ).ex; } catch (e) {}
      if (fullQ) try { link = LA.quick(fullQ.sent_at ? fullQ : (db.prepare("SELECT * FROM quotes WHERE parent_number=? AND sent_at IS NOT NULL ORDER BY created_at DESC LIMIT 1").get(fullQ.parent_number) || fullQ)); } catch (e) {}
    }
    return { id: l.id, name: l.name, suburb: l.suburb || l.address || '', jobType: l.job_type || '', source: l.source || '',
      phone: l.phone, email: l.email, stage: s.id, stageLabel: s.label, phase: s.phase, overridden: !!l.stage_override,
      nextAction: s.nextAction || 'Review this enquiry', due: l.next_followup, small: !!l.small_project, createdAt: l.created_at,
      files: l.files_count || 0, ref: l.enquiry_ref || '', revOfWon: revOfWon || null,
      repeats: l.repeat_count || 0, lastRepeat: l.last_repeat_at || null,
      quoteMissing: !!(l.quote_id && !quote),
      quoteId: fullQ ? fullQ.id : null, quoteNumber: fullQ ? fullQ.quote_number : null, quoteStatus: fullQ ? fullQ.status : null,
      value: value != null ? Math.round(value) : null,
      link: link ? { signal: link.signal, why: link.signalWhy, opens: link.opens, lastOpened: link.lastOpened } : null,
      est: (() => { try { return require('../utils/estimator').quick(l); } catch (e) { return null; } })() };
  };
  // Won jobs sit in the fifth column: accepted quotes (not superseded, not samples).
  const won = db.prepare("SELECT * FROM quotes WHERE status='accepted' AND COALESCE(is_sample,0)=0 ORDER BY accepted_at DESC LIMIT 40").all().map(q => {
    const lead = q.lead_id ? db.prepare('SELECT id, suburb, address, source FROM leads WHERE id=?').get(q.lead_id) : null;
    let value = null; try { value = require('../utils/contractValue').contractEx(q); if (value == null) value = require('./quotes').cachedTotals(q).ex; } catch (e) {}
    let pendingRev = null; try { const f = REV.familyState(q.parent_number); if (f.accepted && f.accepted.id === q.id && f.pendingRev) pendingRev = f.pendingRev.quote_number; } catch (e) {}
    return { id: lead ? lead.id : null, quoteId: q.id, name: q.client_name, suburb: (lead && (lead.suburb || lead.address)) || q.address || '', source: lead ? lead.source : '',
      stage: 'won', stageLabel: 'Won', phase: 5, nextAction: q.selections_locked ? 'Purchase order raised' : 'Lock selections', due: null,
      quoteNumber: q.quote_number, quoteStatus: 'accepted', value: value != null ? Math.round(value) : null, acceptedAt: q.accepted_at,
      wonMethod: q.won_method || 'esign', wonHow: q.won_how || null, pendingRev };
  });
  // Signed revisions that a newer signed revision has replaced, not yet closed by the
  // office. Shown greyed in Won, worth nothing, until someone closes them.
  const toClose = REV.pendingCloses();
  toClose.forEach(p => {
    const lead = p.leadId ? db.prepare('SELECT id, suburb, address, source FROM leads WHERE id=?').get(p.leadId) : null;
    won.push({ id: lead ? lead.id : null, quoteId: p.id, name: p.client, suburb: (lead && (lead.suburb || lead.address)) || p.address || '', source: lead ? lead.source : '',
      stage: 'won', stageLabel: 'Won', phase: 5, nextAction: p.by ? `Close — replaced by ${p.by.quoteNumber}` : 'Close — superseded', due: null,
      quoteNumber: p.quoteNumber, quoteStatus: 'superseded', value: null, wasValue: p.value != null ? Math.round(p.value) : null, acceptedAt: p.signedAt,
      toClose: true, replacedBy: p.by ? p.by.quoteNumber : null });
  });
  const parked = showParked ? db.prepare("SELECT * FROM leads WHERE COALESCE(parked,0)=1 ORDER BY parked_at DESC").all().map(l => ({ id: l.id, name: l.name, suburb: l.suburb || l.address || '', parkedAt: l.parked_at, source: l.source || '' })) : [];
  const overdue = rows.filter(l => l.next_followup && l.next_followup < today).map(decorate);
  const dueToday = rows.filter(l => l.next_followup === today).map(decorate);
  const thisWeek = rows.filter(l => l.next_followup && l.next_followup > today && l.next_followup <= weekEnd).map(decorate);
  const undated = rows.filter(l => !l.next_followup).map(decorate);
  // How many enquiries sit in each phase
  const phaseCounts = {};
  PHASES.forEach(p => phaseCounts[p.id] = 0);
  rows.forEach(l => {
    // Not every row goes through decorate() — a follow-up dated beyond this week falls in
    // none of the four buckets — so sync here too. It is a no-op when already correct.
    const p = phaseOf(syncLeadStage(l).stage);
    phaseCounts[p] = (phaseCounts[p] || 0) + 1;
  });
  const all = [...overdue, ...dueToday, ...thisWeek, ...rows.filter(l => l.next_followup && l.next_followup > weekEnd).map(decorate), ...undated];
  // Future projects: jobs on hold until a date, soonest first.
  let held = []; try { held = require('../utils/holds').list().sort((a, b) => String(a.until || '0').localeCompare(String(b.until || '0'))); } catch (e) {}
  res.json({ overdue, dueToday, thisWeek, undated, phaseCounts, phases: PHASES, cards: all, won, toClose, parked, held,
    parkedCount: db.prepare('SELECT COUNT(*) c FROM leads WHERE COALESCE(parked,0)=1').get().c,
    release: (() => { try { const a = require('../utils/budget').alerts(); return { count: a.count, unreleased: a.unreleased.map(x => x.quoteNumber), startRisk: a.startRisk.map(x => x.quoteNumber) }; } catch (e) { return null; } })(),
    lockin: (() => { try { const L = require('../utils/visits').lockin(); return { date: L.date, label: L.label, due: L.due, open: L.open, total: L.total, isToday: L.isToday, dueFrom: L.dueFrom }; } catch (e) { return null; } })() });
});

// Hot right now: every open lead whose quote link or estimator signal is hot (or warm),
// one list, latest activity first. The same signals the cards carry, pulled out of the
// five columns so nobody has to hunt for them. A lead drops off when the signal fades
// (the sig_*/est_* fade days), or once it is won, lost or parked.
// The lead's quote, at its LATEST revision — the board and the hot strip read value and
// number from there, not from the original the lead row happens to point at.
function latestRevision(quote) {
  if (!quote) return null;
  const full = db.prepare('SELECT * FROM quotes WHERE id=?').get(quote.id);   // syncLeadStage hands back a partial row
  if (!full) return null;
  return db.prepare('SELECT * FROM quotes WHERE parent_number=? ORDER BY created_at DESC, quote_number DESC LIMIT 1').get(full.parent_number) || full;
}
// Next booked site visit for a lead, with the countdown the strip shows.
function nextVisit(leadId) {
  const today = require('../utils/refs').sydneyParts().ymd;
  const v = db.prepare("SELECT * FROM site_visits WHERE lead_id=? AND status='booked' AND visit_date >= ? ORDER BY visit_date, visit_time LIMIT 1").get(leadId, today);
  if (!v) return null;
  const days = Math.round((new Date(v.visit_date + 'T00:00:00') - new Date(today + 'T00:00:00')) / 864e5);
  const label = new Date(v.visit_date + 'T00:00:00').toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' });
  const moved = db.prepare("SELECT COUNT(*) n FROM site_visits WHERE lead_id=? AND status='cancelled'").get(leadId).n > 0;
  const VW = require('../utils/visits');
  const when = v.win_from && v.win_to ? `arriving ${v.win_from} to ${v.win_to}${v.win_sent_at ? '' : ' (client not told yet)'}` : (v.pref ? `prefers ${VW.prefWord(v.pref)}` : 'time set the day before');
  return { id: v.id, date: v.visit_date, time: null, pref: v.pref || '', from: v.win_from || '', to: v.win_to || '', inDays: days, label, moved,
    text: `Site visit ${label} · ${when} · ${days === 0 ? 'today' : days === 1 ? 'tomorrow' : 'in ' + days + ' days'}${moved ? ' · rescheduled' : ''}` };
}
router.get('/hot', (req, res) => {
  const LA = require('../utils/linkAnalytics'); const EST = require('../utils/estimator');
  const rows = db.prepare("SELECT * FROM leads WHERE status NOT IN ('Won','Lost') AND COALESCE(parked,0)=0").all();
  const out = [];
  rows.forEach(l => {
    const { stage, quote } = syncLeadStage(l);
    const s = stageById(stage);
    let link = null, est = null, fullQ = null, value = null;
    if (quote) {
      fullQ = latestRevision(quote);
      // Signal from the revision the client actually has (the latest one sent); value from the latest revision.
      const sentQ = !fullQ ? null : fullQ.sent_at ? fullQ : (db.prepare("SELECT * FROM quotes WHERE parent_number=? AND sent_at IS NOT NULL ORDER BY created_at DESC LIMIT 1").get(fullQ.parent_number) || fullQ);
      if (sentQ) { try { link = LA.quick(sentQ); } catch (e) {} }
      if (fullQ) { try { value = require('./quotes').cachedTotals(fullQ).ex; } catch (e) {} }
    }
    try { est = EST.quick(l); } catch (e) {}
    const visit = nextVisit(l.id);
    // A booked visit shows its real date and countdown, in place of "booked a Friday site visit".
    if (est && visit && /booked a Friday/i.test(est.why || '')) est.why = visit.text;
    const rank = x => x === 'hot' ? 2 : x === 'warm' ? 1 : 0;
    const pick = [link && { src: 'link', sig: link.signal, why: link.signalWhy, at: link.lastOpened }, est && { src: 'estimate', sig: est.signal, why: est.why, at: est.lastSession }]
      .filter(Boolean).filter(x => rank(x.sig) > 0).sort((a, b) => rank(b.sig) - rank(a.sig) || String(b.at || '').localeCompare(String(a.at || '')))[0];
    if (!pick) return;
    // "Called" only counts if it came AFTER the activity that made the lead hot — a call
    // from three weeks ago says nothing about whether anyone answered this signal.
    const call = db.prepare("SELECT created_at, sent_by FROM lead_messages WHERE lead_id=? AND channel='call' AND created_at > ? ORDER BY created_at DESC LIMIT 1").get(l.id, pick.at || '');
    let extra = '';
    if (link && pick.src === 'link') { try { const r = LA.record(fullQ); if (r && r.signStep >= 2) extra = 'reached the signature step, did not sign'; else if (r && r.reachedAccept) extra = 'opened the contract review, did not sign'; } catch (e) {} }
    out.push({ id: l.id, name: l.name, suburb: l.suburb || l.address || '', phone: l.phone || null, source: l.source || '',
      stage: s.id, stageLabel: s.label, phase: s.phase,
      quoteId: fullQ ? fullQ.id : null, quoteNumber: fullQ ? fullQ.quote_number : null, value: value != null ? Math.round(value) : null,
      estRange: !fullQ && est && est.status ? est.status : null,
      revisionOf: fullQ && fullQ.quote_number !== fullQ.parent_number ? fullQ.parent_number : null,
      visit,
      signal: pick.sig, via: pick.src, why: [pick.why, extra].filter(Boolean).join(' · '), lastAt: pick.at,
      called: call ? { at: call.created_at, by: call.sent_by } : null });
  });
  const byTime = (a, b) => String(b.lastAt || '').localeCompare(String(a.lastAt || ''));
  res.json({ hot: out.filter(x => x.signal === 'hot').sort(byTime), warm: out.filter(x => x.signal === 'warm').sort(byTime) });
});

// ---- board actions ------------------------------------------------------------------
// Drag a card to a step. Won is refused here (it needs a signed or PO-approved quote —
// use Mark won on the quote page); the other four set an override that holds until new
// evidence arrives.
router.put('/:id/step', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  const step = parseInt((req.body || {}).step, 10);
  if (![1, 2, 3, 4].includes(step)) return res.status(400).json({ error: step === 5 ? 'Won needs a signed quote or a PO — mark it won from the quote page.' : 'bad step' });
  if (step === 4 && !l.quote_id) return res.status(400).json({ error: 'Step 4 needs a quote. Build the quote and the lead moves there on its own.' });
  const quote = l.quote_id ? db.prepare('SELECT id, quote_number, status FROM quotes WHERE id=?').get(l.quote_id) : null;
  let docs = []; try { docs = JSON.parse(l.docs_received || '[]') || []; } catch (e) {}
  const stage = ({ 1: 'call1', 2: 'qualified', 3: 'docsin', 4: 'quotesent' })[step];
  const status = step >= 4 ? 'Quoted' : step >= 2 ? 'Contacted' : (l.status === 'New' ? 'New' : 'Contacted');
  db.prepare("UPDATE leads SET stage=?, status=?, stage_override=?, override_snapshot=?, next_followup=?, parked=0, updated_at=datetime('now') WHERE id=?")
    .run(stage, status, step, JSON.stringify(evidenceSnapshot(l, quote, docs)), nextDueFrom(stage), l.id);
  db.prepare('INSERT INTO lead_messages (id,lead_id,channel,stage,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?)')
    .run(newId(), l.id, 'note', stage, req.user ? (req.user.name || req.user.username) : '', 'logged', `Moved to step ${step} on the board`);
  res.json({ ok: true, stage, step });
});
// Park: off the board and out of the follow-up list until unparked.
router.post('/:id/park', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  db.prepare("UPDATE leads SET parked=1, parked_at=datetime('now'), next_followup=NULL, updated_at=datetime('now') WHERE id=?").run(l.id);
  db.prepare('INSERT INTO lead_messages (id,lead_id,channel,stage,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?)').run(newId(), l.id, 'note', l.stage, req.user ? (req.user.name || req.user.username) : '', 'logged', 'Parked');
  res.json({ ok: true });
});
router.post('/:id/unpark', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  db.prepare("UPDATE leads SET parked=0, parked_at=NULL, next_followup=?, updated_at=datetime('now') WHERE id=?").run(new Date().toISOString().slice(0, 10), l.id);
  db.prepare('INSERT INTO lead_messages (id,lead_id,channel,stage,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?)').run(newId(), l.id, 'note', l.stage, req.user ? (req.user.name || req.user.username) : '', 'logged', 'Unparked');
  res.json({ ok: true });
});
// Drop-bar outcomes: lost (not proceeding) and not-a-fit. Both close the lead; the
// not-a-fit email can still be sent from the lead page afterwards.
router.post('/:id/outcome', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  const o = (req.body || {}).outcome;
  if (!['lost', 'nofit'].includes(o)) return res.status(400).json({ error: 'bad outcome' });
  const stage = o === 'lost' ? 'lost' : 'disqualified', reason = o === 'lost' ? ((req.body || {}).reason || 'Not proceeding') : 'Not a fit';
  // The card of a won job with an unsigned revision out: only the revision is dropped. The
  // signed revision is still the job, so the enquiry goes back to Won, not Lost.
  try {
    const root = l.quote_id ? db.prepare('SELECT parent_number FROM quotes WHERE id=?').get(l.quote_id) : null;
    const fam = root ? require('../utils/revisions').familyState(root.parent_number) : null;
    if (fam && fam.accepted && fam.pendingRev) {
      db.prepare("UPDATE quotes SET lost_at=datetime('now'), lost_reason=?, link_off=1, updated_at=datetime('now') WHERE id=?").run(reason, fam.pendingRev.id);
      db.prepare("UPDATE leads SET stage='won', status='Won', next_followup=NULL, stage_override=NULL, override_snapshot=NULL, updated_at=datetime('now') WHERE id=?").run(l.id);
      db.prepare('INSERT INTO lead_messages (id,lead_id,channel,stage,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?)').run(newId(), l.id, 'note', 'won', req.user ? (req.user.name || req.user.username) : '', 'logged', `Revision ${fam.pendingRev.quote_number} not proceeding (${reason}) — ${fam.accepted.quote_number} stays the won job`);
      return res.json({ ok: true, stage: 'won', message: `Revision ${fam.pendingRev.quote_number} marked lost — ${fam.accepted.quote_number} stays the won job` });
    }
  } catch (e) { console.error('[lead] outcome on a won job', e.message); }
  db.prepare("UPDATE leads SET stage=?, status='Lost', next_followup=NULL, declined_reason=?, stage_override=NULL, override_snapshot=NULL, updated_at=datetime('now') WHERE id=?").run(stage, reason, l.id);
  if (l.quote_id) { try { db.prepare("UPDATE quotes SET lost_at=COALESCE(lost_at, datetime('now')), lost_reason=COALESCE(lost_reason, ?), link_off=1, updated_at=datetime('now') WHERE id=? AND status<>'accepted'").run(reason, l.quote_id); } catch (e) {} }
  db.prepare('INSERT INTO lead_messages (id,lead_id,channel,stage,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?)').run(newId(), l.id, 'note', stage, req.user ? (req.user.name || req.user.username) : '', 'logged', reason);
  res.json({ ok: true, stage });
});
// "Done" on the Today strip: the current next action is done, so the lead advances to the
// stage that follows and gets its next due date.
router.post('/:id/done', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  const { stage } = syncLeadStage(l);
  const cur = stageById(stage);
  const NEXT = { call1: 'call2', call2: 'call3', call3: 'call4', call4: 'closeout', callback: 'qualified', qualified: 'docsasked', docsasked: 'docsin', docsin: 'visitbooked', visitbooked: 'visitdone', visitdone: 'quotesent',
    quotesent: 'quotechase1', quotechase1: 'quotechase2', quotechase2: 'quotefinal', quotefinal: 'closeout' };
  const nextId = NEXT[cur.id];
  if (!nextId) return res.status(400).json({ error: 'Nothing to advance from here' });
  const nx = stageById(nextId);
  const status = nx.id === 'closeout' ? 'Lost' : nx.phase >= 4 ? 'Quoted' : nx.phase >= 2 ? 'Contacted' : l.status;
  db.prepare("UPDATE leads SET stage=?, status=?, next_followup=?, updated_at=datetime('now') WHERE id=?").run(nx.id, status, nx.id === 'closeout' ? null : nextDueFrom(nx.id), l.id);
  db.prepare('INSERT INTO lead_messages (id,lead_id,channel,stage,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?)').run(newId(), l.id, 'note', cur.id, req.user ? (req.user.name || req.user.username) : '', 'logged', `Done: ${cur.nextAction || cur.label}`);
  res.json({ ok: true, stage: nx.id, nextAction: nx.nextAction });
});

// Everything one lead screen needs: where it is, what's missing, what to do next.
router.get('/:id/state', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  // Old databases carry pre-v21 stage names — map them onto the four-step process.
  const sync = syncLeadStage(l);
  const quoteRow = sync.quote;
  const s = stageById(sync.stage);
  const phase = s.phase;
  const nextPhase = Math.min(5, phase + 1);
  const quote = quoteRow;
  const today = new Date().toISOString().slice(0, 10);
  // How many chasing messages have gone out at this phase without a reply
  const chases = db.prepare("SELECT COUNT(*) c FROM lead_messages WHERE lead_id=? AND stage IN ('follow1','follow2')").get(l.id).c;
  res.json({
    stage: s.id, stageLabel: s.label, phase, phases: PHASES,
    nextAction: s.nextAction || 'Review this enquiry',
    due: l.next_followup, overdue: !!(l.next_followup && l.next_followup < today),
    gaps: gapsFor({ ...l, quote_id: quote ? l.quote_id : null }, nextPhase),
    nextPhaseLabel: (PHASES.find(p => p.id === nextPhase) || {}).label,
    quote: quote ? { id: quote.id, number: quote.quote_number, status: quote.status } : null,
    chases, suggestCloseout: chases >= 2 && phase === 2,
    historyGaps: (() => { try { return require('../utils/mailLog').gapsForLead(l.id); } catch (e) { return []; } })(),
  });
});

// Undo an accidental Skip ahead — moves the lead back one stage and restores its date.
router.post('/:id/stepback', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  const order = STAGES.map(s => s.id);
  const cur = require('../utils/leadTemplates').normalise(l.stage || 'call1');
  const i = order.indexOf(cur);
  if (i <= 0) return res.status(400).json({ error: 'Already at the first step.' });
  const prev = STAGES[i - 1];
  db.prepare("UPDATE leads SET stage=?, next_followup=?, status=CASE WHEN status IN ('Won','Lost') THEN 'Contacted' ELSE status END, updated_at=datetime('now') WHERE id=?")
    .run(prev.id, nextDueFrom(prev.id), l.id);
  res.json({ ok: true, stage: prev.id, label: prev.label });
});

// Snooze — the client asked you to come back later.
router.post('/:id/snooze', (req, res) => {
  const days = Math.max(1, Math.min(120, parseInt((req.body || {}).days, 10) || 3));
  const d = new Date(); d.setDate(d.getDate() + days);
  db.prepare("UPDATE leads SET next_followup=?, updated_at=datetime('now') WHERE id=?")
    .run(d.toISOString().slice(0, 10), req.params.id);
  res.json({ ok: true, until: d.toISOString().slice(0, 10) });
});

// Move a lead to a stage directly — skipping ahead, or closing it out.
router.put('/:id/stage', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  const s = stageById((req.body || {}).stage);
  if (!s) return res.status(400).json({ error: 'unknown stage' });
  // Won is the one hard gate: it feeds the secured figures, so it needs a signed quote.
  if (s.id === 'won') {
    const q = l.quote_id ? db.prepare('SELECT status FROM quotes WHERE id=?').get(l.quote_id) : null;
    if (!q || q.status !== 'accepted') {
      return res.status(400).json({ error: 'A lead can only be marked Won once its quote has been accepted and signed — the secured figures depend on it.' });
    }
  }
  const status = s.id === 'won' ? 'Won' : s.id === 'lost' || s.id === 'closeout' ? 'Lost'
    : s.phase >= 4 ? 'Quoted' : s.phase >= 2 ? 'Contacted' : l.status;
  db.prepare("UPDATE leads SET stage=?, status=?, next_followup=?, updated_at=datetime('now') WHERE id=?")
    .run(s.id, status, (req.body || {}).nextFollowup || nextDueFrom(s.id), l.id);
  res.json({ ok: true, stage: s.id, status });
});




// ---- CALL ANSWERS, AND CHECKING THEM AGAINST THE QUOTE -----------------------
// Before a quote goes out, the rep should be able to see what the client actually said
// beside what was built. Anything on the quote that never came up — or came up and is
// missing — is flagged.
router.get('/:id/answers', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  let a = {}; try { a = JSON.parse(l.call_answers || '{}') || {}; } catch (e) {}
  const CS2 = require('../utils/callScript');
  // Answers typed into the online estimator are only copied across when the client reaches
  // the ballpark. Someone who answered every question and stopped one screen short used to
  // show nothing here. Their answers are read straight from the estimator instead.
  const REAL = k => !['_prefill', '_estimator', 'scope', 'notes'].includes(k);
  let partial = false, est = {};
  try { est = (JSON.parse(l.est_answers || '{}') || {}).current || {}; } catch (e) {}
  if (!Object.keys(a).filter(REAL).length && Object.keys(est).filter(REAL).length) { a = { ...a, ...est }; partial = true; }
  let bp = { decline: false, tooUnknown: true, exc: [] };
  try { bp = CS2.ballpark(a); } catch (e) { console.error('[answers] ballpark failed for', l.name, e.message); }
  const SIZE = {}; (CS2.SIZES || []).forEach(s => SIZE[s.id] = s);
  // Show the wording the client chose, not the code stored for it ("two+" → "Two or more").
  const OPT = {}; (CS2.STEPS || []).forEach(st => { if (st.key && st.options) OPT[st.key] = Object.fromEntries(st.options.map(o => [o.v, o.label || o.v])); });
  const word = (key, v) => v === 'unknown' ? 'Not sure' : ((OPT[key] || {})[v] || v);
  const say = (key, v) => Array.isArray(v) ? v.map(x => word(key, x)).join(', ') : word(key, v);

  const rows = [];
  const push = (k, v) => { if (v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length)) rows.push({ k, v: Array.isArray(v) ? v.join(', ') : String(v) }); };
  try {
    push('Site address', a.siteAddress);
    push('Property', [a.propertyType && say('propertyType', a.propertyType), a.builder, a.handover && 'handover: ' + say('handover', a.handover), a.startWhen && 'start: ' + say('startWhen', a.startWhen)].filter(Boolean).join(' · '));
    push('Drawings they have', a.plans && say('plans', a.plans));
    push('To remove first', a.toRemove && say('toRemove', a.toRemove));
    push('Wants done', (a.scope || []).map(s => (SIZE[s] || {}).label || word('scope', s)));
    push('Part of block', a.areaOfBlock && say('areaOfBlock', a.areaOfBlock));
    Object.entries(a.sizes || {}).forEach(([k, v]) => {
      const s = SIZE[k]; if (!s) return;
      rows.push({ k: s.label, v: v === 'unknown' ? 'Not sure — to measure on site' : `${v} ${s.unit}`.trim() });
    });
    push('Side access width', a.accessMm === 'unknown' ? 'Not measured' : (a.accessMm ? a.accessMm + ' mm' : null));
    push('Steps to work across', a.steps === 'unknown' ? 'Not counted' : (a.steps != null ? a.steps + ' steps' : null));
    push('Fall front to back', a.fallMm === 'unknown' ? 'Not assessed' : (a.fallMm != null ? (a.fallMm / 1000).toFixed(1) + ' m' + (a.fallDir ? (a.fallDir === 'higher' ? ', back higher' : ', back lower') : '') : null));
    push('Vehicle access', a.vehicle && say('vehicle', a.vehicle));
    push('Underground / in the way', a.services && say('services', a.services));
    push('Timing', a.timing && say('timing', a.timing));
    push('Driving the date', a.driver && say('driver', a.driver));
    push('Other quotes', a.otherQuotes && say('otherQuotes', a.otherQuotes));
    push('Who decides', a.decisionMaker && say('decisionMaker', a.decisionMaker));
    push('Source', a.source);
    if (!bp.decline && !bp.tooUnknown && bp.incLo != null) rows.push({ k: partial ? 'Ballpark from these answers' : 'Ballpark given', v: `$${bp.incLo.toLocaleString()} – $${bp.incHi.toLocaleString()} inc GST` });
    if (a.priceReaction) rows.push({ k: 'Their reaction', v: ({ works: 'That works', high: 'Higher than expected', low: 'Lower than expected', cheaper: 'Wants it cheaper', nocommit: 'Not sure yet', 'definite-no': 'Out of budget' })[a.priceReaction] || a.priceReaction });
    if (a._estimator) rows.push({ k: 'Answered', v: `by the client online, ${a._estimator.at} (version ${a._estimator.version})` });
    else if (partial) rows.push({ k: 'Answered', v: 'by the client online — they have not opened the ballpark yet' });
    if (a.notes) rows.push({ k: 'Their notes', v: a.notes });
  } catch (e) { console.error('[answers] rows failed for', l.name, e.message); }
  // Which online questions are still blank, so the confirming call knows what to ask.
  let unanswered = [];
  try { if (partial || a._estimator) unanswered = require('../utils/estimator').unanswered(a); } catch (e) {}

  // Compare against the quote, if one exists.
  let compare = null;
  try { if (l.quote_id) {
    const q = db.prepare('SELECT * FROM quotes WHERE id=?').get(l.quote_id);
    if (q) {
      const fq = fullQuote(q);
      const tier = q.default_package || 'Standard';
      const discussed = new Set((a.scope || []).map(s => ((SIZE[s] || {}).code) || null).filter(Boolean));
      const lines = [...(fq.items.scope1 || []), ...(fq.items.scope2 || [])];
      const onQuote = lines.map(it => {
        const code = String(it.code || '').replace(/-\d+$/, '');
        const said = discussed.has(code);
        // Quantity check where we captured a size on the call
        const sizeEntry = Object.entries(a.sizes || {}).find(([k]) => (SIZE[k] || {}).code === code);
        let qtyNote = null;
        if (sizeEntry && sizeEntry[1] !== 'unknown' && it.qty != null) {
          const told = Number(sizeEntry[1]);
          if (told && Math.abs(told - it.qty) / told > 0.1) qtyNote = `call said ${told}, quote has ${it.qty}`;
        }
        return { code: it.displayCode || it.code, name: it.name, qty: it.qty,
          discussed: said, qtyNote,
          status: !said ? 'not-discussed' : qtyNote ? 'differs' : 'ok' };
      });
      const missing = [...discussed].filter(c => !lines.some(it => String(it.code || '').replace(/-\d+$/, '') === c));
      const inBallpark = !bp.tooUnknown && fq.grandIncGst >= bp.incLo * 0.9 && fq.grandIncGst <= bp.incHi * 1.1;
      compare = { quoteId: q.id, quoteNumber: q.quote_number, tier,
        totalIncGst: Math.round(fq.grandIncGst), onQuote, missing,
        ballparkLo: bp.incLo, ballparkHi: bp.incHi, inBallpark,
        excludedOnCall: bp.exc || [] };
    }
  } } catch (e) { compare = null; console.error('[answers] quote comparison failed for', l.name, e.message); }
  res.json({ hasCall: rows.length > 0, partial, unanswered, online: partial || !!a._estimator, rows, compare, ballpark: bp });
});

// ---- SITE VISIT CALENDAR -----------------------------------------------------
// Standalone — no Google or Outlook connection. Fridays are the default visit day but
// any date can be booked.
const VISITS = require('../utils/visits');

router.get('/calendar', (req, res) => {
  VISITS.cancelForClosed();
  const from = req.query.from || new Date().toISOString().slice(0, 8) + '01';
  const to = req.query.to || (() => { const d = new Date(from); d.setMonth(d.getMonth() + 1); return d.toISOString().slice(0, 10); })();
  const rows = db.prepare(`SELECT v.*, l.name, l.suburb, l.address, l.phone, l.email, q.quote_number
    FROM site_visits v LEFT JOIN leads l ON l.id=v.lead_id LEFT JOIN quotes q ON q.id=v.quote_id
    WHERE v.visit_date >= ? AND v.visit_date < ? AND v.status <> 'cancelled'
    ORDER BY v.visit_date`).all(from, to);
  rows.sort(VISITS.order);
  res.json({ from, to, prefs: VISITS.PREFS, lockin: VISITS.lockin(),
    visits: rows.map(v => ({ ...VISITS.row(v), quoteNumber: v.quote_number })) });
});
// The lock-in task for the next visit day: every visit, its preference, and its window.
router.get('/visits/lockin', (req, res) => res.json(VISITS.lockin()));
router.post('/visits/lockin', async (req, res) => {
  const b = req.body || {};
  try {
    const results = await VISITS.save({ items: Array.isArray(b.items) ? b.items : [], send: !!b.send, by: req.user ? (req.user.name || req.user.username) : '' });
    res.json({ ok: true, results, lockin: VISITS.lockin() });
  } catch (e) { console.error('[visits] lock-in', e); res.status(500).json({ error: e.message }); }
});

router.post('/calendar/book', (req, res) => {
  const b = req.body || {};
  if (!b.leadId || !b.date) return res.status(400).json({ error: 'Pick a lead and a date' });
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(b.leadId);
  if (!l) return res.status(404).json({ error: 'lead not found' });
  // No clock time is booked and nothing can clash: the client's morning/afternoon
  // preference is noted, and the time is set when the route is locked in the day before.
  const pref = VISITS.cleanPref(b.pref);
  const id = newId();
  db.prepare(`INSERT INTO site_visits (id,lead_id,quote_id,visit_date,visit_time,pref,note,booked_by)
    VALUES (?,?,?,?,'',?,?,?)`).run(id, l.id, l.quote_id || null, b.date, pref, b.note || '',
    req.user ? (req.user.name || req.user.username) : '');
  // Booking a visit moves the lead and diarises the reminder.
  db.prepare("UPDATE leads SET stage='visitbooked', status='Contacted', next_followup=?, updated_at=datetime('now') WHERE id=?")
    .run(b.date, l.id);
  db.prepare(`INSERT INTO lead_messages (id,lead_id,channel,stage,subject,body,sent_by,outcome,note)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(newId(), l.id, 'note', 'visitbooked', null, null,
    req.user ? (req.user.name || req.user.username) : '', 'logged', `Site visit booked ${b.date}${pref ? ' · prefers ' + VISITS.prefWord(pref) : ''}`);
  res.status(201).json({ ok: true, id });
});

router.put('/calendar/:id', (req, res) => {
  const b = req.body || {};
  const v = db.prepare('SELECT * FROM site_visits WHERE id=?').get(req.params.id);
  if (!v) return res.status(404).json({ error: 'not found' });
  // Moving a visit to another day clears its arrival window: that day's route is not set.
  const moved = b.date && b.date !== v.visit_date;
  db.prepare(`UPDATE site_visits SET visit_date=?, pref=?, status=?, note=?, updated_at=datetime('now') WHERE id=?`)
    .run(b.date || v.visit_date, b.pref !== undefined ? VISITS.cleanPref(b.pref) : (v.pref || ''),
      b.status || v.status, b.note !== undefined ? b.note : v.note, v.id);
  if (moved) db.prepare("UPDATE site_visits SET win_from=NULL, win_to=NULL, win_sent_at=NULL, visit_time='' WHERE id=?").run(v.id);
  // Visit done -> the clock starts on the 48-hour quote rule.
  if (b.status === 'done' && v.lead_id) {
    db.prepare("UPDATE leads SET stage='visitdone', next_followup=?, updated_at=datetime('now') WHERE id=?")
      .run(nextDueFrom('visitdone'), v.lead_id);
  }
  if (b.status === 'cancelled' && v.lead_id) {
    db.prepare("UPDATE leads SET stage='docsin', updated_at=datetime('now') WHERE id=?").run(v.lead_id);
  }
  res.json({ ok: true });
});

// Leads that could be booked in — anything past qualifying without a visit yet.
router.get('/calendar/bookable', (req, res) => {
  const rows = db.prepare(`SELECT l.* FROM leads l WHERE l.status NOT IN ('Won','Lost')
    AND l.id NOT IN (SELECT lead_id FROM site_visits WHERE status='booked') ORDER BY l.updated_at DESC`).all();
  res.json(rows.map(l => ({ id: l.id, name: l.name, suburb: l.suburb || l.address || '',
    stage: l.stage, jobType: l.job_type })));
});

// ---- AUTOMATIC EMAIL INGESTION ----------------------------------------------
const MAIL = require('../utils/mailIngest');

router.get('/ingest/status', (req, res) => {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'admin only' });
  const c = MAIL.mailConfig();
  const recent = db.prepare(`SELECT m.*, l.name FROM mail_ingest m LEFT JOIN leads l ON l.id=m.lead_id
    ORDER BY m.created_at DESC LIMIT 20`).all();
  const counts = db.prepare(`SELECT platform, COUNT(*) n FROM mail_ingest GROUP BY platform`).all();
  res.json({ zoho: MAIL.zohoState(), ...MAIL.idleState(), configured: MAIL.configured(), host: c.host, user: c.user, folder: c.folder,
    pollMinutes: parseInt(settingGet('imap_poll_minutes') || '10', 10),
    needsReview: db.prepare('SELECT COUNT(*) n FROM mail_ingest WHERE needs_review=1 AND reviewed=0').get().n,
    byPlatform: counts,
    recent: recent.map(r => ({ id: r.id, leadId: r.lead_id, name: r.name, platform: r.platform,
      subject: r.subject, needsReview: !!r.needs_review, reviewed: !!r.reviewed, at: r.created_at })) });
});

// Live connection test — logs in to Gmail and counts matching mail. Slow (seconds), so
// it runs on a button, not on tab load.
router.get('/ingest/test', async (req, res) => {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'admin only' });
  res.json(await MAIL.testConnection());
});

// Read the mailbox now, rather than waiting for the timer. limit 100 so a two-week
// backfill on first run isn't cut short.
router.post('/ingest/run', async (req, res) => {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'admin only' });
  const r = await MAIL.pollOnce({ limit: 100 });
  res.json(r);
});

// Paste an enquiry by hand — for testing the parser, or a platform without email.
router.post('/ingest/paste', (req, res) => {
  const b = req.body || {};
  if (!b.text) return res.status(400).json({ error: 'Nothing pasted' });
  const r = MAIL.createFromEmail({ messageId: null, from: b.from || '', subject: b.subject || '',
    text: b.text, receivedAt: new Date() });
  res.status(201).json(r);
});

// See what the parser makes of something, without creating anything.
router.post('/ingest/preview', (req, res) => {
  const b = req.body || {};
  res.json({ platform: MAIL.detectPlatform(b.from, b.subject), parsed: MAIL.parseEnquiry(b.text || '', b.subject) });
});

router.post('/ingest/:id/reviewed', (req, res) => {
  db.prepare('UPDATE mail_ingest SET reviewed=1 WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

// ---- FILES (v52): photos and documents, kept in OneDrive, shown here ----------
const LF = require('../utils/leadFiles');
const leadOr404 = (req, res) => { const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id); if (!l) res.status(404).json({ error: 'not found' }); return l; };
router.get('/:id/files', async (req, res) => {
  const l = leadOr404(req, res); if (!l) return;
  try { res.json({ ...(await LF.list(l)), canDelete: req.user.role === 'admin' }); }
  catch (e) { console.error('[files] list', e.message); res.status(502).json({ error: 'OneDrive could not be reached. Try again in a moment.' }); }
});
router.post('/:id/files/session', async (req, res) => {
  const l = leadOr404(req, res); if (!l) return;
  const name = String((req.body || {}).name || '').trim().slice(0, 150), size = +(req.body || {}).size || 0;
  if (!name) return res.status(400).json({ error: 'file name missing' });
  if (size > 250 * 1024 * 1024) return res.status(400).json({ error: 'That file is over 250 MB.' });
  try { res.json(await LF.session(l, name, req.user.name || req.user.username, String((req.body || {}).where || ''))); }
  catch (e) { console.error('[files] session', e.message); res.status(502).json({ error: 'OneDrive could not be reached. Try again in a moment.' }); }
});
for (const which of ['view', 'thumb']) router.get('/:id/files/:item/' + which, async (req, res) => {
  const l = leadOr404(req, res); if (!l) return;
  try {
    const m = await LF.owned(l, req.params.item); if (!m) return res.status(404).end();
    const od = require('../utils/onedrive');
    const r = await (which === 'thumb' ? od.thumbOf(m.id) : od.contentOf(m.id));
    if (!r.ok) return res.status(r.status === 404 ? 404 : 502).end();
    const kind = LF.kindOf(m.name, (m.file && m.file.mimeType) || '');
    res.setHeader('Content-Type', which === 'thumb' ? (r.headers.get('content-type') || 'image/jpeg')
      : kind === 'pdf' ? 'application/pdf' : (m.file && m.file.mimeType) || r.headers.get('content-type') || 'application/octet-stream');
    // Only photos, PDFs and video open in the page; anything else downloads, so an
    // uploaded HTML file can never run as part of the tool.
    res.setHeader('Content-Disposition', `${which === 'thumb' || ['image', 'pdf', 'video'].includes(kind) && !req.query.dl ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(m.name)}`);
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Cache-Control', 'private, max-age=3600');
    const len = r.headers.get('content-length'); if (len) res.setHeader('Content-Length', len);
    require('stream').Readable.fromWeb(r.body).on('error', () => res.end()).pipe(res);
  } catch (e) { console.error('[files] ' + which, e.message); if (!res.headersSent) res.status(502).end(); }
});
// Move a file to another quote revision (or back to "before the first quote").
router.post('/:id/files/:item/rev', async (req, res) => {
  const l = leadOr404(req, res); if (!l) return;
  try {
    const m = await LF.owned(l, req.params.item); if (!m) return res.status(404).json({ error: 'not found' });
    LF.setRev(l, m.id, (req.body || {}).rev); res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.delete('/:id/files/:item', async (req, res) => {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'admin only' });
  const l = leadOr404(req, res); if (!l) return;
  try {
    const m = await LF.owned(l, req.params.item); if (!m) return res.status(404).json({ error: 'not found' });
    await require('../utils/onedrive').removeItem(m.id);
    db.prepare('UPDATE leads SET files_count=MAX(0,COALESCE(files_count,1)-1) WHERE id=?').run(l.id);
    res.json({ ok: true });
  } catch (e) { res.status(502).json({ error: 'OneDrive could not be reached. Try again in a moment.' }); }
});

// ---- DOCUMENTATION (Step 3) --------------------------------------------------
// Drawings live in OneDrive, not in this database — the tool records that they arrived,
// how they came in, and the exact filename to save them under so the naming stays
// consistent. Replying goes back down the channel they arrived on.
function docFileName(l) {
  const clean = s => String(s || '').replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim();
  return `${clean(l.name)} - ${clean(l.address || l.suburb)}.pdf`;
}
router.get('/:id/docs', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  let a = {}; try { a = JSON.parse(l.call_answers || '{}'); } catch (e) {}
  const NAMES = { architectural: 'Architectural drawings', hydraulic: 'Hydraulic drawings',
    da: 'DA consent', landscape: 'Landscape plan' };
  const expected = (a.plans || []).filter(p => NAMES[p]).map(p => ({ key: p, label: NAMES[p] }));
  let got = []; try { got = JSON.parse(l.docs_received || '[]'); } catch (e) {}
  res.json({ expected, received: got, note: l.docs_note || '', channel: l.docs_channel || '',
    fileName: docFileName(l), allIn: expected.length > 0 && expected.every(e => got.includes(e.key)),
    fridays: CS.nextFridays(2) });
});
router.post('/:id/docs', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  const b = req.body || {};
  const got = Array.isArray(b.received) ? b.received : [];
  db.prepare("UPDATE leads SET docs_received=?, docs_note=?, docs_channel=?, updated_at=datetime('now') WHERE id=?")
    .run(JSON.stringify(got), b.note || '', b.channel || l.docs_channel || '', l.id);
  // Everything in? Move to Step 3 and book the visit.
  if (b.allIn) {
    db.prepare("UPDATE leads SET stage='docsin', status='Contacted', next_followup=?, updated_at=datetime('now') WHERE id=?")
      .run(nextDueFrom('docsin'), l.id);
  }
  db.prepare(`INSERT INTO lead_messages (id,lead_id,channel,stage,subject,body,sent_by,outcome,note)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(newId(), l.id, b.channel || 'note', 'docsin', null, null,
    req.user ? (req.user.name || req.user.username) : '', 'logged',
    `Drawings received: ${got.join(', ') || 'none'}${b.note ? ' — ' + b.note : ''}`);
  res.json({ ok: true, fileName: docFileName(l) });
});

// Reply on the same channel the drawings arrived on, offering the next two Fridays.
router.get('/:id/docs/reply', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  const f = CS.nextFridays(2);
  const first = String(l.name || 'there').trim().split(/\s+/)[0];
  const me = settingGet('company_contact_name') || (req.user ? req.user.name || req.user.username : 'Smit');
  const body = `Hi ${first},

Thank you for sending the drawings through. I have everything I need to come and take a look.

Site visits are Fridays. I have ${f[0].label} or ${f[1].label} available. Which suits you better, and is a morning or an afternoon easier for you?

We plan the route the day before, once all the visits for that day are in, so I will confirm your arrival window that afternoon. The visit takes about half an hour and there is no cost. Once I have measured up, the detailed quote will be with you within 48 hours.

Kind regards
${me}
Estate Landscapers
${require('../utils/leadTemplates').localPhone(settingGet('company_phone') || '')}`;
  res.json({ subject: 'Your drawings — booking your site visit', body,
    channel: l.docs_channel || 'email', fridays: f });
});

// Client said no after hearing the ballpark. This needs a definite no, not a maybe.
router.post('/:id/disqualify', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  const b = req.body || {};
  if (!b.confirmed) return res.status(400).json({ error: 'Needs a definite no from the client before closing this out.' });
  db.prepare("UPDATE leads SET stage='disqualified', status='Lost', next_followup=NULL, declined_reason=?, updated_at=datetime('now') WHERE id=?")
    .run(b.reason || 'Client declined after ballpark', l.id);
  if (l.quote_id) { try { db.prepare("UPDATE quotes SET link_off=1 WHERE id=?").run(l.quote_id); } catch (e) {} }
  db.prepare(`INSERT INTO lead_messages (id,lead_id,channel,stage,subject,body,sent_by,outcome,note)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(newId(), l.id, 'note', 'disqualified', null, null,
    req.user ? (req.user.name || req.user.username) : '', 'logged', 'Disqualified — ' + (b.reason || ''));
  res.json({ ok: true });
});

// Lost / closed leads whose OneDrive folders can be cleared out.
router.get('/cleanup/onedrive', (req, res) => {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'admin only' });
  const rows = db.prepare("SELECT * FROM leads WHERE status='Lost' AND docs_received IS NOT NULL AND docs_received <> '[]'").all();
  res.json(rows.map(l => ({ id: l.id, name: l.name, address: l.address, fileName: docFileName(l),
    reason: l.declined_reason || 'closed', closedAt: l.updated_at })));
});

// ---- CALL SCRIPT -------------------------------------------------------------
const CS = require('../utils/callScript');

router.get('/sources', (req, res) => {
  const { groups, REFERRAL } = require('../utils/sources');
  res.json({ groups: groups(), referral: REFERRAL });
});
router.get('/call/script', (req, res) => {
  res.json({ steps: CS.STEPS, sizes: CS.SIZES, thresholds: CS.T(), fridays: CS.nextFridays(2), prefs: VISITS.PREFS, slots: [] });
});

// Everything the rep has tapped so far, plus the live ballpark.
router.post('/:id/call', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  const a = (req.body || {}).answers || {};
  db.prepare("UPDATE leads SET call_answers=?, updated_at=datetime('now') WHERE id=?").run(JSON.stringify(a), l.id);
  const bp = CS.ballpark(a);
  res.json({ ok: true, ballpark: bp, script: CS.ballparkScript(bp, a) });
});

router.get('/:id/call', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  let a = {}; try { a = JSON.parse(l.call_answers || '{}'); } catch (e) {}
  const bp = CS.ballpark(a);
  res.json({ answers: a, ballpark: bp, script: CS.ballparkScript(bp, a), fridays: CS.nextFridays(2) });
});

// Finish the call: write the follow-up, move the lead, diarise the next step.
router.post('/:id/call/finish', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  const b = req.body || {};
  const a = b.answers || {};
  const bp = CS.ballpark(a);
  const who = req.user ? (req.user.name || req.user.username) : '';
  const first = String(l.name || 'there').trim().split(/\s+/)[0];
  const me = settingGet('company_contact_name') || who || 'Smit';
  const phone = settingGet('company_phone') || '';

  let stage = l.stage || 'noanswer', status = l.status, next = null, msg = '', subject = '';

  if (b.outcome && b.outcome !== 'talk') {
    const map = { callback: 'callback', noanswer: 'noanswer', notint: 'closeout', wrong: 'closeout' };
    stage = map[b.outcome] || stage;
    if (b.outcome === 'callback') { next = b.callbackDate || null; msg = `Hi ${first},\n\nThank you for taking my call. I will give you a ring back ${b.callbackWhen || 'as arranged'}.\n\nTalk soon\n${me}\nEstate Landscapers\n${phone}`; }
    if (b.outcome === 'noanswer') { const d = new Date(); d.setDate(d.getDate() + 1); next = d.toISOString().slice(0, 10);
      msg = `Hi ${first},\n\nI tried calling about your enquiry. When would suit for a quick chat?\n\nKind regards\n${me}\nEstate Landscapers\n${phone}`; }
    if (b.outcome === 'notint') { status = 'Lost'; msg = `Hi ${first},\n\nNo problem at all. I will close it off. If it comes back around, just give me a call.\n\nBest wishes\n${me}\nEstate Landscapers\n${phone}`; }
    if (b.outcome === 'wrong') { status = 'Lost'; msg = ''; }
  } else if (bp.decline) {
    stage = 'closeout'; status = 'Lost';
    db.prepare('UPDATE leads SET declined_reason=? WHERE id=?').run(bp.reason, l.id);
    msg = `Hi ${first},\n\nThank you for your time on the phone. As we discussed, with the access under 800mm we can't get machinery down the side, so it isn't a job we're able to take on.\n\nIf the access can be opened up at all, give me a call and we'll take another look.\n\nBest wishes\n${me}\nEstate Landscapers\n${phone}`;
    subject = 'Your landscaping enquiry — Estate Landscapers';
  } else if (b.visitOutcome === 'booked' && b.visitDate) {
    stage = 'confirm'; status = 'Contacted'; next = b.visitDate;
    const vp = VISITS.cleanPref(b.visitPref || b.visitTime);
    // Same calendar row the Book button writes, so a visit booked on the call shows up
    // on the calendar. Previously the script set the lead's date and wrote the email but
    // never touched site_visits — the visit existed in the message and nowhere else.
    const existing = db.prepare("SELECT id FROM site_visits WHERE lead_id=? AND status='booked'").get(l.id);
    if (existing) db.prepare("UPDATE site_visits SET visit_date=?, pref=?, visit_time='', win_from=NULL, win_to=NULL, win_sent_at=NULL, updated_at=datetime('now') WHERE id=?").run(b.visitDate, vp, existing.id);
    else db.prepare(`INSERT INTO site_visits (id,lead_id,quote_id,visit_date,visit_time,pref,note,booked_by) VALUES (?,?,?,?,'',?,?,?)`)
      .run(newId(), l.id, l.quote_id || null, b.visitDate, vp, 'Booked on the discovery call', req.user ? (req.user.name || req.user.username) : '');
    db.prepare(`INSERT INTO lead_messages (id,lead_id,channel,stage,subject,body,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(newId(), l.id, 'note', 'visitbooked', null, null, req.user ? (req.user.name || req.user.username) : '', 'logged',
        `Site visit booked ${b.visitDate}${vp ? ' · prefers ' + VISITS.prefWord(vp) : ''} (on the call)`);
    const d = new Date(b.visitDate + 'T00:00:00').toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long' });
    const prefLine = vp ? ` I have noted that ${VISITS.prefWord(vp) === 'morning' ? 'a morning' : 'an afternoon'} suits you best and we will do our best to fit that in.` : '';
    const plansWanted = (a.plans || []).filter(p => ['architectural', 'hydraulic', 'da', 'landscape'].includes(p));
    const pn = { architectural: 'architectural drawings', hydraulic: 'hydraulic drawings', da: 'DA consent', landscape: 'landscape plan' };
    const plansLine = plansWanted.length
      ? `\n\nBefore then, could you send through the ${plansWanted.map(p => pn[p]).join(' and the ')}? It means I can give you a proper number on the day rather than going away to work it out.`
      : '';
    const range = bp.tooUnknown ? '' : `\n\nFrom what you've told me it would usually land somewhere between $${bp.incLo.toLocaleString()} and $${bp.incHi.toLocaleString()} including GST. That's indicative only and subject to the site visit, final measurements and finish selections.${bp.exc.length ? ` It excludes: ${bp.exc.join('; ')}.` : ''}`;
    msg = `Hi ${first},\n\nThank you for your time on the phone just now.\n\nI have booked your site visit for ${d}, to measure up and take a proper look.${prefLine}\n\nWe plan the route the day before, once all the visits for that day are in, so you will get your arrival window by email and text that afternoon.${range}${plansLine}\n\nAny questions in the meantime, just give me a call.\n\nKind regards\n${me}\nEstate Landscapers\n${phone}`;
    subject = `Site visit ${d} — Estate Landscapers`;
  } else {
    stage = 'details'; status = 'Contacted';
    const d = new Date(); d.setDate(d.getDate() + 2); next = d.toISOString().slice(0, 10);
    msg = `Hi ${first},\n\nThank you for your time on the phone. I will follow up shortly about getting out to measure up.\n\nKind regards\n${me}\nEstate Landscapers\n${phone}`;
    subject = 'Following up — Estate Landscapers';
  }

  // Address captured on the call goes onto the record — the calendar, the site PO and
  // the quote all read it from here. Suburb is filled in only if the record had none, so
  // a hipages "Burraneer, 2230" isn't overwritten by a guess.
  const addr = String(a.siteAddress || '').trim();
  if (addr && addr !== (l.address || '')) {
    let suburb = l.suburb || '';
    if (!suburb) suburb = suburbFromAddress(addr);
    db.prepare("UPDATE leads SET address=?, suburb=?, updated_at=datetime('now') WHERE id=?").run(addr, suburb, l.id);
    l.address = addr; l.suburb = suburb;
  }
  const sets = ['stage=?', 'status=?', 'next_followup=?', 'call_answers=?'];
  const vals = [stage, status, next, JSON.stringify(a)];
  if (a.source) { sets.push('source=?'); vals.push(a.source); }
  if (b.referredBy) { sets.push('referred_by=?'); vals.push(b.referredBy); }
  if (a.propertyType) { sets.push('job_type=?'); vals.push((a.scope || []).join(', ') || l.job_type); }
  vals.push(l.id);
  db.prepare(`UPDATE leads SET ${sets.join(',')}, updated_at=datetime('now') WHERE id=?`).run(...vals);

  db.prepare(`INSERT INTO lead_messages (id,lead_id,channel,stage,subject,body,sent_by,outcome,note)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(newId(), l.id, 'call', stage, null, null, who, 'logged',
    bp.decline ? 'DECLINED — ' + bp.reason : 'Call completed via script');

  res.json({ ok: true, stage, status, nextFollowup: next, message: msg, subject, ballpark: bp, declined: !!bp.decline });
});

// The message for a lead at a given stage, ready to edit and send.
router.get('/:id/message', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  const stage = req.query.stage || l.stage || 'call1';
  // The quote the client should be reading is the latest revision, not the first one linked.
  let quoteLink = '', quoteNumber = '';
  if (l.quote_id) {
    const q = latestRevision({ id: l.quote_id }) || db.prepare('SELECT token, quote_number FROM quotes WHERE id=?').get(l.quote_id);
    if (q) { quoteLink = `${req.protocol}://${req.get('host')}/q/${q.token}`; quoteNumber = q.quote_number || ''; }
  }
  // A visit message with no date typed in uses the visit that is actually booked.
  let date = req.query.date, time = req.query.time;
  let extra = {};
  try { const v = nextVisit(l.id); if (v) { if (!date) date = v.date;
    if (v.pref) extra.prefline = ` I have noted that ${v.pref === 'AM' ? 'a morning' : 'an afternoon'} suits you best, and we will do our best to fit that in.`;
    if (v.from) { extra.from = v.from; extra.to = v.to; } } } catch (e) {}
  let estLink = ''; try { estLink = String(settingGet('est_url') || '').split('?')[0]; } catch (e) {}
  const msg = buildMessage({ lead: l, stage, sender: req.user ? (req.user.name || req.user.username) : '',
    date, time, quoteLink, quoteNumber, estLink, extra });
  // Australian mobiles: 04xx -> 614xx for WhatsApp's international format.
  const digits = String(l.phone || '').replace(/[^\d+]/g, '');
  let intl = digits.replace(/^\+/, '');
  if (intl.charAt(0) === '0') intl = '61' + intl.slice(1);
  const usable = digits.replace(/\D/g, '').length >= 8;
  res.json({ ...msg, stage, quoteLink,
    phoneOk: usable, emailOk: !!l.email,
    waUrl: usable ? `https://wa.me/${intl}?text=${encodeURIComponent(msg.body)}` : null,
    smsUrl: usable ? `sms:${digits}?&body=${encodeURIComponent(msg.sms || msg.body)}` : null });
});

// Record what was sent. WhatsApp and SMS hand off to the phone, so the tool logs what
// it prepared; email is actually sent here.
router.post('/:id/message', async (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  const b = req.body || {};
  const channel = ['whatsapp', 'sms', 'email', 'call', 'note'].includes(b.channel) ? b.channel : 'note';
  const who = req.user ? (req.user.name || req.user.username) : '';
  let outcome = 'logged';
  const msgId = newId();      // fixed before sending so the tracking pixel can point at it

  if (channel === 'email') {
    const { sendMail, validateEmail } = require('../utils/email');
    const to = String(b.to || l.email || '').trim();
    const bad = validateEmail(to);
    if (bad) return res.status(400).json({ error: bad, field: 'to' });
    const { shell, esc } = require('../utils/quoteEmail');
    const { signatureHtml } = require('../utils/quoteEmail');
    // The message ends "Thanks / name / Estate Landscapers / phone". In an email the styled
    // signature follows straight after "Thanks", so the plain name and number are left off.
    const { forEmail, localPhone } = require('../utils/leadTemplates');
    const plainSign = [String(who || 'Smit').trim().split(/\s+/)[0], 'Estate Landscapers', localPhone(settingGet('company_phone') || '')].filter(Boolean).join('\n');
    const html = shell(forEmail(b.body, plainSign).split(/\n{2,}/).map(p => `<p style="margin:0 0 14px;">${esc(p).replace(/\n/g, '<br>')}</p>`).join('') + signatureHtml());
    try {
      await sendMail({ to, subject: b.subject || 'Estate Landscapers', html, track: msgId });
      outcome = 'sent';
      if (!l.email) db.prepare('UPDATE leads SET email=? WHERE id=?').run(to, l.id);
    } catch (e) {
      // v66: a failed send is on the History as failed. The lead does not move.
      try { require('../utils/mailLog').logEmail({ id: msgId, lead: l, stage: l.stage, subject: b.subject || 'Estate Landscapers', body: b.body, by: who, ok: false, reason: e.message, note: `Email to ${to}` }); } catch (e2) {}
      return res.status(502).json({ error: e.message, hint: e.hint });
    }
  }
  // A text sent from the tool itself (send:true). Without it, 'sms' only records that the
  // rep texted from their own phone, exactly as before.
  if (channel === 'sms' && b.send) {
    const r = await require('../utils/sms').send({ type: 'manual', lead: l, to: b.to || l.phone, body: b.body, by: who, history: false });
    if (!r.ok) {
      // v66: an attempted text that did not go is on the History as failed. 'off' and 'not connected' never attempted it.
      if (!['off', 'unconfigured'].includes(r.status)) { try { db.prepare('INSERT INTO lead_messages (id,lead_id,channel,stage,subject,body,sent_by,outcome,note,fail_reason) VALUES (?,?,?,?,?,?,?,?,?,?)').run(newId(), l.id, 'sms', l.stage || null, null, b.body || null, who, 'failed', 'Text message · NOT SENT: ' + (r.error || r.status), r.error || r.status); } catch (e2) {} }
  if (!r.ok) return res.status(r.status === 'off' || r.status === 'unconfigured' ? 409 : 502).json({ error: r.status === 'held' ? 'Trial mode: this number is not on the trial list, so the text was not sent.' : (r.error || 'The text could not be sent.'), hint: r.hint, smsStatus: r.status });
    }
    outcome = 'sent';
  }
  // A human reached out: a pending code email is no longer wanted.
  if (['call', 'whatsapp', 'sms', 'email'].includes(channel)) { try { require('../utils/estimator').cancelPending(l.id, 'lead contacted by ' + who); } catch (e) {} }

  db.prepare(`INSERT INTO lead_messages (id,lead_id,channel,stage,subject,body,sent_by,outcome,note)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(msgId, l.id, channel, b.stage || l.stage || null,
    b.subject || null, b.body || null, who, outcome, b.note || null);

  // Advance the lead and diarise the next action automatically — this is what makes
  // follow-up consistent. The user never sets a reminder by hand.
  const doneStage = b.stage || l.stage || 'noanswer';
  const sets = ['stage=?'], vals = [doneStage];
  // An explicit date (a booked call-back, a site visit) always wins over the default gap.
  const explicit = b.nextFollowup !== undefined ? b.nextFollowup : undefined;
  const auto = nextDueFrom(doneStage);
  sets.push('next_followup=?'); vals.push(explicit !== undefined ? (explicit || null) : auto);
  if (b.status) { sets.push('status=?'); vals.push(b.status); }
  if (b.reason) { sets.push('declined_reason=?'); vals.push(String(b.reason).slice(0, 120)); }
  vals.push(l.id);
  db.prepare(`UPDATE leads SET ${sets.join(',')}, updated_at=datetime('now') WHERE id=?`).run(...vals);
  console.log(`[lead] ${channel} on ${l.name} by ${who} (${outcome})`);
  res.status(201).json({ ok: true, outcome });
});

// ---- closing an enquiry out, with an optional close-out email -------------------------
// The reason is suggested from the online ballpark (too small under close_small_under, too
// large over close_large_over, both in Settings); the rep can pick another. Every template
// is editable before it goes. The email is sent through the same sender and signature as
// every other lead email, and logged on the lead.
const CLOSE_REASONS = [
  { id: 'small',     label: 'Too small for us',           stage: 'lost' },
  { id: 'large',     label: 'Too large for us right now', stage: 'lost' },
  { id: 'fit',       label: 'Not the right fit',          stage: 'lost' },
  { id: 'declined',  label: 'Client not proceeding',      stage: 'lost' },
  { id: 'nocontact', label: 'No contact / no reply',      stage: 'closeout' },
  { id: 'other',     label: 'Other',                      stage: 'lost' },
];
function closeTemplates(l, me) {
  const first = String(l.name || 'there').trim().split(/\s+/)[0];
  const suburb = String(l.suburb || l.address || '').split(',')[0].trim();
  const proj = suburb ? `your ${suburb} project` : 'your landscaping project';
  let viaEstimator = false; try { viaEstimator = !!(JSON.parse(l.call_answers || '{}') || {})._estimator; } catch (e) {}
  const opener = `Hi ${first},\n\n${me} from Estate Landscapers here. Thank you for ${viaEstimator ? 'completing the online estimate for' : 'getting in touch about'} ${proj}, and for the detail you put into it.`;
  const close = `Thank you again for your time, and all the best with the project.\n\nKind regards`;
  const subject = `Your landscaping enquiry${l.enquiry_ref ? ' ' + l.enquiry_ref : ''}, Estate Landscapers`;
  const size = why => `${opener}\n\nHaving looked through everything, we don't think we're the right fit for this one. ${why} We'd rather say so now than have you waiting on a quote that wouldn't serve you well.\n\nIf it helps, we're glad to point you towards a landscaper better matched to the job, or answer a quick question if you're weighing up options. Just reply to this email.\n\n${close}`;
  return {
    small: { subject, body: size('It is a smaller project than our crews and setup are built around, and a job this size deserves a team that is geared to it.') },
    large: { subject, body: size('It is a larger project than we can take on at the moment, and we would not want to commit to something we could not deliver to our usual standard.') },
    fit: { subject, body: size('Our crews and setup are geared to a particular kind of project, and this one sits outside that.') },
    declined: { subject, body: `${opener}\n\nThanks for letting us know you won't be going ahead for now. No problem at all, and we'll close the enquiry off at our end.\n\nIf plans change down the track, just reply to this email and we'll pick it straight back up.\n\n${close}` },
    nocontact: { subject, body: `Hi ${first},\n\n${me} from Estate Landscapers here. We've tried to reach you a few times about ${proj} without any luck, so we'll close the enquiry off for now rather than keep calling.\n\nIf the timing is better later, just reply to this email or give us a call and we'll pick it straight back up.\n\n${close}` },
    other: { subject, body: `${opener}\n\nHaving looked through everything, we don't think we're the right fit for this one, and we'd rather say so now than keep you waiting.\n\nIf it helps, we're glad to point you towards a landscaper better matched to the job. Just reply to this email.\n\n${close}` },
  };
}
router.get('/:id/closeout', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  const me = settingGet('company_contact_name') || (req.user && (req.user.name || req.user.username)) || 'Smit';
  let a = {}; try { a = JSON.parse(l.call_answers || '{}') || {}; } catch (e) {}
  const bp = CS.ballpark(a);
  const small = +(settingGet('close_small_under') || 10000), large = +(settingGet('close_large_over') || 300000);
  let suggested = null, ballpark = null;
  if (!bp.decline && !bp.tooUnknown && bp.incHi) {
    ballpark = { lo: bp.incLo, hi: bp.incHi };
    if (bp.incHi < small) suggested = 'small'; else if (bp.incLo > large) suggested = 'large';
  }
  // v63: a text can go with (or instead of) the email. One wording per reason, from Editor → Settings → Text messages.
  const SMS = require('../utils/sms');
  const suburb = String(l.suburb || l.address || '').split(',')[0].trim();
  const texts = {};
  CLOSE_REASONS.forEach(r => { const k = 'close_' + r.id; texts[r.id] = SMS.shape(SMS.firstName(l.name), SMS.fill(SMS.textOf(k), { first: SMS.firstName(l.name), project: suburb && !/\d/.test(suburb) ? `your ${suburb} project` : 'your landscaping project', ref: l.enquiry_ref || '', phone: SMS.companyPhone() }), SMS.closeOf(k)); });
  const mobileOk = !!SMS.mobile(l.phone), smsMode = SMS.mode();
  res.json({ reasons: CLOSE_REASONS, suggested, ballpark, thresholds: { small, large }, templates: closeTemplates(l, me), canEmail: !!l.email, email: l.email || '',
    texts, canSms: mobileOk && SMS.configured() && smsMode !== 'off', phone: l.phone || '',
    smsWhy: !mobileOk ? 'no mobile number on this lead' : !SMS.configured() ? 'text messages are not connected' : smsMode === 'off' ? 'text messages are switched off in Editor → Settings' : smsMode === 'trial' ? 'trial mode: only sent to numbers on the trial list' : '' });
});
router.post('/:id/close', async (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  const b = req.body || {};
  const r = CLOSE_REASONS.find(x => x.id === b.reason) || CLOSE_REASONS[5];
  const who = req.user ? (req.user.name || req.user.username) : '';
  let a = {}; try { a = JSON.parse(l.call_answers || '{}') || {}; } catch (e) {}
  const bp = CS.ballpark(a);
  const bpNote = (!bp.decline && !bp.tooUnknown && bp.incHi) ? ` (ballpark $${bp.incLo.toLocaleString()} to $${bp.incHi.toLocaleString()})` : '';
  const reason = (r.label + (b.note ? ': ' + String(b.note).slice(0, 80) : '') + bpNote).slice(0, 160);
  let emailed = null;
  if (b.sendEmail) {
    const { sendMail, validateEmail } = require('../utils/email');
    const to = String(b.to || l.email || '').trim();
    const bad = validateEmail(to);
    if (bad) return res.status(400).json({ error: bad, field: 'to' });
    const { shell, esc, signatureHtml } = require('../utils/quoteEmail');
    const html = shell(String(b.body || '').split(/\n{2,}/).map(p => `<p style="margin:0 0 14px;">${esc(p).replace(/\n/g, '<br>')}</p>`).join('') + signatureHtml());
    const msgId = newId();
    try {
      const sent = await sendMail({ to, subject: b.subject || 'Your landscaping enquiry', html, track: msgId });
      if (sent && sent.skipped) throw new Error(sent.reason);
      emailed = to;
    } catch (e) {
      try { require('../utils/mailLog').logEmail({ id: msgId, lead: l, stage: l.stage, subject: b.subject || 'Your landscaping enquiry', body: b.body, by: who, ok: false, reason: e.message, note: 'Close-out email: ' + r.label + ' · lead not closed' }); } catch (e2) {}
      return res.status(502).json({ error: e.message, hint: e.hint });
    }
    db.prepare(`INSERT INTO lead_messages (id,lead_id,channel,stage,subject,body,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(msgId, l.id, 'email', r.stage, b.subject || null, b.body || null, who, 'sent', 'Close-out email: ' + r.label);
  }
  // v63: the close-out text. Sent before the lead is marked closed so it is logged against the step it was at.
  let texted = null, textError = null;
  if (b.sendSms) {
    try {
      const t = await require('../utils/sms').send({ type: 'close_' + r.id, lead: l, body: String(b.sms || '').slice(0, 800), by: who || 'office' });
      if (t.ok) texted = l.phone; else textError = t.error || (t.status === 'held' ? 'held (trial mode or daily limit)' : 'not sent');
    } catch (e) { textError = e.message; }
  }
  db.prepare("UPDATE leads SET stage=?, status='Lost', next_followup=NULL, declined_reason=?, stage_override=NULL, override_snapshot=NULL, parked=0, updated_at=datetime('now') WHERE id=?").run(r.stage, reason, l.id);
  if (l.quote_id) { try { db.prepare("UPDATE quotes SET lost_at=COALESCE(lost_at, datetime('now')), lost_reason=COALESCE(lost_reason, ?), link_off=1, updated_at=datetime('now') WHERE id=? AND status<>'accepted'").run(reason, l.quote_id); } catch (e) {} }
  try { require('../utils/estimator').cancelPending(l.id, 'lead closed'); } catch (e) {}
  db.prepare('INSERT INTO lead_messages (id,lead_id,channel,stage,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?)')
    .run(newId(), l.id, 'note', r.stage, who, 'logged', 'Closed: ' + reason + (emailed ? ' · close-out email sent' : '') + (texted ? ' · close-out text sent' : '') + (textError ? ' · text NOT sent: ' + textError : ''));
  res.json({ ok: true, stage: r.stage, reason, emailed, texted, textError });
});

// Reopen a closed enquiry. It goes back to the step it had reached before it was closed,
// with a follow-up due today, and its quote (closed along with it) is reopened too.
const CLOSED_STAGES = ['lost', 'closeout', 'disqualified'];
function reopenLead(l, who) {
  const { normalise, stageById: sb } = require('../utils/leadTemplates');
  // The last step recorded in its history before any closing step.
  const hist = db.prepare("SELECT stage FROM lead_messages WHERE lead_id=? AND stage IS NOT NULL AND stage<>'' ORDER BY created_at DESC, rowid DESC").all(l.id)
    .map(r => normalise(r.stage)).filter(st => !CLOSED_STAGES.includes(st) && st !== 'won' && sb(st).id === st);
  const back = hist[0] || 'call1';
  const today = require('../utils/refs').sydneyParts().ymd;
  let quoteNote = '';
  if (l.quote_id) {
    try {
      const q = db.prepare('SELECT id, quote_number, status, lost_at FROM quotes WHERE id=?').get(l.quote_id);
      if (q && q.status !== 'accepted' && q.lost_at) {
        db.prepare("UPDATE quotes SET lost_at=NULL, lost_reason=NULL, link_off=0, updated_at=datetime('now') WHERE id=?").run(q.id);
        quoteNote = ` · quote ${q.quote_number} reopened and its link switched back on`;
      }
    } catch (e) {}
  }
  db.prepare("UPDATE leads SET stage=?, status=?, next_followup=?, declined_reason=NULL, stage_override=NULL, override_snapshot=NULL, parked=0, updated_at=datetime('now') WHERE id=?")
    .run(back, l.quote_id ? 'Quoted' : 'Contacted', today, l.id);
  // Let the evidence have the last word (a live quote puts it in Step 4, drawings in Step 3).
  const now = syncLeadStage(db.prepare('SELECT * FROM leads WHERE id=?').get(l.id));
  const label = sb(now.stage).label;
  db.prepare('INSERT INTO lead_messages (id,lead_id,channel,stage,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?)')
    .run(newId(), l.id, 'note', now.stage, who, 'logged', `Reopened — back at "${label}"${l.declined_reason ? ' · was closed as: ' + l.declined_reason : ''}${quoteNote}`);
  return { ok: true, stage: now.stage, label };
}
router.reopenLead = reopenLead;          // a repeat enquiry reopens a recently closed lead (utils/leadDedupe.js)
router.post('/:id/reopen', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  if (l.status !== 'Lost') return res.status(409).json({ error: 'This enquiry is not closed.' });
  res.json(reopenLead(l, req.user ? (req.user.name || req.user.username) : ''));
});

// The sample-quote message for this lead: link to the current sample plus wording the rep
// can send from the enquiry with WhatsApp, Email or SMS exactly like any other message.
router.get('/:id/sample-message', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  const s = db.prepare("SELECT * FROM quotes WHERE COALESCE(is_sample,0)=1 AND COALESCE(link_off,0)=0 ORDER BY created_at DESC LIMIT 1").get();
  if (!s) return res.status(404).json({ error: 'No sample quote yet. Open a quote and use "Make sample copy" first.' });
  const first = String(l.name || 'there').trim().split(/\s+/)[0];
  const me = settingGet('company_contact_name') || (req.user && (req.user.name || req.user.username)) || 'Smit';
  const phone = settingGet('company_phone') || '';
  const link = `${req.protocol}://${req.get('host')}/q/${s.token}`;
  res.json({ ok: true, link, quoteNumber: s.quote_number,
    subject: 'How our quotes work — a sample from Estate Landscapers',
    message: `Hi ${first},\n\nGood to meet you today. Here's a sample of how our quotes work — it's an example job in Cronulla, not yours, so the numbers won't match your project:\n\n${link}\n\nHave a play with the Essential, Premium and Luxe packages to see how the scope and price change. Your own quote will arrive the same way within 48 hours of the site visit.\n\n${me}\n${phone}` });
});

// "Not a fit" reply — for small jobs, or any job we choose not to quote. Loaded into the
// lead's send box; the lead closes (reason "Not a fit") only when it is actually sent.
router.get('/:id/not-a-fit-message', (req, res) => {
  const l = db.prepare('SELECT * FROM leads WHERE id=?').get(req.params.id);
  if (!l) return res.status(404).json({ error: 'not found' });
  const first = String(l.name || 'there').trim().split(/\s+/)[0];
  const suburb = String(l.suburb || '').split(',')[0].trim();
  const ref = l.enquiry_ref || '';
  const phone = settingGet('company_phone') || '0414 147 008';
  const contact = settingGet('company_email') || 'enquiry@estatelandscapers.com.au';
  res.json({ ok: true,
    subject: `Your landscaping enquiry${ref ? ' ' + ref : ''}`,
    message: `Hi ${first},\n\n`
      + `Thank you for getting in touch with Estate Landscapers about your project${suburb ? ' in ' + suburb : ''}, and for taking the time to send the details.\n\n`
      + `Having looked at what's involved, we're not the right fit for this one. We build complete landscape packages, and our crews and machinery are scheduled around that scale of work, which means we couldn't give a job of this size the value it deserves.\n\n`
      + `We'd rather tell you that now than keep you waiting. If your plans grow into a larger package, or you're planning a new build or a full yard, we'd be glad to hear from you again: just reply to this email${ref ? ' with your reference, ' + ref : ''}.\n\n`
      + `All the best with the project,\n\nEstate Landscapers\n${contact} · ${phone}` });
});

router.get('/:id/history', (req, res) => {
  const rows = db.prepare('SELECT * FROM lead_messages WHERE lead_id=? ORDER BY created_at DESC, rowid DESC').all(req.params.id);
  const opens = require('../utils/estimator').opensFor(rows.filter(r => r.channel === 'email' && r.outcome === 'sent').map(r => r.id));
  res.json(rows.map(r => ({ id: r.id, channel: r.channel, stage: r.stage, subject: r.subject,
    body: r.body, sentBy: r.sent_by, outcome: r.outcome, note: r.note, at: r.created_at,
    quoteId: r.quote_id || null, failReason: r.fail_reason || null, bounce: r.bounce_kind || null, backfilled: !!r.backfilled,
    opens: r.channel === 'email' && r.outcome === 'sent' && !r.backfilled ? (opens[r.id] || { count: 0 }) : null })));
});
// The email funnel for the Leads tab: sent → opened → code used → ballpark → booked.
router.get('/estimator-funnel', (req, res) => {
  res.json(require('../utils/estimator').funnel(parseInt(req.query.days, 10) || 30));
});

module.exports = router;
