// Client-facing API. Cost/margin never touches this code path.
const express = require('express');
const { db, settingGet } = require('../db');
const { newId } = require('../utils/ids');
const { TIERS, resolveItem, lineTotal, surchargeAmount, surchargeList } = require('../utils/pricing');
const { costQuote: cq2 } = require('../utils/costing');

// What sets Estate apart — shown on the client link above the price.
function credentials() {
  return {
    projects: settingGet('projects_delivered') || '300+',
    stars: settingGet('rating_stars') || '5.0',
    ratingSource: settingGet('rating_source') || 'Google',
    ratingCount: settingGet('rating_count') || '',
    licence: settingGet('company_lic') || '',
    association: settingGet('association_line') || '',
  };
}
const ESTATE_STANDARD = [
  { n: '01', title: 'Clear scope. Clear pricing.',
    body: 'A cheaper quote becomes an expensive project when works are excluded, underestimated or left unclear. You see what is included, what is excluded and what has been assumed — before construction begins.',
    commit: 'Transparency from quotation to completion.' },
  { n: '02', title: 'Precision from the ground up',
    body: 'Levels, drainage, excavation, compaction, reinforcement and soil preparation decide how a landscape performs years later — not the finish you see on handover day.',
    commit: 'Build it properly, not just beautifully.' },
  { n: '03', title: 'Quality without shortcuts',
    body: 'Straight lines. Correct levels. Clean finishes. Proper preparation. We would rather address something during construction than leave it for you to discover later.',
    commit: 'Quality is part of the process, not inspected in at the end.' },
  { n: '04', title: 'Professional project management',
    body: 'Earthworks, retaining, drainage, concrete, paving, fencing, turf and planting — coordinated by one organised team, so you deal with us rather than managing numerous trades.',
    commit: 'We manage the project so you don\'t have to manage us.' },
  { n: '05', title: 'Compliance & construction confidence',
    body: 'We treat landscaping as a construction service. Where drawings, engineering, approvals or certification are required, we identify them and bring in the right professionals.',
    commit: 'If something needs doing properly, we plan for it properly.' },
  { n: '06', title: 'We stand behind our work',
    body: 'We review the completed works with you, hand over care and maintenance information, and address any legitimate workmanship issue professionally.',
    commit: 'Proud of the project years later, not just on handover day.' },
];
const { sendMail } = require('../utils/email');
const { buildSignedPdf, sydneyTime } = require('../utils/signedPdf');
const { costQuote } = require('../utils/costing');

const router = express.Router();
const getPI = id => id ? db.prepare('SELECT * FROM price_items WHERE id=?').get(id) : null;
const getQ = t => db.prepare('SELECT * FROM quotes WHERE token=?').get(t);

// Totals for the configuration the client ACTUALLY accepted — the package plus any per-line
// changes they made ("Standard with 3 changes"). The contract price was previously taken
// from the plain package total, so a client who upgraded three items signed a PDF whose
// line items added to more than its own Contract Price. Surcharges are recomputed on the
// selected lines too, since a percentage of a different base is a different number.
function acceptedTotals(q) {
  const cq = costQuote(q);
  const scope1 = cq.selected.sell;
  const lineBases = {};
  (cq.perLine || []).forEach(l => { const tt = l.tiers[l.selected] || {}; lineBases[l.id] = { full: tt.sell || 0, labour: tt.labourValue || 0 }; });
  const scope2 = clientView(q).scope2Total;   // same figure the client page shows
  const applied = JSON.parse(q.applied_surcharges || '[]');
  const sur = surchargeAmount(applied, scope1 + scope2, lineBases);
  const grandExGst = scope1 + sur + scope2;
  return { scope1, sur, scope2, grandExGst, grandIncGst: grandExGst * 1.1, mixed: cq.mixed, changes: cq.changes || [] };
}

function clientView(q) {
  // An internal preview of an unsent quote shows what the Pricing sheet says now.
  try { require('../utils/pricing').syncDraftLocks(q); } catch (e) {}
  // A quote becomes an "earlier version" only once a newer revision has actually gone to the
  // client (sent, opened or signed). While the newer one is still a draft on our side, this
  // one is the client's current quote and stays fully live.
  const newer = newerIssued(q);
  const laterRev = newer ? 1 : 0;
  const validUntil = new Date(new Date(q.quote_date).getTime() + q.validity_days * 86400000);
  const expired = !q.is_sample && Date.now() > validUntil.getTime() && q.status !== 'accepted';

  const items = db.prepare('SELECT * FROM quote_items WHERE quote_id=? ORDER BY scope, sort_order, rowid').all(q.id);
  const applied = JSON.parse(q.applied_surcharges || '[]');
  const scope1 = [], scope2 = [];
  const tierTotals = { Basic: 0, Standard: 0, Premium: 0 };
  let s2 = 0;
  items.forEach(it => {
    const pi = getPI(it.price_item_id);
    const perTier = {};
    TIERS.forEach(t => { const r = resolveItem(it, pi, t); perTier[t] = { spec: r.spec, price: lineTotal(it, r, t), rate: r.rate }; });
    const anyR = resolveItem(it, pi, 'Standard');
    // Where the same deliverable appears more than once (three retaining walls on one
    // property), the client needs to tell them apart — otherwise it reads as three identical
    // charges. Code becomes RW-1/RW-2 and the location is appended to the name.
    const sibCount = it.price_item_id
      ? db.prepare('SELECT COUNT(*) n FROM quote_items WHERE quote_id=? AND price_item_id=?').get(q.id, it.price_item_id).n
      : 1;
    const multi = sibCount > 1 || (it.instance_no && it.instance_no > 1);
    const dispCode = multi ? `${anyR.code}-${it.instance_no || 1}` : anyR.code;
    const dispName = multi && it.location_note ? `${anyR.name} — ${it.location_note}` : anyR.name;
    const row = {
      code: dispCode, name: dispName, unit: anyR.unit, behaviour: anyR.behaviour,
      locationNote: it.location_note || '',
      description: it.desc_override || (pi ? pi.description : '') || it.custom_desc || '',
      qty: it.qty, sharedEnabled: !!it.shared_enabled, sharedPct: it.shared_pct, perTier, tierOverride: it.tier_override || null,
      changes: (() => { const a = perTier.Basic, b = perTier.Premium; return a.spec !== b.spec || a.price !== b.price; })(),
      alternates: (() => { const o = {}; TIERS.forEach(t => o[t] = perTier[t].spec); return o; })(),
    };
    if (it.scope === 2) { s2 += perTier.Standard.price; scope2.push(row); }
    else { TIERS.forEach(t => tierTotals[t] += perTier[t].price); scope1.push(row); }
  });
  // Same targeted bases the admin side uses, so the client total always agrees.
  const lb = {}; TIERS.forEach(t => lb[t] = {});
  try {
    (cq2(q).perLine || []).forEach(l => TIERS.forEach(t => {
      lb[t][l.id] = { full: l.tiers[t].sell, labour: l.tiers[t].labourValue || 0 };
    }));
  } catch (e) { console.error('[client surcharge] bases unavailable:', e.message); }
  const surPerTier = {}; TIERS.forEach(t => surPerTier[t] = surchargeAmount(applied, tierTotals[t] + s2, lb[t]));

  return {
    quoteNumber: q.quote_number, projectTitle: q.project_title, client: q.client_name, address: q.address,
    date: q.quote_date, validUntil: validUntil.toISOString().slice(0, 10), validityDays: q.validity_days,
    // An earlier version stays readable on its own link, read-only, and points at the current one.
    expired, superseded: laterRev > 0, current: newer ? { quoteNumber: newer.quote_number, url: '/q/' + newer.token } : null, isSample: !!q.is_sample,
    defaultPackage: q.default_package, status: q.status, acceptedPackage: q.accepted_package, clientEmail: q.client_email || '',
    mixed: (() => { try { const c = costQuote(q); return c.mixed ? { base: c.base, changes: c.changes.map(x => ({ code: x.code, name: x.name, to: x.to, delta: Math.round(x.delta), up: x.up })), sellExGst: Math.round(c.selected.sell) } : null; } catch { return null; } })(),
    paymentScheduleText: settingGet(q.payment_schedule === 'small' ? 'pay_sched_small' : 'pay_sched_standard'),
    siteNotes: q.site_notes, hasSiteplan: !!q.siteplan_data,
    surcharges: surchargeList(applied).map(s => ({ code: s.code, name: s.name, kind: s.kind, rate: s.rate })),
    credentials: credentials(), estateStandard: ESTATE_STANDARD,
    surchargePerTier: surPerTier,
    scope1, scope2, tierTotals, scope2Total: s2,
    company: {
      name: settingGet('company_name'), abn: settingGet('company_abn'), lic: settingGet('company_lic'),
      email: settingGet('company_email'), phone: settingGet('company_phone'), address: settingGet('company_address'),
      association: settingGet('association_line'), tagline: settingGet('tagline'),
    },
    pkgDesc: { Basic: settingGet('pkg_desc_basic'), Standard: settingGet('pkg_desc_standard'), Premium: settingGet('pkg_desc_premium') },
    contract: {
      standardConditions: settingGet('standard_conditions'),
      specialClauses: q.special_clauses || settingGet('default_special_clauses'),
      warranty: settingGet('warranty_text'),
      protections: (settingGet('protections_text') || '').split('\n').filter(Boolean).map(l => { const [t, d] = l.split('|'); return { title: t, detail: d || '' }; }),
    },
  };
}

// The quote can be switched off without being deleted — the client gets a "call us"
// page instead of the price, and the same link works again when it's switched back on.
// The newest revision of this job that has reached the client and is later than `q`.
function newerIssued(q) {
  return db.prepare(`SELECT quote_number, token FROM quotes WHERE parent_number=? AND created_at > ? AND COALESCE(is_sample,0)=0
    AND (sent_at IS NOT NULL OR status IN ('viewed','accepted')) ORDER BY created_at DESC, quote_number DESC LIMIT 1`).get(q.parent_number, q.created_at) || null;
}

router.get('/:token', (req, res) => {
  const q = getQ(req.params.token);
  if (!q) return res.status(404).json({ error: 'Quote not found' });
  // Switched off: the client gets a "call us" page, never the price. The quote itself
  // is untouched and the same link works again the moment it's switched back on.
  if (q.link_off) {
    return res.json({ linkOff: true, clientName: q.client_name, quoteNumber: q.quote_number,
      company: { name: settingGet('company_name'), phone: settingGet('company_phone'),
        email: settingGet('company_email'), tagline: settingGet('tagline') },
      message: settingGet('link_off_message') || '',
      // The Estate Standard matters MORE here, not less — this is the page a hesitant
      // client sees, and it's the only thing selling us while they decide whether to ring.
      estateStandard: ESTATE_STANDARD,
      credentials: credentials() });
  }
  res.json(clientView(q));
});

router.get('/:token/siteplan', (req, res) => {
  const q = getQ(req.params.token);
  if (!q || !q.siteplan_data) return res.status(404).end();
  res.setHeader('Content-Type', q.siteplan_mime || 'image/png');
  res.send(Buffer.from(q.siteplan_data, 'base64'));
});

// Is this us looking, rather than the client?
//  1. a valid admin/estimator session cookie is present, or
//  2. the link was opened from the tool's Preview button (?preview=1)
function viewerOf(req) {
  try {
    const { getUser } = require('../utils/auth');
    if (getUser(req)) return 'internal';          // signed in = one of us
  } catch (e) {}
  if (req.query.preview === '1' || (req.body && req.body.preview)) return 'internal';
  return 'client';
}
// Rough visitor fingerprint so one person refreshing isn't counted five times.
// Deliberately coarse — enough to de-dupe, not enough to identify anyone.
function visitorKey(req) {
  const ip = (req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
  const ua = String(req.headers['user-agent'] || '').slice(0, 80);
  return require('node:crypto').createHash('sha256').update(ip + '|' + ua).digest('hex').slice(0, 16);
}
router.post('/:token/event', (req, res) => {
  const q = getQ(req.params.token);
  if (!q) return res.status(404).json({ error: 'Not found' });
  const { type, payload } = req.body || {};
  if (!['view', 'section_view', 'package_select', 'heartbeat', 'print_click', 'accept_open', 'sign_step', 'copy_attempt', 'print_attempt'].includes(type)) return res.status(400).json({ error: 'Bad type' });
  const viewer = viewerOf(req);
  const vkey = visitorKey(req);
  // Payloads are small by design; cap anyway so a hostile client can't bloat the table.
  const body = JSON.stringify(payload || {}).slice(0, 4000);
  db.prepare('INSERT INTO quote_events (id,quote_id,event_type,payload,viewer,visitor_key) VALUES (?,?,?,?,?,?)')
    .run(newId(), q.id, type, body, viewer, vkey);
  // First sight of a device: remember what it is and roughly where (city), keyed by the
  // visitor hash. The raw IP is used for the lookup and never stored.
  if (type === 'view' && viewer === 'client') {
    try { require('../utils/linkAnalytics').noteVisitor(vkey, payload || {}, (req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim()); } catch (e) {}
  }
  // Only a genuine client view moves the quote to "viewed".
  if (type === 'view' && viewer === 'client' && (q.status === 'draft' || q.status === 'sent'))
    db.prepare("UPDATE quotes SET status='viewed' WHERE id=?").run(q.id);
  res.status(201).json({ ok: true });
});


// Assemble everything the signed-contract PDF needs from a quote at a given tier.
function pdfPayload(q, tier) {
  const cv = clientView(q);
  const acc = tier || q.accepted_package || q.default_package || 'Standard';
  const deliverables = [];
  (cv.scope1 || []).forEach(d => {
    const lt = (cv.mixed && d.tierOverride) ? d.tierOverride : acc;
    const pt = d.perTier[lt] || d.perTier[acc];
    deliverables.push({ code: d.code, name: d.name, spec: pt.spec, description: d.description,
      qty: d.qty, unit: d.unit, price: pt.price, showQty: d.behaviour === 'remeasurable' });
  });
  (cv.scope2 || []).forEach(d => {
    const pt = d.perTier[acc];
    deliverables.push({ code: d.code, name: d.name + ' (remeasurable — cost + 15%)', spec: pt.spec,
      description: d.description, qty: d.qty, unit: d.unit, price: pt.price, showQty: true });
  });
  // Site-specific surcharges: their own coded section (SS1, SS2...), separate from Scope 2
  const surcharges = (cv.surcharges || []).map(s => ({ code: s.code, name: s.name,
    detail: s.kind === 'percent' ? `+${s.rate}% of works subtotal` : `+$${Number(s.rate).toLocaleString()} fixed` }));
  return { deliverables, surcharges, payment: cv.paymentScheduleText || '',
    sitePlan: q.siteplan_data ? { data: q.siteplan_data } : null };
}

// Accept + built-in sign. Generates the signed PDF and emails both parties via Zoho.
router.post('/:token/sign', async (req, res) => {
  { const sq = getQ(req.params.token); if (sq && sq.is_sample) return res.status(403).json({ error: 'This is a sample quote and cannot be accepted. Your own quote will arrive separately.' }); }
  const q = getQ(req.params.token);
  if (!q) return res.status(404).json({ error: 'Not found' });
  const { tier, name, signature, email, consent, readAck } = req.body || {};
  if (!['Basic', 'Standard', 'Premium'].includes(tier)) return res.status(400).json({ error: 'Bad tier' });
  if (!name || !name.trim()) return res.status(400).json({ error: 'Name required' });
  // An earlier version can be read but never signed: only the current quote can be accepted.
  { const nw = newerIssued(q); if (nw) return res.status(409).json({ error: `This is an earlier version. Quote ${nw.quote_number} has replaced it. Please open your current quote to accept.`, current: '/q/' + nw.token }); }
  // Both statements must have been ticked. The wording is stored verbatim so the record
  // shows exactly what the signer agreed to, not what the page says today.
  const consentText = Array.isArray(consent) ? consent.map(s => String(s).trim()).filter(Boolean) : [];
  if (consentText.length < 2) return res.status(400).json({ error: 'Please tick both confirmation boxes before signing.' });
  // v68: the "I have read the full quote" tick on the quote page is kept with the other acknowledgements,
  // with the time it was ticked. It is not required here, so a page a client already had open can still sign.
  if (readAck && readAck.text) {
    const at = new Date(readAck.at); const ok = !isNaN(at) && Math.abs(Date.now() - at.getTime()) < 7 * 86400000;
    consentText.push(String(readAck.text).replace(/\s+/g, ' ').trim().slice(0, 300) + ` (ticked on the quote page at ${sydneyTime((ok ? at : new Date()).toISOString())} Sydney time)`);
  }
  if (q.status === 'accepted' && q.signed_name) return res.status(409).json({ error: 'This quote has already been signed.' });

  // req.ip honours X-Forwarded-For under trust proxy (set in index.js); the raw header can
  // be a comma list, so this is the cleaner record.
  const ip = req.ip || req.socket.remoteAddress || '';
  const method = String(signature || '').startsWith('data:image') ? 'drawn' : 'typed';
  // Snapshot of the terms as they stood at signing. The PDF is the primary record; this is
  // the machine-readable copy of the same thing.
  // Clauses freeze NOW: the quote row gets the text that was actually shown, so the signed
  // record stands on its own even after the Editor default changes again.
  const effectiveClauses = q.special_clauses || settingGet('default_special_clauses') || '';
  db.prepare('UPDATE quotes SET special_clauses=? WHERE id=?').run(effectiveClauses, q.id);
  const termsSnap = JSON.stringify({
    standard_conditions: settingGet('standard_conditions') || '', warranty_text: settingGet('warranty_text') || '',
    special_clauses: effectiveClauses, payment_schedule: q.payment_schedule || '', tier, signedAt: new Date().toISOString() });
  setTimeout(() => { try { require('../utils/budget').ensureDrafts(); } catch (e) {} }, 1500);   // signed: draft its budget for the office
  db.prepare(`UPDATE quotes SET status='accepted', accepted_package=?, accepted_at=datetime('now'),
    signed_name=?, signed_sig=?, signed_ip=?, signed_method=?, signed_email=?, signed_ua=?, signed_consent=?, signed_terms=?,
    client_email=COALESCE(NULLIF(?, ''), client_email), updated_at=datetime('now') WHERE id=?`)
    .run(tier, name, signature || name, String(ip).slice(0, 60), method, String(email || '').slice(0, 160),
      String(req.get('user-agent') || '').slice(0, 300), consentText.join('\n'), termsSnap, email || '', q.id);
  db.prepare('INSERT INTO quote_events (id,quote_id,event_type,payload) VALUES (?,?,?,?)')
    .run(newId(), q.id, 'package_select', JSON.stringify({ tier, accepted: true }));

  // Snapshot QUOTED gross-margin baseline at the moment of acceptance (jobs register compares actuals against this)
  try {
    const qq = db.prepare('SELECT * FROM quotes WHERE id=?').get(q.id);
    const cc = costQuote(qq);
    // sell for the accepted configuration: mixed selections if any, otherwise straight tier
    const sellSel = cc.mixed ? cc.selected.sell : Object.values(cc.perLine).reduce((a, l) => a + l.tiers[tier].sell, 0);
    const costSel = cc.mixed ? cc.selected.cost : Object.values(cc.perLine).reduce((a, l) => a + l.tiers[tier].cost, 0);
    db.prepare('UPDATE quotes SET quoted_sell=?, quoted_cost=?, accepted_mixed=? WHERE id=?')
      .run(Math.round(sellSel * 100) / 100, Math.round(costSel * 100) / 100, JSON.stringify(cc.changes || []), q.id);
  } catch (e) { console.error('quoted snapshot failed', e.message); }
  // The contract price as signed: deliverables + surcharges + Scope 2, ex GST.
  require('../utils/contractValue').snapshot(q.id);

  // The client has signed a newer revision: any EARLIER accepted revision of the same quote
  // stops counting now, so the job is not in the figures twice. It is held "to close" —
  // the office confirms it as the predecessor, and its attachments move across then.
  let replaced = [];
  try {
    const earlier = db.prepare("SELECT id, quote_number FROM quotes WHERE parent_number=? AND id<>? AND status='accepted' AND created_at < ?")
      .all(q.parent_number, q.id, q.created_at);
    if (earlier.length) {
      const { supersedeQuote } = require('../utils/revisions');
      earlier.forEach(e => { const r = supersedeQuote(e.id, q.id, 'newer revision signed', { pending: true }); if (r && r.ok) replaced.push(e.quote_number); });
    }
  } catch (e) { console.error('[quote] supersede on signing failed:', e.message); }
  const fresh = db.prepare('SELECT * FROM quotes WHERE id=?').get(q.id);
  const at = acceptedTotals(fresh);
  const totals = { grandExGst: Math.round(at.grandExGst), grandIncGst: Math.round(at.grandIncGst) };

  // Respond IMMEDIATELY — the slow work (PDF + two emails) runs in the background.
  // NOTE: the PO is NOT created here any more. A won job goes to Selections first, where the
  // delivery method and vendors are confirmed; locking those creates the PO.
  res.json({ ok: true, emailed: { client: 'sending', office: 'sending' } });

  setImmediate(async () => {
    try {
      const settings = {};
      ['company_abn','company_lic','company_address','tagline','warranty_text','standard_conditions','default_special_clauses'].forEach(k => settings[k] = settingGet(k));
      let pdf = null;
      const payload = pdfPayload(fresh, tier);
      try { pdf = await buildSignedPdf({ quote: fresh, totals, settings, ...payload }); } catch (e) { console.error('pdf failed', e); }
      let sha = '';
      if (pdf) {
        // The stored bytes ARE the signed contract. Everything after this serves them
        // back rather than regenerating, so later edits cannot alter the record.
        sha = require('crypto').createHash('sha256').update(pdf).digest('hex');
        db.prepare('UPDATE quotes SET signed_pdf=?, signed_pdf_sha256=? WHERE id=?').run(pdf, sha, fresh.id);
      }
      const attachments = pdf ? [{ filename: `Estate-Landscapers-Signed-Contract-${fresh.quote_number}.pdf`, content: pdf }] : [];
      const html = `<p>Contract signed and accepted.</p>
        <p><b>Quote:</b> ${fresh.quote_number} — ${fresh.project_title}<br>
        <b>Client:</b> ${fresh.client_name} · ${fresh.address}<br>
        <b>Package:</b> ${require('../utils/tiers').tierLabel(tier)} · <b>Total:</b> $${totals.grandIncGst.toLocaleString()} inc. GST<br>
        <b>Signed by:</b> ${name} at ${sydneyTime(fresh.accepted_at)} (Sydney time)</p>
        ${sha ? `<p style="font-size:12px;color:#666">Document fingerprint (SHA-256): <code>${sha}</code><br>Keep this with your copy. The attached PDF is the signed record; its fingerprint matches ours.</p>` : ''}
        <p style="color:#888">Integrity. Precision. Value. — Estate Landscapers</p>`;
      const clientEmail = email || fresh.client_email;
      const outcome = [];
      let anySent = false, anyFail = false;
      // v66: the signed-contract email to the client is on the lead History, sent or failed.
      const signedMsgId = require('../utils/ids').newId();
      const signedHist = (ok, reason) => { try { const ML = require('../utils/mailLog'); const lead = ML.leadForQuote(fresh);
        ML.logEmail({ id: signedMsgId, lead, quoteId: null, stage: lead ? lead.stage : null, subject: `Your signed contract — Quote ${fresh.quote_number}`, by: 'auto', ok, reason,
          body: `Contract signed and accepted.\nQuote ${fresh.quote_number} — ${fresh.project_title}\nSigned by ${name} at ${sydneyTime(fresh.accepted_at)} (Sydney time)\nSigned contract PDF ${pdf ? 'attached' : 'could NOT be attached'}.`,
          note: `Signed contract emailed to ${clientEmail} automatically` }); } catch (e) { console.error('[signed] history', e.message); } };
      try {
        if (clientEmail) {
          const r = await sendMail({ to: clientEmail, subject: `Your signed contract — Quote ${fresh.quote_number}`, html, attachments, track: signedMsgId });
          if (r && r.skipped) { outcome.push('client: SMTP not configured'); anyFail = true; signedHist(false, r.reason); }
          else { outcome.push('client: sent to ' + clientEmail); anySent = true; signedHist(true); }
        } else { outcome.push('client: no email address given'); anyFail = true; }
      } catch (e) { outcome.push('client FAILED: ' + e.message); anyFail = true; console.error('client email failed', e.message); signedHist(false, e.message); }
      try {
        // Office copy only: an earlier signed revision is now waiting to be closed.
        const officeHtml = replaced.length ? html + `<p style="border-left:3px solid #1E5BFF;padding-left:10px;"><b>This replaces ${replaced.join(', ')}.</b> ${replaced.join(', ')} no longer counts as the won job. Open the quote tool to close ${replaced.length === 1 ? 'it' : 'them'} as the predecessor — selections and the purchase order move across when you do.</p>` : html;
        const r = await sendMail({ to: settingGet('company_email'), subject: `SIGNED: Quote ${fresh.quote_number} — ${fresh.client_name} (${require('../utils/tiers').tierLabel(tier)})${replaced.length ? ' — replaces ' + replaced.join(', ') : ''}`, html: officeHtml, attachments });
        if (r && r.skipped) { outcome.push('office: SMTP not configured'); anyFail = true; }
        else { outcome.push('office: sent'); anySent = true; }
      } catch (e) { outcome.push('office FAILED: ' + e.message); anyFail = true; console.error('office email failed', e.message); }
      if (!pdf) outcome.push('WARNING: PDF could not be generated');
      // A thank-you by text, when that message is switched on.
      try { require('../utils/sms').signed(fresh); } catch (e) {}
      // Winning the quote wins the lead — otherwise the two drift apart.
      try {
        if (fresh.lead_id) db.prepare("UPDATE leads SET stage='won', status='Won', next_followup=NULL, updated_at=datetime('now') WHERE id=?").run(fresh.lead_id);
      } catch (e) { console.error('lead win sync', e.message); }
      const status = anyFail ? (anySent ? 'partial' : 'failed') : 'sent';
      db.prepare('UPDATE quotes SET email_status=?, email_detail=? WHERE id=?').run(status, outcome.join(' | '), fresh.id);
      console.log(`[sign] quote ${fresh.quote_number} email ${status}: ${outcome.join(' | ')}`);
    } catch (e) { console.error('background sign work failed', e.message); }
  });
});

module.exports = router;
module.exports.pdfPayload = pdfPayload;
module.exports.acceptedTotals = acceptedTotals;
