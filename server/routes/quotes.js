const express = require('express');
const { db, settingGet } = require('../db');
const { newId, newToken } = require('../utils/ids');
const { TIERS, resolveItem, snapshotFromPriceItem, syncDraftLocks, lineTotal, lineDisplay, surchargeAmount, surchargeBase, surchargeGaps, surchargeList } = require('../utils/pricing');
const { costQuote } = require('../utils/costing');

const router = express.Router();
const getPI = id => id ? db.prepare('SELECT * FROM price_items WHERE id=?').get(id) : null;

function computeQuote(q) {
  const items = db.prepare('SELECT * FROM quote_items WHERE quote_id=? ORDER BY scope, sort_order, rowid').all(q.id);
  const applied = JSON.parse(q.applied_surcharges || '[]');
  const out = { scope1: [], scope2: [] };
  const scope1TierTotals = { Basic: 0, Standard: 0, Premium: 0 };
  let scope2Total = 0;

  items.forEach(it => {
    const pi = getPI(it.price_item_id);
    const perTier = {};
    TIERS.forEach(t => { const r = resolveItem(it, pi, t); const disp = lineDisplay(it, r, t);
      perTier[t] = { spec: r.spec, rate: r.rate, total: lineTotal(it, r, t), shownPrice: disp.shownPrice, inTotal: disp.inTotal, label: disp.label }; });
    const eff = it.tier_override || q.default_package;
    const rEff = resolveItem(it, pi, eff);
    const row = {
      id: it.id, scope: it.scope, code: rEff.code, name: rEff.name, unit: rEff.unit,
      qty: it.qty, behaviour: rEff.behaviour, tierOverride: it.tier_override, clientAdjPct: Number(it.client_adj_pct) || 0,
      method: it.method || null, subDays: it.sub_days, wastageOverride: it.wastage_override,
      description: it.desc_override || (pi ? pi.description : '') || it.custom_desc || '', descIsCustom: !!it.desc_override,
      valueOverride: !!it.value_override, valueLump: !!it.value_lump,
      instanceNo: it.instance_no || 1, locationNote: it.location_note || '',
      priceItemId: it.price_item_id || null,
      hasSiblings: hasSiblings(q.id, it),
      displayCode: (it.instance_no && it.instance_no > 1) || hasSiblings(q.id, it)
        ? `${it.custom_code || (pi ? pi.code : '')}-${it.instance_no || 1}` : (it.custom_code || (pi ? pi.code : '')),
      value: { Basic: it.val_basic, Standard: it.val_standard, Premium: it.val_premium },
      lineCost: { Basic: it.cost_basic, Standard: it.cost_standard, Premium: it.cost_premium },
      isCustom: !it.price_item_id,
      customBehaviour: it.custom_behaviour || 'none', customTiered: !!it.custom_tiered,
      customDesc: it.custom_desc || '',
      customSpec: { Basic: it.custom_spec_basic, Standard: it.custom_spec_standard, Premium: it.custom_spec_premium },
      promoStatus: it.promo_status || 'none', promotedPriceItemId: it.promoted_price_item_id || null,
      sharedEnabled: !!it.shared_enabled, sharedPct: it.shared_pct,
      priceItemId: it.price_item_id, customRate: it.custom_rate,
      perTier, effectiveTier: eff, effectiveTotal: lineTotal(it, rEff, eff), effectiveRate: rEff.rate, effectiveSpec: rEff.spec,
    };
    if (it.scope === 2) { scope2Total += row.effectiveTotal; out.scope2.push(row); }
    else { TIERS.forEach(t => scope1TierTotals[t] += perTier[t].total); out.scope1.push(row); }
  });

  // Per-line bases for targeted surcharges: full value and labour portion, per tier — plus
  // the SELECTED configuration, where any line carries a tier override (the client's
  // package changes, or an estimator's per-line choice). The grand total must follow the
  // selection, not the plain default package, or the line items won't add up to it.
  const lineBasesByTier = {}; TIERS.forEach(t => lineBasesByTier[t] = {});
  let selSell = null; const selBases = {};
  try {
    const cq = costQuote(q);
    (cq.perLine || []).forEach(l => TIERS.forEach(t => {
      lineBasesByTier[t][l.id] = { full: l.tiers[t].sell, labour: l.tiers[t].labourValue || 0 };
    }));
    if (cq.mixed) {
      selSell = cq.selected.sell;
      (cq.perLine || []).forEach(l => { const tt = l.tiers[l.selected] || {}; selBases[l.id] = { full: tt.sell || 0, labour: tt.labourValue || 0 }; });
    }
  } catch (e) { console.error('[surcharge] line bases unavailable:', e.message); }
  const baseTier = q.default_package || 'Standard';
  const s1 = selSell != null ? selSell : scope1TierTotals[q.default_package];
  const sur = surchargeAmount(applied, s1 + scope2Total, selSell != null ? selBases : lineBasesByTier[baseTier]);
  const surPerTier = {}; TIERS.forEach(t => surPerTier[t] = surchargeAmount(applied, scope1TierTotals[t] + scope2Total, lineBasesByTier[t]));
  const grandExGst = s1 + scope2Total + sur;
  const gaps = surchargeGaps(applied, out.scope1.map(r => ({ id: r.id, code: r.code, name: r.name })));
  return {
    items: out, appliedSurcharges: applied,
    scope1TierTotals, scope2Total, surcharge: sur, surchargePerTier: surPerTier,
    surchargeList: surchargeList(applied).map((s, i) => ({ ...s,
      base: Math.round(s.kind === 'percent' ? surchargeBase(applied[i], scope1TierTotals[baseTier] + scope2Total, lineBasesByTier[baseTier]) : 0),
      amount: Math.round(s.kind === 'percent'
        ? surchargeBase(applied[i], scope1TierTotals[baseTier] + scope2Total, lineBasesByTier[baseTier]) * (s.rate / 100)
        : Number(s.rate) || 0) })),
    surchargeGaps: gaps, surchargesIncomplete: gaps.length > 0,
    lineBases: lineBasesByTier[baseTier],
    grandExGst, gst: grandExGst * 0.1, grandIncGst: grandExGst * 1.1,
  };
}

// Client views only. Internal views are recorded but reported separately, and one
// visitor inside 30 minutes counts once — a client refreshing is one visit, not five.
function viewStats(quoteId) {
  const rows = db.prepare("SELECT viewer, visitor_key, created_at FROM quote_events WHERE quote_id=? AND event_type='view' ORDER BY created_at").all(quoteId);
  const legacy = rows.filter(r => !r.viewer).length;           // recorded before attribution existed
  const internal = rows.filter(r => r.viewer === 'internal').length;
  const client = rows.filter(r => r.viewer === 'client');
  const seen = new Map(); let counted = 0;
  client.forEach(r => {
    const t = new Date((r.created_at || '') + 'Z').getTime();
    const last = seen.get(r.visitor_key || 'anon');
    if (!last || (t - last) > 30 * 60 * 1000) counted++;
    seen.set(r.visitor_key || 'anon', t);
  });
  const first = client[0];
  return { clientViews: counted, clientVisitors: seen.size, internalViews: internal,
    legacyViews: legacy, firstViewedAt: first ? first.created_at : null };
}
// Is this deliverable on the quote more than once? If so its code is shown as RW-1, RW-2.
function hasSiblings(quoteId, it) {
  if (!it.price_item_id) return false;
  return db.prepare('SELECT COUNT(*) n FROM quote_items WHERE quote_id=? AND price_item_id=?')
    .get(quoteId, it.price_item_id).n > 1;
}
// ---- line order ----------------------------------------------------------------------
// Every reader of a quote's lines (builder, client page, PDF, costing, PO) sorts by
// scope, sort_order, rowid. Lines are placed in Pricing-list order as they are added
// (same deliverable's instances together: GT-1, GT-2; custom lines after, C1, C2, C3)
// and the user can then move any line — a manual move sticks until "Tidy order".
//
// Sort key: catalogue lines by their Pricing-list position then instance number;
// custom lines after every catalogue line, by the number in their code.
function lineKey(it) {
  if (it.price_item_id) {
    const pi = getPI(it.price_item_id);
    return [0, pi ? (pi.sort_order || 0) : 0, it.instance_no || 1];
  }
  const n = parseInt(String(it.custom_code || '').replace(/^C/i, ''), 10);
  return [1, isNaN(n) ? 1e9 : n, 0];
}
const keyCmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
function orderedLines(quoteId, scope) {
  return db.prepare('SELECT * FROM quote_items WHERE quote_id=? AND scope=? ORDER BY sort_order, rowid').all(quoteId, scope);
}
function writeOrder(ids) {
  const up = db.prepare('UPDATE quote_items SET sort_order=? WHERE id=?');
  ids.forEach((id, i) => up.run(i + 1, id));
}
// Slot a just-added line where it belongs: after the last existing line that sorts at or
// before it. Respects whatever manual order the rest of the quote already has.
function placeNewLine(quoteId, itemId) {
  const it = db.prepare('SELECT * FROM quote_items WHERE id=?').get(itemId);
  if (!it) return;
  const rest = orderedLines(quoteId, it.scope).filter(x => x.id !== itemId);
  const k = lineKey(it);
  let at = -1;
  rest.forEach((x, i) => { if (keyCmp(lineKey(x), k) <= 0) at = i; });
  rest.splice(at + 1, 0, it);
  writeOrder(rest.map(x => x.id));
}
// Rebuild both scopes in Pricing-list order from scratch.
function tidyOrder(quoteId) {
  [1, 2].forEach(scope => {
    const rows = orderedLines(quoteId, scope).map((x, i) => ({ x, i, k: lineKey(x) }));
    rows.sort((a, b) => keyCmp(a.k, b.k) || a.i - b.i);
    writeOrder(rows.map(r => r.x.id));
  });
}

// Renumber a deliverable's instances 1..n in their current order. Only ever called for a
// DRAFT quote — once the quote is sent the numbers are frozen, because the client's drawings
// refer to them by name ("RW-2, side of garage") and a shifting label would be a real-world
// mix-up on site.
function renumberSiblings(quoteId, priceItemId) {
  if (!priceItemId) return;
  const sibs = db.prepare('SELECT id FROM quote_items WHERE quote_id=? AND price_item_id=? ORDER BY sort_order, instance_no, rowid')
    .all(quoteId, priceItemId);
  const up = db.prepare('UPDATE quote_items SET instance_no=? WHERE id=?');
  sibs.forEach((s, i) => up.run(i + 1, s.id));
}
// True once the client has been sent the quote — the point after which codes stop moving.
function quoteIsSent(q) {
  return !!(q && (q.sent_at || ['sent', 'viewed', 'accepted'].includes(q.status)));
}
// ---- Duplicate a quote ------------------------------------------------------------------
// A copy is a NEW job built from an old one: deliverables (quantities, package picks,
// site-specific values, descriptions, order), surcharges, site notes, special clauses,
// payment schedule, crew size and customer tier come across. Client details come from the
// lead (or the caller); the site plan, signatures, sent state and dates never do. The copy
// remembers its source and carries a review list that must be ticked off before it can be
// sent — the whole point of copying is speed, and the whole risk is a detail left over
// from the other job.
function copyQuote(src, b = {}) {
  const q = createQuote({ client: b.client ?? '', clientEmail: b.clientEmail ?? '', address: b.address ?? '',
    projectTitle: src.project_title || 'Landscape Works', leadId: b.leadId || null,
    defaultPackage: src.default_package, paymentSchedule: src.payment_schedule, crewSize: src.crew_size, customerTier: src.customer_tier });
  db.prepare(`UPDATE quotes SET site_notes=?, special_clauses=?, validity_days=COALESCE(?, validity_days), surcharges_na=?, copied_from=?, copy_review='{}' WHERE id=?`)
    .run(src.site_notes || '', src.special_clauses || '', src.validity_days || null, src.surcharges_na || 0, src.id, q.id);
  const cols = db.prepare('PRAGMA table_info(quote_items)').all().map(c => c.name).filter(c => !['id', 'quote_id'].includes(c));
  const ins = db.prepare(`INSERT INTO quote_items (id, quote_id, ${cols.join(',')}) VALUES (?,?,${cols.map(() => '?').join(',')})`);
  const idMap = {};
  db.prepare('SELECT * FROM quote_items WHERE quote_id=? ORDER BY sort_order, rowid').all(src.id)
    .forEach(it => { const nid = newId(); idMap[it.id] = nid; ins.run(nid, q.id, ...cols.map(c => it[c])); });
  db.prepare('UPDATE quotes SET applied_surcharges=? WHERE id=?').run(remapSurchargeLines(src.applied_surcharges, idMap), q.id);
  // A client surcharge or discount belongs to that client: a copy for another job starts clean.
  db.prepare('UPDATE quote_items SET client_adj_pct=NULL WHERE quote_id=?').run(q.id);
  return db.prepare('SELECT * FROM quotes WHERE id=?').get(q.id);
}
// What has to be confirmed on a copied quote before it goes out. "auto" items clear
// themselves from the record (a site plan uploaded, or marked not needed); the rest are
// ticked by a person and stamped with who and when.
const COPY_REVIEW = [
  { key: 'client', label: 'Client name and email are this client\'s, not the source quote\'s' },
  { key: 'address', label: 'Site address is this site' },
  { key: 'drawings', label: 'Site plan / drawings uploaded for this site, or marked not needed', auto: q => !!q.siteplan_data || !!q.siteplan_na },
  { key: 'notes', label: 'Site-specific notes rewritten for this site' },
  { key: 'quantities', label: 'Quantities and package picks checked against this site' },
  { key: 'surcharges', label: 'Surcharges reviewed for this site (access, slope, disposal)' },
  { key: 'clauses', label: 'Special clauses apply to this job' },
];
function copyReview(q) {
  if (!q.copied_from) return null;
  let done = {}; try { done = JSON.parse(q.copy_review || '{}') || {}; } catch (e) {}
  const src = db.prepare('SELECT id, quote_number, client_name, address FROM quotes WHERE id=?').get(q.copied_from);
  const items = COPY_REVIEW.map(r => {
    const auto = r.auto ? r.auto(q) : false;
    const d = done[r.key];
    return { key: r.key, label: r.label, done: auto || !!d, auto, by: d ? d.by : null, at: d ? d.at : null };
  });
  return { source: src ? { id: src.id, quoteNumber: src.quote_number, client: src.client_name, address: src.address } : null,
    items, complete: items.every(i => i.done), outstanding: items.filter(i => !i.done).map(i => i.label) };
}

// Where this quote stands among the revisions of its job — see utils/revisions.js.
function revisionInfo(q) {
  const REV = require('../utils/revisions');
  const out = { supersede: null, predecessors: [], wonRevision: null, pendingRevision: null };
  try {
    if (q.is_sample) return out;
    const brief = x => ({ id: x.id, quoteNumber: x.quote_number, value: REV.signedValue(x), signedAt: x.accepted_at,
      method: x.won_method === 'manual' ? (x.won_how || 'po') : 'esign', signedName: x.signed_name || x.won_approved_by || '' });
    if (q.status === 'superseded') {
      const by = q.superseded_by ? db.prepare('SELECT * FROM quotes WHERE id=?').get(q.superseded_by) : null;
      let carried = null; try { carried = JSON.parse(q.superseded_carried || 'null'); } catch (e) {}
      out.supersede = { state: q.supersede_pending ? 'toClose' : 'closed', at: q.superseded_at, by: by ? brief(by) : null, self: brief(q),
        closedAt: q.superseded_closed_at || (q.supersede_pending ? null : q.superseded_at), closedBy: q.superseded_closed_by || '',
        carried, carry: q.supersede_pending ? REV.carryPreview(q, by) : null };
    }
    out.predecessors = db.prepare("SELECT * FROM quotes WHERE superseded_by=? AND status='superseded' ORDER BY created_at DESC").all(q.id).map(p => {
      let carried = null; try { carried = JSON.parse(p.superseded_carried || 'null'); } catch (e) {}
      // The moved PO still lists the predecessor's scope until a new PO revision is raised.
      const poStale = !!(carried && carried.po && db.prepare('SELECT 1 FROM purchase_orders WHERE id=? AND quote_id=? AND superseded=0').get(carried.po.id, q.id));
      return { ...brief(p), state: p.supersede_pending ? 'toClose' : 'closed', closedAt: p.superseded_closed_at || (p.supersede_pending ? null : p.superseded_at),
        closedBy: p.superseded_closed_by || '', carried, poStale, carry: p.supersede_pending ? REV.carryPreview(p, q) : null };
    });
    const fam = REV.familyState(q.parent_number);
    if (fam.accepted && fam.accepted.id !== q.id && !['accepted', 'superseded'].includes(q.status) && String(q.created_at) > String(fam.accepted.created_at))
      out.wonRevision = brief(db.prepare('SELECT * FROM quotes WHERE id=?').get(fam.accepted.id));
    if (q.status === 'accepted' && fam.accepted && fam.accepted.id === q.id && fam.pendingRev)
      out.pendingRevision = { id: fam.pendingRev.id, quoteNumber: fam.pendingRev.quote_number, sentAt: fam.pendingRev.sent_at };
  } catch (e) { console.error('[quote] revision info', e.message); }
  return out;
}

function fullQuote(q) {
  const c = computeQuote(q);
  const laterRev = db.prepare('SELECT COUNT(*) n FROM quotes WHERE parent_number=? AND created_at > ?').get(q.parent_number, q.created_at).n;
  return {
    id: q.id, token: q.token, parentNumber: q.parent_number, quoteNumber: q.quote_number, isSample: !!q.is_sample,
    // Every revision of this job, oldest first, so any of them can be opened here or seen
    // exactly as the client sees it on its own link.
    family: db.prepare("SELECT id, token, quote_number, quote_date, created_at, sent_at, status FROM quotes WHERE parent_number=? AND COALESCE(is_sample,0)=0 ORDER BY created_at, quote_number").all(q.parent_number)
      .map(r => ({ id: r.id, token: r.token, quoteNumber: r.quote_number, date: r.quote_date || String(r.created_at || '').slice(0, 10), sent: !!r.sent_at || ['viewed', 'accepted'].includes(r.status), accepted: r.status === 'accepted' })),
    projectTitle: q.project_title, client: q.client_name, clientEmail: q.client_email, address: q.address,
    clientAdjPct: Number(q.client_adj_pct) || 0,
    date: q.quote_date, validityDays: q.validity_days, defaultPackage: q.default_package,
    paymentSchedule: q.payment_schedule, siteNotes: q.site_notes, specialClauses: q.special_clauses,
    // A signed quote stays "accepted" while a newer revision is only out for signature —
    // it is still the job. It reads "superseded" once a newer revision is signed.
    hasSiteplan: !!q.siteplan_data, status: laterRev > 0 && q.status !== 'accepted' ? 'superseded' : q.status,
    // The DISPLAY status above says "superseded" whenever a newer revision exists — even if
    // this one is still a signed, live job. The real record status is needed to offer the
    // close-as-superseded action on exactly those quotes.
    signedLive: q.status === 'accepted',
    ...revisionInfo(q),
    won: q.status === 'accepted' ? { method: q.won_method || 'esign', how: q.won_how, ref: q.won_ref, approvedBy: q.won_approved_by, note: q.won_note, value: q.won_value,
      fileName: q.won_file_name, hasFile: !!q.won_file_sha256, sha: q.won_file_sha256, markedBy: q.won_marked_by, at: q.accepted_at } : null,
    acceptedPackage: q.accepted_package, acceptedAt: q.accepted_at, signedName: q.signed_name,
    updatedAt: q.updated_at, createdAt: q.created_at,
    customerTier: q.customer_tier || 'Silver', crewSize: q.crew_size || 2,
    siteplanNa: !!q.siteplan_na, surchargesNa: !!q.surcharges_na,
    rev: q.rev_no || 0, linkOff: !!q.link_off,
    emailStatus: q.email_status || null, emailDetail: q.email_detail || null,
    copyReview: copyReview(q),
    ...viewStats(q.id),
    link: (() => { try { return require('../utils/linkAnalytics').quick(q); } catch (e) { return null; } })(),
    sentAt: q.sent_at || null, sentTo: q.sent_to || null, sentBy: q.sent_by || null, sendCount: q.send_count || 0,
    sendFail: q.send_fail || null, historyGap: (() => { try { return require('../utils/mailLog').gapForQuote(q); } catch (e) { return false; } })(),
    sentSubject: q.sent_subject || null, sentMessage: q.sent_message || null, ...c,
  };
}

// The list needs a total per quote, not a full costing. Recompute only when the
// quote has actually changed since we last cached it.
// Returns { inc, ex } — both stored, because ex-GST is not simply inc/1.1 once
// fixed-dollar surcharges are in play.
function cachedTotals(q) {
  const rev = q.rev_no || 0;
  if (q.cached_rev === rev && q.cached_value != null && q.cached_value_ex != null)
    return { inc: q.cached_value, ex: q.cached_value_ex };
  let inc = 0, ex = 0;
  try { const fq = fullQuote(q); inc = fq.grandIncGst; ex = fq.grandExGst; } catch (e) {}
  try { db.prepare('UPDATE quotes SET cached_value=?, cached_value_ex=?, cached_rev=? WHERE id=?').run(inc, ex, rev, q.id); } catch (e) {}
  return { inc, ex };
}
function cachedValue(q) { return cachedTotals(q).inc; }
// Has the client got this quote, and what have they done with it? A quote counts as sent
// when Send to client was used, or when the client has opened the link (some are shared
// by copying the link, which records no send). Behaviour only for quotes still waiting.
function sentInfo(q, status) {
  const waiting = !q.is_sample && !['accepted', 'superseded', 'lost'].includes(status);
  let b = null;
  if (waiting) { try { b = require('../utils/linkAnalytics').brief(q); } catch (e) { b = null; } }
  const shared = !!q.sent_at || !!(b && b.opens);
  const when = q.sent_at || (b && b.firstOpened) || null;
  return { sentAt: shared ? when : null, sentByLink: !q.sent_at && shared, sentDays: when ? Math.max(0, Math.floor((Date.now() - new Date(String(when).replace(' ', 'T') + 'Z').getTime()) / 864e5)) : null,
    behaviour: waiting && shared ? b : null };
}
router.get('/', (req, res) => {
  const rows = db.prepare('SELECT * FROM quotes ORDER BY parent_number DESC, created_at DESC').all();
  let heldMap = new Map(); try { heldMap = require('../utils/holds').heldParents(); } catch (e) {}
  const holdOf = q => { const h = heldMap.get(q.parent_number); if (!h) return null; try { const d = require('../utils/holds').describe(h); return { id: d.id, until: d.until, untilLabel: d.untilLabel, daysLeft: d.daysLeft, soon: d.soon, since: d.sinceLabel, reason: d.reason, checkin: d.checkin, warn: d.warn }; } catch (e) { return null; } };
  const mapped = rows.map(q => {
    const views = db.prepare("SELECT COUNT(*) c FROM quote_events WHERE quote_id=? AND event_type='view'").get(q.id).c;
    const laterRev = db.prepare('SELECT COUNT(*) n FROM quotes WHERE parent_number=? AND created_at > ?').get(q.parent_number, q.created_at).n;
    // completeness: has at least one item, a surcharge decision, a siteplan decision, and no unchecked CRITICAL checklist items
    const itemCount = db.prepare('SELECT COUNT(*) c FROM quote_items WHERE quote_id=?').get(q.id).c;
    const uncheckedCritical = db.prepare("SELECT COUNT(*) c FROM quote_checklist WHERE quote_id=? AND critical=1 AND checked=0").get(q.id).c;
    const applied = JSON.parse(q.applied_surcharges || '[]');
    const surchargeDecided = (applied.length > 0) || !!q.surcharges_na;
    const siteplanDecided = !!q.siteplan_data || !!q.siteplan_na;
    const complete = itemCount > 0 && surchargeDecided && siteplanDecided && uncheckedCritical === 0;
    // Was: fullQuote(q) for every row — the whole costing engine, per quote.
    const value = cachedValue(q);
    const baseDate = new Date((q.quote_date ? q.quote_date + 'T00:00:00' : q.created_at) + 'Z');
    const ageDays = Math.max(0, Math.floor((Date.now() - baseDate.getTime()) / 864e5));
    const th = { flag: parseFloat(settingGet('age_flag') || '7'), chase: parseFloat(settingGet('age_chase') || '14'), dead: parseFloat(settingGet('age_dead') || '30') };
    let ageBand = 'fresh';
    if (q.status === 'accepted') ageBand = 'fresh';
    else if (ageDays >= th.dead) ageBand = 'dead';
    else if (ageDays >= th.chase) ageBand = 'chase';
    else if (ageDays >= th.flag) ageBand = 'flag';
    // Lost sits above everything except an actual acceptance — a lost job is lost
    // even if its checklist was never finished.
    let status = q.lost_at ? 'lost' : (laterRev > 0 && q.status !== 'accepted' ? 'superseded' : q.status);
    if (!['accepted', 'superseded', 'lost'].includes(status) && !complete) status = 'incomplete';
    return { id: q.id, token: q.token, parentNumber: q.parent_number, quoteNumber: q.quote_number,
      client: q.client_name, projectTitle: q.project_title, address: q.address || '',
      copiedFrom: q.copied_from || null,
      status, toClose: q.status === 'superseded' && !!q.supersede_pending, acceptedPackage: q.accepted_package,
      lostAt: q.lost_at || null, lostReason: q.lost_reason || null,
      value: Math.round(value), complete, uncheckedCritical, ageDays, ageBand: q.is_sample ? 'fresh' : ageBand, customerTier: q.customer_tier || 'Silver',
      views, updatedAt: q.updated_at, isSample: !!q.is_sample,
      leadId: q.lead_id || null, hold: ['accepted', 'superseded', 'lost'].includes(status) ? null : holdOf(q), ...sentInfo(q, status) };
  });
  // Superseded and lost quotes are kept forever but hidden from the working list,
  // so what you see is the work that's actually live.
  const showLost = req.query.lost === '1';
  const showSuperseded = req.query.superseded === '1';
  const lostCount = mapped.filter(x => x.status === 'lost').length;
  const supersededCount = mapped.filter(x => x.status === 'superseded').length;
  const visible = mapped.filter(x =>
    (x.status !== 'lost' || showLost) && (x.status !== 'superseded' || showSuperseded));
  res.json({ quotes: visible, lostCount, supersededCount, total: mapped.length });
});

// Leads whose site visit is done but who have no quote out yet: no quote at all, or one
// that has not been sent. The 48-hour quote rule runs from the visit.
router.get('/to-build', (req, res) => {
  const today = require('../utils/refs').sydneyParts().ymd;
  const leads = db.prepare("SELECT * FROM leads WHERE status NOT IN ('Won','Lost') AND COALESCE(parked,0)=0").all();
  const rows = [];
  for (const l of leads) {
    const visit = db.prepare("SELECT visit_date, visit_time, status FROM site_visits WHERE lead_id=? AND (status='done' OR (status='booked' AND visit_date < ?)) ORDER BY visit_date DESC LIMIT 1").get(l.id, today);
    const doneStage = ['visitdone', 'aftervisit'].includes(l.stage);
    if (!visit && !doneStage) continue;
    // The quote that matters is the latest revision of the one linked to this lead.
    let q = l.quote_id ? db.prepare('SELECT * FROM quotes WHERE id=?').get(l.quote_id) : null;
    if (q) q = db.prepare('SELECT * FROM quotes WHERE parent_number=? ORDER BY created_at DESC, quote_number DESC LIMIT 1').get(q.parent_number) || q;
    if (q && (q.sent_at || q.status === 'accepted' || q.lost_at)) continue;
    if (q) { try { if (require('../utils/linkAnalytics').brief(q).opens) continue; } catch (e) {} }   // shared by link
    let since = visit ? visit.visit_date : null;
    if (!since) { const m = db.prepare("SELECT created_at FROM lead_messages WHERE lead_id=? AND stage IN ('visitdone','aftervisit') ORDER BY created_at LIMIT 1").get(l.id); since = m ? m.created_at.slice(0, 10) : (l.updated_at || '').slice(0, 10); }
    const days = since ? Math.max(0, Math.round((new Date(today + 'T00:00:00Z') - new Date(since + 'T00:00:00Z')) / 864e5)) : null;
    rows.push({ leadId: l.id, name: l.name, suburb: l.suburb || l.address || '', job: l.job_type || '', visitDate: visit ? visit.visit_date : since, visitTime: visit ? visit.visit_time : null,
      notMarked: !!(visit && visit.status === 'booked'), days, overdue: days != null && days > 2,
      quoteId: q ? q.id : null, quoteNumber: q ? q.quote_number : null, quoteComplete: q ? !!q.is_complete : false });
  }
  rows.sort((a, b) => (b.days || 0) - (a.days || 0));
  res.json({ rows });
});

// Mark a quote as lost (or bring it back). The quote is never deleted — the value,
// the packages and what the client saw all stay on record.
router.put('/:id/lost', (req, res) => {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'admin only' });
  const q = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Not found' });
  const b = req.body || {};
  if (b.lost === false) {
    db.prepare("UPDATE quotes SET lost_at=NULL, lost_reason=NULL, link_off=0, updated_at=datetime('now') WHERE id=?").run(q.id);
    return res.json({ ok: true, lost: false });
  }
  if (q.status === 'accepted') return res.status(400).json({ error: 'That quote has been accepted and signed — it can\'t be marked lost.' });
  db.prepare("UPDATE quotes SET lost_at=datetime('now'), lost_reason=?, link_off=1, updated_at=datetime('now') WHERE id=?")
    .run(String(b.reason || '').slice(0, 200), q.id);
  // Keep the lead in step, if this quote came from one.
  // A dropped revision of a WON job loses nothing: the signed revision is still the job, so
  // the enquiry goes back to Won rather than Lost.
  let keptWon = null;
  try { const fam = require('../utils/revisions').familyState(q.parent_number); if (fam.accepted) keptWon = fam.accepted.quote_number; } catch (e) {}
  if (q.lead_id) { try {
    if (keptWon) db.prepare("UPDATE leads SET status='Won', stage='won', next_followup=NULL, updated_at=datetime('now') WHERE id=?").run(q.lead_id);
    else db.prepare("UPDATE leads SET status='Lost', stage='lost', next_followup=NULL, updated_at=datetime('now') WHERE id=?").run(q.lead_id);
  } catch (e) {} }
  console.log(`[lost] quote ${q.quote_number} marked lost${b.reason ? ' — ' + b.reason : ''}${keptWon ? ` (job stays won on ${keptWon})` : ''}`);
  res.json({ ok: true, lost: true, keptWon });
});

// NOTE: literal paths MUST be declared before the '/:id' wildcard below, otherwise
// Express matches them as a quote id and returns 404. This bit us on
// /next-custom-code and /pending/price-items.
router.get('/next-custom-code', (req, res) => res.json({ code: nextCustomCode() }));
router.get('/pending/price-items', (req, res) => {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'admin only' });
  const rows = db.prepare(`SELECT qi.*, q.quote_number, q.client_name, q.created_at qdate
    FROM quote_items qi JOIN quotes q ON q.id=qi.quote_id
    WHERE qi.price_item_id IS NULL AND qi.promo_status='pending' ORDER BY q.created_at DESC`).all();
  res.json(rows.map(r => ({
    itemId: r.id, quoteId: r.quote_id, quoteNumber: r.quote_number, client: r.client_name, createdAt: r.qdate,
    code: r.custom_code, name: r.custom_name, unit: r.custom_unit, description: r.custom_desc,
    behaviour: r.custom_behaviour, tiered: !!r.custom_tiered,
    spec: { Basic: r.custom_spec_basic, Standard: r.custom_spec_standard, Premium: r.custom_spec_premium },
    value: { Basic: r.val_basic, Standard: r.val_standard, Premium: r.val_premium },
    cost: { Basic: r.cost_basic, Standard: r.cost_standard, Premium: r.cost_premium },
    marginPct: r.val_standard > 0 ? Math.round((r.val_standard - (r.cost_standard || 0)) / r.val_standard * 1000) / 10 : null,
  })));
});
// Replaced revisions waiting for the office to close them (literal path, before '/:id').
router.get('/to-close', (req, res) => res.json({ rows: REV.pendingCloses() }));
// The job's photos and files, each tagged with the revision it was added under, so the
// quote page can show what came in at each round. They belong to the lead, not the quote.
router.get('/:id/files', async (req, res) => {
  const q = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!q) return res.status(404).json({ error: 'not found' });
  const LF = require('../utils/leadFiles');
  const l = LF.leadOfQuote(q);
  if (!l) return res.json({ leadId: null, files: [], revisions: [], current: q.quote_number });
  try { res.json({ leadId: l.id, leadName: l.name, current: q.quote_number, canDelete: req.user.role === 'admin', ...(await LF.list(l)) }); }
  catch (e) { console.error('[files] quote list', e.message); res.status(502).json({ error: 'OneDrive could not be reached. Try again in a moment.' }); }
});
router.get('/:id', (req, res) => {
  const q = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Not found' });
  // Unsent: lines follow the Pricing sheet (names, rates, behaviour) until the client has it.
  try { syncDraftLocks(q); } catch (e) { console.error('[quotes] draft sync', e.message); }
  res.json(fullQuote(q));
});

// Reusable so Leads can convert an enquiry straight into a quote.
function createQuote(b = {}) {
  // Next number = highest existing, or the configured starting number if none yet.
  // `quote_number_start` is the FIRST number to be issued (not the last used).
  const start = parseInt(settingGet('quote_number_start') || '1410', 10);
  const maxNum = db.prepare("SELECT MAX(CAST(parent_number AS INTEGER)) m FROM quotes").get().m;
  const parent = b.parentNumber || String(maxNum ? maxNum + 1 : start);
  const id = newId();
  // crew_size is set explicitly: a column DEFAULT only applies to tables created fresh,
  // so upgraded databases would otherwise leave it null and break the duration maths.
  const defaultCrew = parseInt(settingGet('default_crew_size') || settingGet('crew_people') || '3', 10) || 3;
  db.prepare(`INSERT INTO quotes (id,token,parent_number,quote_number,project_title,client_name,client_email,address,quote_date,default_package,payment_schedule,site_notes,special_clauses,lead_id,crew_size,customer_tier)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, newToken(), parent, parent, b.projectTitle || 'Landscape Works', b.client || '', b.clientEmail || '',
    b.address || '', b.date || new Date().toISOString().slice(0, 10), b.defaultPackage || 'Standard',
    b.paymentSchedule || 'standard', '', '', b.leadId || null,   // special clauses inherit the Editor default until signing
    b.crewSize || defaultCrew, b.customerTier || settingGet('default_customer_tier') || 'Silver');
  return db.prepare('SELECT * FROM quotes WHERE id=?').get(id);
}
router.post('/', (req, res) => {
  res.status(201).json(fullQuote(createQuote(req.body || {})));
});


// ---- Send the quote to the client -------------------------------------------------
// Prefills an editable message (QuickBooks style); nothing goes out until /send is called.
router.get('/:id/send-preview', (req, res) => {
  const q = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Not found' });
  const fill = (t) => String(t || '')
    .replace(/\{\{number\}\}/g, q.quote_number)
    .replace(/\{\{firstname\}\}/g, String(q.client_name || '').trim().split(/\s+/)[0] || 'there')
    .replace(/\{\{client\}\}/g, q.client_name || '')
    .replace(/\{\{address\}\}/g, q.address || '');
  const validDays = parseInt(settingGet('validity_days') || '14', 10);
  const until = new Date(Date.now() + validDays * 864e5).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' });
  res.json({
    to: q.sent_to || q.client_email || '',
    cc: settingGet('company_email') || '',
    subject: q.sent_subject || fill(settingGet('quote_email_subject')),
    message: q.sent_message || fill(settingGet('quote_email_body')),
    link: `${req.protocol}://${req.get('host')}/q/${q.token}`,
    quoteNumber: q.quote_number, validUntil: until,
    alreadySent: !!q.sent_at, sendCount: q.send_count || 0, sentAt: q.sent_at,
    // v65: deliverables a client discount has pushed below cost. Shown before sending; admin eyes only.
    ...(req.user && req.user.role === 'admin' ? (() => { try { const c = costQuote(q); return { belowCost: c.belowCost, quoteBelowCost: c.quoteBelowCost, sell: c.selected.sell, cost: c.selected.cost }; } catch (e) { return {}; } })() : {}),
  });
});
router.post('/:id/send', async (req, res) => {
  if (!req.user) return res.status(403).json({ error: 'sign in required' });
  const q = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Not found' });
  const b = req.body || {};
  const { validateEmail } = require('../utils/email');
  const to = String(b.to || q.client_email || '').trim();
  const badTo = validateEmail(to);
  if (badTo) return res.status(400).json({ error: badTo, field: 'to' });
  const ccRaw = String(b.cc || '').trim();
  if (ccRaw) { const badCc = validateEmail(ccRaw); if (badCc) return res.status(400).json({ error: 'Copy-to address: ' + badCc, field: 'cc' }); }
  if (q.lost_at) return res.status(400).json({ error: 'This quote is marked as lost. Reopen it before sending.' });
  // v65: a discount that takes a deliverable below cost must be confirmed by the sender.
  try {
    const c = costQuote(q);
    if ((c.belowCost.length || c.quoteBelowCost) && !b.confirmBelowCost)
      return res.status(409).json({ error: c.quoteBelowCost ? 'With its discounts this whole quote sells below cost.' : `${c.belowCost.length} deliverable${c.belowCost.length === 1 ? ' is' : 's are'} discounted below cost.`, belowCost: c.belowCost, quoteBelowCost: c.quoteBelowCost, needsConfirm: true });
    if (c.belowCost.length || c.quoteBelowCost) { try { db.prepare('INSERT INTO audit_log (id,entity_type,entity_id,actor,action,detail) VALUES (?,?,?,?,?,?)').run(newId(), 'quote', q.id, req.user.name || req.user.username || '', 'sent-below-cost', c.belowCost.map(x => `${x.code} sell ${x.sell} cost ${x.cost}`).join('; ').slice(0, 900)); } catch (e) {} }
  } catch (e) { console.error('[send] below-cost check:', e.message); }
  // A copied quote goes nowhere until every carried-over detail has been confirmed.
  const cr = copyReview(q);
  if (cr && !cr.complete) return res.status(400).json({ error: `This quote was copied from ${cr.source ? cr.source.quoteNumber : 'another quote'} — confirm the review list on the quote page before sending. Still to confirm: ${cr.outstanding.join('; ')}.`, copyReview: cr });
  // Two people pressing Send at the same moment would email the client twice.
  if (q.sent_at) {
    const since = Date.now() - new Date(q.sent_at.replace(' ', 'T') + 'Z').getTime();
    if (since < 30000 && !(req.body || {}).force) {
      return res.status(409).json({
        error: `This quote was sent ${Math.round(since / 1000)} seconds ago${q.sent_by ? ' by ' + q.sent_by : ''}.`,
        alreadySent: true, sentTo: q.sent_to, sentBy: q.sent_by,
        hint: 'Check with the team before sending again, or press Send once more to force it.' });
    }
  }
  // A targeted surcharge with unanswered deliverables means the price is wrong.
  // Refuse to send rather than let it go out.
  const fqCheck = fullQuote(q);
  if (fqCheck.surchargesIncomplete) {
    const g = fqCheck.surchargeGaps.map(x => `${x.code} ${x.name} (${x.missing.map(m => m.code).join(', ')})`).join('; ');
    return res.status(400).json({ error: `Finish the surcharge settings before sending — ${g} still has deliverables with no percentage set.`, field: 'surcharges' });
  }
  const link = `${req.protocol}://${req.get('host')}/q/${q.token}`;
  const { quoteEmailHtml } = require('../utils/quoteEmail');
  const { sendMail } = require('../utils/email');
  const html = quoteEmailHtml({ message: b.message || '', link, quoteNumber: q.quote_number, validUntil: b.validUntil });
  const subject = b.subject || `Quote ${q.quote_number} — Estate Landscapers`;
  const results = [];
  // v66: every quote email is written to the lead History, with open tracking. The row id is
  // fixed before sending so the tracking image and any bounce report point at it.
  const ML = require('../utils/mailLog');
  const msgId = newId(), who = req.user.name || req.user.username;
  const hLead = ML.leadForQuote(q);
  const nth = (q.send_count || 0) + 1;
  const hNote = `Quote ${q.quote_number} ${nth > 1 ? `resent (send ${nth})` : (String(q.quote_number).includes('.') ? 'revision sent' : 'sent')} to ${to} from the quote page`;
  const hBody = `${b.message || ''}\n\nQuote link: ${link}`.trim();
  try {
    const r = await sendMail({ to, subject, html, track: msgId });
    if (r && r.skipped) throw new Error(r.reason);
    results.push('client: sent to ' + to);
  } catch (e) {
    // Nothing went out: the quote is not marked sent and the lead does not move. History says why.
    try { ML.logEmail({ id: msgId, lead: hLead, quoteId: q.id, stage: hLead ? hLead.stage : null, subject, body: hBody, by: who, ok: false, reason: e.message, note: hNote }); } catch (e2) { console.error('[send] history', e2.message); }
    return res.status(502).json({ error: e.message, hint: e.hint, field: e.kind === 'recipient' ? 'to' : null });
  }
  const cc = ccRaw;
  if (cc && cc.toLowerCase() !== to.toLowerCase()) {
    try { await sendMail({ to: cc, subject: `[Copy] ${subject}`, html }); results.push('office: copied'); }
    catch (e) { results.push('office copy FAILED: ' + e.message); }
  }
  try {
    ML.logEmail({ id: msgId, lead: hLead, quoteId: q.id, stage: 'quotesent', subject, body: hBody, by: who, ok: true,
      note: hNote + (results[1] ? ' · ' + results[1] : ''), prev: hLead ? { stage: hLead.stage, status: hLead.status, followup: hLead.next_followup } : null });
  } catch (e) { console.error('[send] history', e.message); }
  // Keep the client's email address up to date, and remember what we said.
  db.prepare(`UPDATE quotes SET client_email=COALESCE(NULLIF(?,''), client_email),
      sent_at=datetime('now'), sent_to=?, sent_subject=?, sent_message=?, sent_by=?,
      send_count=COALESCE(send_count,0)+1, send_fail=NULL,
      status=CASE WHEN status='draft' THEN 'sent' ELSE status END,
      updated_at=datetime('now') WHERE id=?`)
    .run(to, to, subject, b.message || '', req.user.name || req.user.username, q.id);
  // The quote link by text as well, when that message is switched on. Never blocks the send.
  try { require('../utils/sms').quoteSent(db.prepare('SELECT * FROM quotes WHERE id=?').get(q.id), link); } catch (e) {}
  // Sending the quote advances the lead to Phase 4 and diarises the chase.
  try {
    if (q.lead_id) {
      const { nextDueFrom } = require('../utils/leadTemplates');
      db.prepare("UPDATE leads SET stage='quotesent', status='Quoted', next_followup=?, updated_at=datetime('now') WHERE id=?")
        .run(nextDueFrom('quotesent'), q.lead_id);
    }
  } catch (e) { console.error('lead stage sync', e.message); }
  console.log(`[send] quote ${q.quote_number} -> ${to} by ${req.user.username} (${results.join(' | ')})`);
  res.json({ ok: true, results, sendCount: (q.send_count || 0) + 1 });
});

// v66: a quote marked sent with no email row in the lead History. Adds the row from the sent record.
router.post('/:id/history-fix', (req, res) => {
  const q = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Not found' });
  const ML = require('../utils/mailLog');
  const id = ML.fillGap(q, `added by ${req.user ? (req.user.name || req.user.username) : 'the office'} from the quote's sent record`);
  if (!id) return res.status(409).json({ error: 'Nothing to add: this quote already has its email in the lead History, or it has no lead.' });
  res.json({ ok: true });
});
// Configure how a percentage surcharge is targeted.
// v65: client surcharge or discount. Admin only. Body: { quotePct?, items?: { <itemId>: pct } }
// Positive = surcharge, negative = discount. Answers with what it did to the profit picture,
// including every deliverable now selling below its cost, so the screen can flag it at once.
router.put('/:id/client-adjust', (req, res) => {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'Only an admin can set a client surcharge or discount.' });
  const q = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Not found' });
  if (q.status === 'accepted') return res.status(409).json({ error: 'This quote is signed. Make a new revision to change its prices.' });
  const { ADJ_MIN, ADJ_MAX } = require('../utils/pricing');
  const b = req.body || {};
  const pct = v => { if (v === '' || v == null) return 0; const n = Number(v); if (!isFinite(n) || n < ADJ_MIN || n > ADJ_MAX) throw new Error(`Enter a percentage between ${ADJ_MIN}% (discount) and +${ADJ_MAX}% (surcharge).`); return Math.round(n * 100) / 100; };
  try {
    if (b.quotePct !== undefined) db.prepare('UPDATE quotes SET client_adj_pct=? WHERE id=?').run(pct(b.quotePct) || null, q.id);
    for (const [itemId, v] of Object.entries(b.items || {})) db.prepare('UPDATE quote_items SET client_adj_pct=? WHERE id=? AND quote_id=?').run(pct(v) || null, itemId, q.id);
  } catch (e) { return res.status(400).json({ error: e.message }); }
  db.prepare("UPDATE quotes SET rev_no=COALESCE(rev_no,0)+1, updated_at=datetime('now') WHERE id=?").run(q.id);
  const c = costQuote(db.prepare('SELECT * FROM quotes WHERE id=?').get(q.id));
  res.json({ ok: true, clientAdj: c.clientAdj, belowCost: c.belowCost, quoteBelowCost: c.quoteBelowCost });
});
router.put('/:id/surcharges/:index', (req, res) => {
  const q = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Not found' });
  const applied = JSON.parse(q.applied_surcharges || '[]');
  const i = parseInt(req.params.index, 10);
  if (!applied[i]) return res.status(404).json({ error: 'surcharge not applied to this quote' });
  const b = req.body || {};
  if (b.mode !== undefined) applied[i].mode = b.mode === 'targeted' ? 'targeted' : 'whole';
  if (b.basis !== undefined) applied[i].basis = b.basis === 'labour' ? 'labour' : 'full';
  if (b.lines !== undefined) {
    const clean = {};
    Object.entries(b.lines || {}).forEach(([k, v]) => {
      const n = Number(v);
      if (!isNaN(n)) clean[k] = Math.max(0, Math.min(100, n));
    });
    applied[i].lines = clean;
  }
  if (applied[i].mode === 'whole') { delete applied[i].lines; delete applied[i].basis; }
  db.prepare("UPDATE quotes SET applied_surcharges=?, updated_at=datetime('now') WHERE id=?").run(JSON.stringify(applied), q.id);
  res.json(fullQuote(db.prepare('SELECT * FROM quotes WHERE id=?').get(q.id)));
});

// Switch the client link off (and back on). Used when a client won't answer — they get
// a "please call us" page instead of the price.
router.put('/:id/link', (req, res) => {
  if (!req.user) return res.status(403).json({ error: 'sign in required' });
  const on = (req.body || {}).on !== false;
  db.prepare("UPDATE quotes SET link_off=?, updated_at=datetime('now') WHERE id=?").run(on ? 0 : 1, req.params.id);
  res.json({ ok: true, linkOff: !on });
});

// ---- Renumbering -------------------------------------------------------------
// Quote numbers are cosmetic identifiers, not keys — the client link uses the token,
// so renumbering never breaks a link that has already been sent. Revisions of the same
// job share a parent_number (1413, 1413.1, 1413.2), so renumbering moves the whole family.
function numberInUse(parentNumber, exceptQuoteId) {
  const rows = db.prepare('SELECT id FROM quotes WHERE parent_number=?').all(String(parentNumber));
  return rows.some(r => r.id !== exceptQuoteId);
}
router.put('/:id/number', (req, res) => {
  if (!req.user) return res.status(403).json({ error: 'sign in required' });
  const q = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Not found' });
  const raw = String((req.body || {}).number || '').trim();
  if (!/^\d+$/.test(raw)) return res.status(400).json({ error: 'Quote number must be digits only, e.g. 1413' });

  const family = db.prepare('SELECT * FROM quotes WHERE parent_number=? ORDER BY created_at').all(q.parent_number);
  const clash = db.prepare('SELECT id FROM quotes WHERE parent_number=?').all(raw).filter(r => !family.find(f => f.id === r.id));
  if (clash.length) return res.status(400).json({ error: `Quote ${raw} already exists — pick another number.` });

  // Move the whole revision family, preserving each one's .1 / .2 suffix.
  family.forEach(f => {
    const suffix = String(f.quote_number).includes('.') ? '.' + String(f.quote_number).split('.').slice(1).join('.') : '';
    db.prepare("UPDATE quotes SET parent_number=?, quote_number=?, updated_at=datetime('now') WHERE id=?")
      .run(raw, raw + suffix, f.id);
  });
  // Keep any purchase orders aligned with their quote.
  family.forEach(f => {
    db.prepare("UPDATE purchase_orders SET po_number=? WHERE quote_id=?").run(raw, f.id);
  });
  console.log(`[renumber] ${q.parent_number} -> ${raw} (${family.length} revision(s)) by ${req.user.username}`);
  res.json({ ok: true, from: q.parent_number, to: raw, moved: family.length });
});


// New revision: copies everything, next suffix, older ones become superseded automatically
// Make a SAMPLE from an existing quote: same items, prices and site plan, but a generic
// client and a Cronulla address, no lead, no expiry, and flagged so it is excluded from
// every dashboard figure and can never be accepted. Used on site visits so the client
// can see how a quote works before their own arrives.
// Close an accepted quote that a newer accepted revision has replaced. Status becomes
// 'superseded' so Projects, Selections and year-end revenue stop counting it; the stored
// signed PDF and signature record are untouched. If the lead pointed at the old quote it is
// re-pointed at the new one, so the enquiry stays Won on the right job.
// Per-deliverable surcharge percentages are keyed by quote_item id. Any copy of a quote
// (revision, sample) creates new item ids, so those keys must be remapped or every
// percentage silently detaches and the whole table shows "not set".
function remapSurchargeLines(appliedJson, idMap) {
  try {
    const applied = JSON.parse(appliedJson || '[]');
    applied.forEach(s => {
      if (s && s.lines) {
        const out = {};
        Object.entries(s.lines).forEach(([k, v]) => { if (idMap[k]) out[idMap[k]] = v; });
        s.lines = out;
      }
    });
    return JSON.stringify(applied);
  } catch (e) { return appliedJson; }
}

// The rules for revisions of a won job live in utils/revisions.js.
const REV = require('../utils/revisions');
const supersedeQuote = REV.supersedeQuote;

// Close a replaced revision as the predecessor. Admin only.
//   - held "to close" after a newer revision was signed  → confirm it; attachments move
//   - still the live signed job                          → close it against the newer signed
//     revision if there is one (or the one named in byId)
router.post('/:id/supersede', (req, res) => {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'admin only' });
  const who = req.user.name || req.user.username;
  const old = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!old) return res.status(404).json({ error: 'not found' });
  let r;
  if (old.status === 'superseded') r = REV.confirmClose(old.id, who);
  else {
    let byId = req.body && req.body.byId;
    if (!byId) {
      const newer = db.prepare("SELECT id FROM quotes WHERE parent_number=? AND id<>? AND status='accepted' AND created_at > ? ORDER BY created_at DESC LIMIT 1").get(old.parent_number, old.id, old.created_at);
      byId = newer ? newer.id : null;
    }
    r = supersedeQuote(old.id, byId, who);
  }
  if (r.error) return res.status(400).json(r);
  res.json(r);
});

// ---- Won outside the client link: client PO, returned contract, or email approval ----
// Admin only. The quote becomes a job exactly as a signed one does — same status, same
// snapshots, same supersede of earlier accepted revisions, same lead update — and the
// approval document is stored and fingerprinted like a signed PDF. Nothing is emailed to
// the client; they issued the approval.
router.post('/:id/mark-won', (req, res) => {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'admin only' });
  const q = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Not found' });
  if (q.is_sample) return res.status(400).json({ error: 'A sample quote cannot be won.' });
  if (q.status === 'accepted') return res.status(409).json({ error: 'This quote is already accepted.' });
  if (q.status === 'superseded') return res.status(409).json({ error: 'This revision was replaced by a later signed one — it cannot be marked won again.' });
  const b = req.body || {};
  const how = ['po', 'contract', 'email'].includes(b.how) ? b.how : 'po';
  const tier = ['Basic', 'Standard', 'Premium'].includes(b.package) ? b.package : (q.default_package || 'Standard');
  const date = /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : new Date().toISOString().slice(0, 10);
  if (!b.ref || !String(b.ref).trim()) return res.status(400).json({ error: 'Their reference (PO number, contract or email reference) is required.' });
  // Contract value: what the PO says, else the quote's own total for that package.
  let value = Number(String(b.value || '').replace(/[^0-9.]/g, ''));
  let quotedTotal = null;
  try { const fq = fullQuote({ ...q, default_package: tier }); quotedTotal = Math.round(fq.grandExGst); } catch (e) {}
  if (!value || isNaN(value)) value = quotedTotal || 0;
  // The approval document, if attached: base64 in, bytes + SHA-256 stored.
  let file = null, fileName = null, fileMime = null, sha = null;
  if (b.file && b.file.data) {
    try {
      const raw = String(b.file.data).replace(/^data:[^;]+;base64,/, '');
      file = Buffer.from(raw, 'base64');
      if (file.length > 12 * 1024 * 1024) return res.status(400).json({ error: 'File is over 12 MB — compress or photograph it smaller.' });
      fileName = String(b.file.name || 'approval').slice(0, 120); fileMime = String(b.file.mime || 'application/octet-stream').slice(0, 80);
      sha = require('crypto').createHash('sha256').update(file).digest('hex');
    } catch (e) { return res.status(400).json({ error: 'Could not read the attached file.' }); }
  }
  const who = req.user.name || req.user.username;
  setTimeout(() => { try { require('../utils/budget').ensureDrafts(); } catch (e) {} }, 1500);   // won: draft its budget for the office
  db.prepare(`UPDATE quotes SET status='accepted', accepted_package=?, accepted_at=?, won_method='manual', won_how=?, won_ref=?, won_approved_by=?, won_note=?,
      won_value=?, won_file=?, won_file_name=?, won_file_mime=?, won_file_sha256=?, won_marked_by=?, won_prev_status=?, won_reverted_at=NULL,
      lost_at=NULL, lost_reason=NULL, link_off=1, updated_at=datetime('now') WHERE id=?`)
    .run(tier, date + ' ' + new Date().toISOString().slice(11, 19), how, String(b.ref).trim().slice(0, 80), String(b.approvedBy || '').slice(0, 120), String(b.note || '').slice(0, 2000),
      Math.round(value * 100) / 100, file, fileName, fileMime, sha, who, q.status, q.id);
  // Same margin snapshot a signature takes, so Projects compares actuals against the right baseline.
  try {
    const qq = db.prepare('SELECT * FROM quotes WHERE id=?').get(q.id);
    const cc = costQuote(qq);
    const sellSel = cc.mixed ? cc.selected.sell : Object.values(cc.perLine).reduce((a, l) => a + l.tiers[tier].sell, 0);
    const costSel = cc.mixed ? cc.selected.cost : Object.values(cc.perLine).reduce((a, l) => a + l.tiers[tier].cost, 0);
    db.prepare('UPDATE quotes SET quoted_sell=?, quoted_cost=?, accepted_mixed=? WHERE id=?').run(Math.round(sellSel * 100) / 100, Math.round(costSel * 100) / 100, JSON.stringify(cc.changes || []), q.id);
  } catch (e) { console.error('quoted snapshot failed', e.message); }
  require('../utils/contractValue').snapshot(q.id);
  // Earlier accepted revisions of the same job stop counting, as on signing, and wait for
  // the office to close them as the predecessor.
  try {
    db.prepare("SELECT id FROM quotes WHERE parent_number=? AND id<>? AND status='accepted' AND created_at < ?").all(q.parent_number, q.id, q.created_at)
      .forEach(e => supersedeQuote(e.id, q.id, 'later revision won by ' + how, { pending: true }));
  } catch (e) {}
  if (q.lead_id) db.prepare("UPDATE leads SET stage='won', status='Won', next_followup=NULL, stage_override=NULL, override_snapshot=NULL, parked=0, updated_at=datetime('now') WHERE id=?").run(q.lead_id);
  db.prepare('INSERT INTO quote_events (id,quote_id,event_type,payload,viewer) VALUES (?,?,?,?,?)').run(newId(), q.id, 'package_select', JSON.stringify({ tier, accepted: true, manual: true, how, ref: b.ref }), 'internal');
  db.prepare('INSERT INTO audit_log (id,entity_type,entity_id,actor,action,detail) VALUES (?,?,?,?,?,?)')
    .run(newId(), 'quote', q.id, who, 'mark-won', `${q.quote_number} won by ${how} ${b.ref} · $${Math.round(value).toLocaleString('en-AU')} ex GST${quotedTotal != null && Math.round(value) !== quotedTotal ? ` (quoted ${'$' + quotedTotal.toLocaleString('en-AU')})` : ''}`);
  console.log(`[quote] ${q.quote_number} marked won by ${how} (${who})`);
  res.json({ ok: true, value: Math.round(value), quotedTotal, differs: quotedTotal != null && Math.round(value) !== quotedTotal });
});

// Reverse a manual won (wrong PO, wrong quote). Admin only; the approval file and the
// audit line are kept, the job simply stops being a job.
router.post('/:id/unwin', (req, res) => {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'admin only' });
  const q = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Not found' });
  if (q.status !== 'accepted' || q.won_method !== 'manual') return res.status(400).json({ error: 'Only a job marked won by PO/contract can be reverted. An e-signed contract stands.' });
  const back = ['draft', 'sent', 'viewed'].includes(q.won_prev_status) ? q.won_prev_status : 'sent';
  db.prepare(`UPDATE quotes SET status=?, accepted_package=NULL, accepted_at=NULL, quoted_sell=NULL, quoted_cost=NULL, contract_ex=NULL, accepted_mixed=NULL, selections_locked=0,
      won_reverted_at=datetime('now'), link_off=0, updated_at=datetime('now') WHERE id=?`).run(back, q.id);
  if (q.lead_id) db.prepare("UPDATE leads SET stage='quotesent', status='Quoted', next_followup=date('now'), updated_at=datetime('now') WHERE id=?").run(q.lead_id);
  db.prepare('INSERT INTO audit_log (id,entity_type,entity_id,actor,action,detail) VALUES (?,?,?,?,?,?)')
    .run(newId(), 'quote', q.id, req.user.name || req.user.username, 'unwin', `${q.quote_number} reverted from won (${q.won_how} ${q.won_ref})`);
  res.json({ ok: true, status: back });
});

// The approval document as stored.
router.get('/:id/won-file', (req, res) => {
  const q = db.prepare('SELECT won_file, won_file_name, won_file_mime FROM quotes WHERE id=?').get(req.params.id);
  if (!q || !q.won_file) return res.status(404).json({ error: 'No approval document on this quote' });
  res.setHeader('Content-Type', q.won_file_mime || 'application/octet-stream');
  res.setHeader('Content-Disposition', `inline; filename="${(q.won_file_name || 'approval').replace(/"/g, '')}"`);
  res.end(Buffer.from(q.won_file));
});

router.post('/:id/make-sample', (req, res) => {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'admin only' });
  const src = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!src) return res.status(404).json({ error: 'not found' });
  const n = db.prepare('SELECT COUNT(*) c FROM quotes WHERE COALESCE(is_sample,0)=1').get().c + 1;
  const num = 'SAMPLE' + (n > 1 ? '-' + n : '');
  const id = newId();
  db.prepare(`INSERT INTO quotes (id,token,parent_number,quote_number,project_title,client_name,client_email,address,quote_date,validity_days,default_package,payment_schedule,site_notes,special_clauses,siteplan_data,siteplan_mime,applied_surcharges,customer_tier,crew_size,siteplan_na,surcharges_na,status,sent_at,is_sample)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'),1)`).run(
    id, newToken(), num, num, 'Sample — how our quotes work', 'Andrew Mitchell', '',
    '12 Ewos Parade, Cronulla NSW 2230', new Date().toISOString().slice(0, 10), 3650,
    src.default_package, src.payment_schedule, src.site_notes, '', src.siteplan_data, src.siteplan_mime,
    src.applied_surcharges, src.customer_tier, src.crew_size, src.siteplan_na, src.surcharges_na, 'sent');
  const cols = db.prepare('PRAGMA table_info(quote_items)').all().map(c => c.name).filter(c => !['id', 'quote_id'].includes(c));
  const ins = db.prepare(`INSERT INTO quote_items (id, quote_id, ${cols.join(',')}) VALUES (?,?,${cols.map(() => '?').join(',')})`);
  const idMap = {};
  db.prepare('SELECT * FROM quote_items WHERE quote_id=? ORDER BY sort_order, rowid').all(src.id)
    .forEach(it => { const nid = newId(); idMap[it.id] = nid; ins.run(nid, id, ...cols.map(c => it[c])); });
  db.prepare('UPDATE quotes SET applied_surcharges=? WHERE id=?').run(remapSurchargeLines(src.applied_surcharges, idMap), id);
  res.json({ ok: true, id, quoteNumber: num });
});

// Duplicate this quote into a new job. Body: { client, clientEmail, address } (all optional).
router.post('/:id/duplicate', (req, res) => {
  const src = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!src) return res.status(404).json({ error: 'Not found' });
  const q = copyQuote(src, req.body || {});
  db.prepare('INSERT INTO audit_log (id,entity_type,entity_id,actor,action,detail) VALUES (?,?,?,?,?,?)')
    .run(newId(), 'quote', q.id, req.user ? (req.user.name || req.user.username) : '', 'duplicate', `copied from ${src.quote_number}`);
  res.status(201).json(fullQuote(q));
});
// Tick (or untick) one item on a copied quote's pre-send review list.
router.put('/:id/copy-review', (req, res) => {
  const q = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Not found' });
  if (!q.copied_from) return res.status(400).json({ error: 'Not a copied quote' });
  const b = req.body || {};
  if (!COPY_REVIEW.some(r => r.key === b.key)) return res.status(400).json({ error: 'unknown review item' });
  let done = {}; try { done = JSON.parse(q.copy_review || '{}') || {}; } catch (e) {}
  if (b.done) done[b.key] = { by: req.user ? (req.user.name || req.user.username) : '', at: new Date().toISOString().slice(0, 19).replace('T', ' ') };
  else delete done[b.key];
  db.prepare('UPDATE quotes SET copy_review=? WHERE id=?').run(JSON.stringify(done), q.id);
  res.json({ ok: true, copyReview: copyReview(db.prepare('SELECT * FROM quotes WHERE id=?').get(q.id)) });
});

router.post('/:id/revision', (req, res) => {
  const src = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!src) return res.status(404).json({ error: 'Not found' });
  const sibs = db.prepare('SELECT quote_number FROM quotes WHERE parent_number=?').all(src.parent_number);
  let maxSuffix = 0;
  sibs.forEach(s => { const m = String(s.quote_number).match(/\.(\d+)$/); if (m) maxSuffix = Math.max(maxSuffix, Number(m[1])); });
  const newNumber = `${src.parent_number}.${maxSuffix + 1}`;
  const id = newId();
  // Fields that belong to the JOB carry forward; fields that belong to the SENDING of a
  // particular revision (status, signature, sent_*, accepted_*, lost_*) deliberately reset.
  // customer_tier and crew_size both feed pricing, so losing them silently repriced the
  // revision. lead_id keeps the new revision attached to its enquiry. siteplan_na and
  // surcharges_na are decisions the estimator already made about this job.
  db.prepare(`INSERT INTO quotes (id,token,parent_number,quote_number,project_title,client_name,client_email,address,quote_date,validity_days,default_package,payment_schedule,site_notes,special_clauses,siteplan_data,siteplan_mime,applied_surcharges,customer_tier,crew_size,lead_id,siteplan_na,surcharges_na)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, newToken(), src.parent_number, newNumber, src.project_title, src.client_name, src.client_email, src.address,
    new Date().toISOString().slice(0, 10), src.validity_days, src.default_package, src.payment_schedule,
    // A revision is a NEW offer: it inherits the current Editor clauses ('' = inherit),
    // not the text frozen into a previously signed revision.
    src.site_notes, '', src.siteplan_data, src.siteplan_mime, src.applied_surcharges,
    src.customer_tier, src.crew_size, src.lead_id, src.siteplan_na, src.surcharges_na);
  db.prepare('UPDATE quotes SET client_adj_pct=? WHERE id=?').run(src.client_adj_pct ?? null, id);   // same client, same deal
  // Copy EVERY column except the row's own identity. The previous version listed 21 columns
  // by hand and silently dropped 28 others — including custom_desc, custom_tiered, the three
  // custom_spec_* fields and all three val_* prices. That is why a revision showed custom
  // items with their names intact but $0 and an empty scope box: the name was copied, the
  // price and description were not.
  //
  // Enumerating the columns from the table keeps this correct when columns are added later.
  // A hand-written list is a bug waiting for the next migration.
  const cols = db.prepare('PRAGMA table_info(quote_items)').all()
    .map(c => c.name).filter(c => !['id', 'quote_id'].includes(c));
  const ins = db.prepare(`INSERT INTO quote_items (id, quote_id, ${cols.join(',')})
    VALUES (?,?,${cols.map(() => '?').join(',')})`);
  const idMap = {};
  db.prepare('SELECT * FROM quote_items WHERE quote_id=? ORDER BY sort_order, rowid').all(src.id)
    .forEach(it => { const nid = newId(); idMap[it.id] = nid; ins.run(nid, id, ...cols.map(c => it[c])); });
  db.prepare('UPDATE quotes SET applied_surcharges=? WHERE id=?').run(remapSurchargeLines(src.applied_surcharges, idMap), id);
  res.status(201).json(fullQuote(db.prepare('SELECT * FROM quotes WHERE id=?').get(id)));
});

function recalcAllUplifts(quoteId) {
  try {
    const { recalcWasteUplift } = require('../utils/costing');
    db.prepare('SELECT id FROM quote_items WHERE quote_id=?').all(quoteId).forEach(r => recalcWasteUplift(r.id));
  } catch (e) { console.error('uplift recalc all', e.message); }
}
// Two people can have the same quote open. A save carrying a stale updated_at means
// someone else changed it in between — we refuse rather than silently overwrite them.
router.put('/:id', (req, res) => {
  const existing = db.prepare('SELECT rev_no FROM quotes WHERE id=?').get(req.params.id);
  const seen = (req.body || {}).seenRev;
  if (existing && seen != null && Number(seen) !== (existing.rev_no || 0)) {
    return res.status(409).json({
      error: 'Someone else changed this quote while you had it open.',
      conflict: true, serverRev: existing.rev_no || 0,
      hint: 'Your screen is out of date. Reload to see their changes, then make yours again.' });
  }
  const e = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!e) return res.status(404).json({ error: 'Not found' });
  const b = req.body || {};
  db.prepare(`UPDATE quotes SET project_title=?,client_name=?,client_email=?,address=?,quote_date=?,validity_days=?,default_package=?,payment_schedule=?,site_notes=?,special_clauses=?,applied_surcharges=?,siteplan_na=?,surcharges_na=?,customer_tier=?,crew_size=?,updated_at=datetime('now') WHERE id=?`)
    .run(b.projectTitle ?? e.project_title, b.client ?? e.client_name, b.clientEmail ?? e.client_email,
      b.address ?? e.address, b.date ?? e.quote_date, b.validityDays ?? e.validity_days,
      b.defaultPackage ?? e.default_package, b.paymentSchedule ?? e.payment_schedule,
      b.siteNotes ?? e.site_notes, b.specialClauses ?? e.special_clauses,
      b.appliedSurcharges !== undefined ? JSON.stringify(b.appliedSurcharges) : e.applied_surcharges,
      b.siteplanNa !== undefined ? (b.siteplanNa ? 1 : 0) : e.siteplan_na,
      b.surchargesNa !== undefined ? (b.surchargesNa ? 1 : 0) : e.surcharges_na,
      b.customerTier ?? e.customer_tier, b.crewSize ?? e.crew_size,
      req.params.id);
  if ((req.body || {}).customerTier !== undefined) recalcAllUplifts(req.params.id);
  db.prepare('UPDATE quotes SET rev_no=COALESCE(rev_no,0)+1 WHERE id=?').run(req.params.id);
  res.json(fullQuote(db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id)));
});

router.delete('/:id', (req, res) => {
  // Release any lead pointing at this quote, or it stays stuck on "already converted"
  // with a link to a quote that no longer exists.
  try { db.prepare("UPDATE leads SET quote_id=NULL, status=CASE WHEN status='Quoted' THEN 'Contacted' ELSE status END WHERE quote_id=?").run(req.params.id); } catch (e) {}
  db.prepare('DELETE FROM quotes WHERE id=?').run(req.params.id);
  res.status(204).end();
});

router.post('/:id/siteplan', async (req, res) => {
  const { data, mime } = req.body || {};
  // Compress before storing — a raw phone photo is 4-8 MB and would sit in the database
  // (and in every backup) forever.
  let store = data || null, storeMime = mime || null;
  if (data) {
    const { compressBase64 } = require('../utils/images');
    const r = await compressBase64(data, mime);
    store = r.data; storeMime = r.mime;
    if (!r.skipped) console.log(`[img] site plan ${Math.round(r.before / 1024)}KB -> ${Math.round(r.after / 1024)}KB`);
  }
  db.prepare("UPDATE quotes SET siteplan_data=?, siteplan_mime=?, updated_at=datetime('now') WHERE id=?").run(store, storeMime, req.params.id);
  res.json({ ok: true });
});

// items
// Next custom code: C1, C2, C3... across the whole system, so codes never repeat.
function nextCustomCode() {
  const fromItems = db.prepare("SELECT custom_code c FROM quote_items WHERE custom_code LIKE 'C%'").all();
  const fromPrice = db.prepare("SELECT code c FROM price_items WHERE code LIKE 'C%'").all();
  const n = [...fromItems, ...fromPrice]
    .map(r => parseInt(String(r.c).replace(/^C/i, ''), 10))
    .filter(x => !isNaN(x));
  return 'C' + ((n.length ? Math.max(...n) : 0) + 1);
}

// ---- Custom line -> Pricing -> Recipe -------------------------------------------
// A custom line already works on its own quote. Promotion only decides whether it
// joins the reusable deliverable list.
router.post('/pending/:itemId/promote', (req, res) => {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'admin only' });
  const it = db.prepare('SELECT * FROM quote_items WHERE id=?').get(req.params.itemId);
  if (!it) return res.status(404).json({ error: 'not found' });
  if (it.promoted_price_item_id) return res.status(400).json({ error: 'already added to Pricing' });
  if (db.prepare('SELECT id FROM price_items WHERE code=?').get(it.custom_code))
    return res.status(400).json({ error: `Code ${it.custom_code} is already in Pricing` });
  const q = db.prepare('SELECT quote_number FROM quotes WHERE id=?').get(it.quote_id);
  const maxSort = db.prepare('SELECT MAX(sort_order) m FROM price_items').get().m || 0;
  const pid = newId();
  const tiered = !!it.custom_tiered;
  const v = t => tiered ? it['val_' + t] : it.val_standard;
  const c = t => tiered ? it['cost_' + t] : it.cost_standard;
  const sp = t => (tiered ? it['custom_spec_' + t] : it.custom_spec_standard) || it.custom_name;
  db.prepare(`INSERT INTO price_items (id,code,name,unit,behaviour,description,
      basic_spec,basic_sell,standard_spec,standard_sell,premium_spec,premium_sell,
      sort_order,status,from_custom,origin_quote,recipe_status,
      entered_cost_basic,entered_cost_standard,entered_cost_premium)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    pid, it.custom_code, it.custom_name, it.custom_unit || 'ea', it.custom_behaviour || 'none', it.custom_desc || '',
    sp('basic'), v('basic') ?? 0, sp('standard'), v('standard') ?? 0, sp('premium'), v('premium') ?? 0,
    maxSort + 1, 'live', 1, q ? q.quote_number : null, 'pending',
    c('basic') ?? null, c('standard') ?? null, c('premium') ?? null);
  db.prepare("UPDATE quote_items SET promoted_price_item_id=?, promo_status='promoted' WHERE id=?").run(pid, it.id);
  res.status(201).json({ priceItemId: pid, code: it.custom_code });
});
router.post('/pending/:itemId/dismiss', (req, res) => {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'admin only' });
  db.prepare("UPDATE quote_items SET promo_status='declined' WHERE id=?").run(req.params.itemId);
  res.json({ ok: true });
});

router.post('/:id/items', (req, res) => {
  try { db.prepare('UPDATE quotes SET rev_no=COALESCE(rev_no,0)+1 WHERE id=?').run(req.params.id); } catch (e) {}
  const b = req.body || {};
  const qrow = db.prepare('SELECT id, status, sent_at FROM quotes WHERE id=?').get(req.params.id);
  const id = newId();
  const pi = b.priceItemId ? db.prepare('SELECT * FROM price_items WHERE id=?').get(b.priceItemId) : null;
  const snap = snapshotFromPriceItem(pi); // lock current rates onto this quote line
  db.prepare(`INSERT INTO quote_items (id,quote_id,scope,price_item_id,custom_code,custom_name,custom_unit,custom_rate,qty,tier_override,shared_enabled,shared_pct,
    locked_basic_spec,locked_basic_sell,locked_standard_spec,locked_standard_sell,locked_premium_spec,locked_premium_sell,locked_behaviour)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, req.params.id, b.scope || 1, b.priceItemId || null,
    (b.priceItemId ? null : (b.customCode || nextCustomCode())), b.customName || null, b.customUnit || null, b.customRate ?? null,
    b.qty ?? 1, b.tierOverride || null, b.sharedEnabled ? 1 : 0, b.sharedPct ?? 50,
    snap.locked_basic_spec ?? null, snap.locked_basic_sell ?? null, snap.locked_standard_spec ?? null,
    snap.locked_standard_sell ?? null, snap.locked_premium_spec ?? null, snap.locked_premium_sell ?? null, snap.locked_behaviour ?? null);
  // A custom line is effectively a new price item being drafted on a job — record the
  // extra spec now so it can be promoted to Pricing later without re-typing.
  if (!b.priceItemId) {
    db.prepare(`UPDATE quote_items SET custom_desc=?, custom_behaviour=?, custom_tiered=?,
      custom_spec_basic=?, custom_spec_standard=?, custom_spec_premium=?,
      val_basic=?, val_standard=?, val_premium=?, cost_basic=?, cost_standard=?, cost_premium=?,
      value_override=?, promo_status=? WHERE id=?`).run(
      b.customDesc || '', b.customBehaviour || 'none', b.customTiered ? 1 : 0,
      (b.customSpec || {}).Basic || null, (b.customSpec || {}).Standard || null, (b.customSpec || {}).Premium || null,
      (b.value || {}).Basic ?? null, (b.value || {}).Standard ?? null, (b.value || {}).Premium ?? null,
      (b.cost || {}).Basic ?? null, (b.cost || {}).Standard ?? null, (b.cost || {}).Premium ?? null,
      1, b.saveToPricing === false ? 'declined' : 'pending', id);
  }
  // Same deliverable already on the quote? Number this one so RW-1 / RW-2 read clearly.
  //
  // Numbering rule: a DRAFT quote renumbers its siblings 1..n so the codes stay tidy while
  // the quote is being built. Once the quote has been SENT the numbers are frozen — the
  // client's drawings reference "RW-2, side of garage", so that label must never move. New
  // instances added after sending take MAX+1 and gaps left by deletions stay as gaps.
  //
  // MAX+1 rather than COUNT+1: with COUNT, adding after a deletion reissues a number that is
  // already in use (1,2,3 → delete 2 → add → 1,3,3), which put two different walls under one
  // code on the same quote.
  if (b.priceItemId) {
    const sent = !!(qrow && (qrow.sent_at || ['sent', 'viewed', 'accepted'].includes(qrow.status)));
    const max = db.prepare('SELECT MAX(instance_no) m FROM quote_items WHERE quote_id=? AND price_item_id=? AND id<>?')
      .get(req.params.id, b.priceItemId, id).m || 0;
    db.prepare('UPDATE quote_items SET instance_no=?, location_note=? WHERE id=?')
      .run(max + 1, b.locationNote || '', id);
    if (!sent) renumberSiblings(req.params.id, b.priceItemId);
  }
  placeNewLine(req.params.id, id);
  res.status(201).json({ id, code: db.prepare('SELECT custom_code c FROM quote_items WHERE id=?').get(id).c });
});
router.put('/:id/items/:itemId', (req, res) => {
  try { db.prepare('UPDATE quotes SET rev_no=COALESCE(rev_no,0)+1 WHERE id=?').run(req.params.id); } catch (e) {}
  const e = db.prepare('SELECT * FROM quote_items WHERE id=?').get(req.params.itemId);
  if (!e) return res.status(404).json({ error: 'Not found' });
  const b = req.body || {};
  db.prepare(`UPDATE quote_items SET qty=?,tier_override=?,shared_enabled=?,shared_pct=?,custom_name=?,custom_rate=?,scope=?,method=?,wastage_override=? WHERE id=?`)
    .run(b.qty ?? e.qty, b.tierOverride !== undefined ? b.tierOverride : e.tier_override,
      b.sharedEnabled !== undefined ? (b.sharedEnabled ? 1 : 0) : e.shared_enabled,
      b.sharedPct ?? e.shared_pct, b.customName ?? e.custom_name, b.customRate ?? e.custom_rate,
      b.scope ?? e.scope, b.method !== undefined ? b.method : e.method,
      b.wastageOverride !== undefined ? b.wastageOverride : e.wastage_override, req.params.itemId);
  if (b.subDays !== undefined) db.prepare('UPDATE quote_items SET sub_days=? WHERE id=?').run(b.subDays, req.params.itemId);
  // Anything that moves the extra-wastage cost also moves the price uplift.
  if (['wastageOverride', 'qty', 'method', 'tierOverride'].some(k => b[k] !== undefined)) {
    try { require('../utils/costing').recalcWasteUplift(req.params.itemId); } catch (e) { console.error('uplift recalc', e.message); }
  }
  if (b.description !== undefined) db.prepare('UPDATE quote_items SET desc_override=? WHERE id=?').run(b.description || null, req.params.itemId);
  // Site-specific value: sell AND cost together, so margin stays honest.
  if (b.valueOverride !== undefined)
    db.prepare('UPDATE quote_items SET value_override=? WHERE id=?').run(b.valueOverride ? 1 : 0, req.params.itemId);
  ['Basic', 'Standard', 'Premium'].forEach(t => {
    const k = t.toLowerCase();
    if (b.value && b.value[t] !== undefined)
      db.prepare(`UPDATE quote_items SET val_${k}=? WHERE id=?`).run(b.value[t] === '' ? null : Number(b.value[t]), req.params.itemId);
    if (b.cost && b.cost[t] !== undefined)
      db.prepare(`UPDATE quote_items SET cost_${k}=? WHERE id=?`).run(b.cost[t] === '' ? null : Number(b.cost[t]), req.params.itemId);
    if (b.customSpec && b.customSpec[t] !== undefined)
      db.prepare(`UPDATE quote_items SET custom_spec_${k}=? WHERE id=?`).run(b.customSpec[t], req.params.itemId);
  });
  ['customCode:custom_code', 'customName:custom_name', 'customUnit:custom_unit', 'customDesc:custom_desc',
   'customBehaviour:custom_behaviour'].forEach(pair => {
    const [key, col] = pair.split(':');
    if (b[key] !== undefined) db.prepare(`UPDATE quote_items SET ${col}=? WHERE id=?`).run(b[key], req.params.itemId);
  });
  if (b.locationNote !== undefined) db.prepare('UPDATE quote_items SET location_note=? WHERE id=?').run(b.locationNote, req.params.itemId);
  if (b.valueLump !== undefined) db.prepare('UPDATE quote_items SET value_lump=? WHERE id=?').run(b.valueLump ? 1 : 0, req.params.itemId);
  if (b.customTiered !== undefined)
    db.prepare('UPDATE quote_items SET custom_tiered=? WHERE id=?').run(b.customTiered ? 1 : 0, req.params.itemId);
  res.json({ ok: true });
});
// Move lines. Body: { scope, ids } — the full order of that scope's lines, top to bottom.
// The builder sends it for ▲/▼ and for drag-and-drop alike.
router.put('/:id/items-order', (req, res) => {
  const b = req.body || {};
  const scope = Number(b.scope) === 2 ? 2 : 1;
  const have = orderedLines(req.params.id, scope).map(x => x.id);
  const ids = Array.isArray(b.ids) ? b.ids.filter(id => have.includes(id)) : [];
  if (ids.length !== have.length) return res.status(400).json({ error: 'ids must list every line of that scope exactly once' });
  try { db.prepare('UPDATE quotes SET rev_no=COALESCE(rev_no,0)+1 WHERE id=?').run(req.params.id); } catch (e) {}
  writeOrder(ids);
  res.json({ ok: true });
});
// Put everything back in Pricing-list order (instances together, custom lines last).
router.post('/:id/items/tidy', (req, res) => {
  try { db.prepare('UPDATE quotes SET rev_no=COALESCE(rev_no,0)+1 WHERE id=?').run(req.params.id); } catch (e) {}
  tidyOrder(req.params.id);
  res.json({ ok: true });
});
router.delete('/:id/items/:itemId', (req, res) => {
  try { db.prepare('UPDATE quotes SET rev_no=COALESCE(rev_no,0)+1 WHERE id=?').run(req.params.id); } catch (e) {}
  const gone = db.prepare('SELECT price_item_id FROM quote_items WHERE id=?').get(req.params.itemId);
  db.prepare('DELETE FROM quote_items WHERE id=?').run(req.params.itemId);
  // Tidy the remaining codes on a draft. After sending, leave the gap — deleting RW-2 must
  // not turn the client's RW-3 into RW-2 when their drawings already say otherwise.
  const q = db.prepare('SELECT id, status, sent_at FROM quotes WHERE id=?').get(req.params.id);
  if (gone && gone.price_item_id && !quoteIsSent(q)) renumberSiblings(req.params.id, gone.price_item_id);
  res.status(204).end();
});

// Duplicate a line — "another one of these, somewhere else on the property".
// Copies what describes the deliverable (tier, method, spec overrides) but deliberately NOT
// the quantity: each retaining wall is a different length, and a carried-over number that
// looks plausible is worse than an empty box that has to be filled in.
router.post('/:id/items/:itemId/duplicate', (req, res) => {
  try { db.prepare('UPDATE quotes SET rev_no=COALESCE(rev_no,0)+1 WHERE id=?').run(req.params.id); } catch (e) {}
  const src = db.prepare('SELECT * FROM quote_items WHERE id=?').get(req.params.itemId);
  if (!src) return res.status(404).json({ error: 'Not found' });
  const q = db.prepare('SELECT id, status, sent_at FROM quotes WHERE id=?').get(req.params.id);
  const id = newId();
  const cols = Object.keys(src).filter(k => !['id', 'qty', 'instance_no', 'location_note', 'sort_order'].includes(k));
  // Starts at the end, then placeNewLine() slots it next to its sibling (RW-1, RW-2 read
  // together) instead of leaving the second wall stranded at the bottom of the quote.
  const sort = (db.prepare('SELECT MAX(sort_order) m FROM quote_items WHERE quote_id=?').get(req.params.id).m || 0) + 1;
  db.prepare(`INSERT INTO quote_items (id, qty, sort_order, ${cols.join(',')}) VALUES (?,?,?,${cols.map(() => '?').join(',')})`)
    .run(id, 0, sort, ...cols.map(c => src[c]));
  if (src.price_item_id) {
    const max = db.prepare('SELECT MAX(instance_no) m FROM quote_items WHERE quote_id=? AND price_item_id=? AND id<>?')
      .get(req.params.id, src.price_item_id, id).m || 0;
    db.prepare('UPDATE quote_items SET instance_no=?, location_note=? WHERE id=?').run(max + 1, '', id);
    if (!quoteIsSent(q)) renumberSiblings(req.params.id, src.price_item_id);
  }
  placeNewLine(req.params.id, id);
  const row = db.prepare('SELECT instance_no FROM quote_items WHERE id=?').get(id);
  res.status(201).json({ id, instanceNo: row.instance_no });
});

// The quote's behaviour record: every client session, where their time went, package
// comparisons, how far into Accept they got, and the hot/warm/cold signal with its reason.
router.get('/:id/analytics', (req, res) => {
  const q = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Not found' });
  res.json(require('../utils/linkAnalytics').record(q));
});

// Full tier costing for a quote (recipes). Estimators get cost totals + site time but no margin.
// Estimators build and price quotes, but never see what anything costs us.
function stripCosting(c) {
  const o = { ...c };
  ['grossMargin', 'grossMarginPct', 'target', 'belowTarget', 'guidePrice', 'ohDailyRate',
   'ohAllocated', 'ohInRecipes', 'ohRecipeDays', 'netMarginPct', 'wastageSurcharge',
   'wasteUplift', 'takeoff', 'clientAdj', 'belowCost', 'quoteBelowCost'].forEach(k => delete o[k]);
  o.selected = { sell: c.selected ? c.selected.sell : 0, hrs: c.selected ? c.selected.hrs : 0 };
  o.tierTotals = {};
  Object.entries(c.tierTotals || {}).forEach(([t, v]) => o.tierTotals[t] = { sell: v.sell, hrs: v.hrs });
  o.perLine = (c.perLine || []).map(l => {
    const tiers = {};
    Object.entries(l.tiers || {}).forEach(([t, v]) => tiers[t] = { spec: v.spec, rate: v.rate, sell: v.sell });
    const { variantCost, ...rest } = l;
    return { ...rest, tiers };
  });
  o.restricted = true;
  return o;
}
router.get('/:id/costing', (req, res) => {
  const q = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Not found' });
  try { syncDraftLocks(q); } catch (e) {}
  const c = costQuote(q);
  res.json(req.user && req.user.role === 'admin' ? c : stripCosting(c));
});

// Signed-contract PREVIEW (admin): the exact PDF a client receives, before any send.
router.get('/:id/signed-preview', async (req, res) => {
  const q = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!q) return res.status(404).json({ error: 'Not found' });
  // A signed contract is served from the bytes stored at signing — never regenerated.
  // Regenerating would silently rebuild it from today's prices and today's T&Cs under the
  // client's original signature, which is not the document they signed.
  if (q.signed_pdf && q.signed_name) {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="Estate-Landscapers-Signed-Contract-${q.quote_number}.pdf"`);
    res.setHeader('X-Signed-Original', 'true');
    if (q.signed_pdf_sha256) res.setHeader('X-Document-SHA256', q.signed_pdf_sha256);
    return res.end(Buffer.from(q.signed_pdf));
  }
  const { buildSignedPdf } = require('../utils/signedPdf');
  const { pdfPayload } = require('./publicQuote');
  const fq = fullQuote(q);
  const totals = (q.status === 'accepted' && q.won_method === 'manual' && q.won_value != null)
    ? { grandExGst: Math.round(q.won_value), grandIncGst: Math.round(q.won_value * 1.1) }
    : { grandExGst: Math.round(fq.grandExGst), grandIncGst: Math.round(fq.grandIncGst) };
  const settings = {};
  ['company_abn','company_lic','company_address','tagline','warranty_text','standard_conditions','default_special_clauses'].forEach(k => settings[k] = settingGet(k));
  const signed = !!q.signed_name || (q.status === 'accepted' && q.won_method === 'manual');
  // An unsigned quote goes to the PDF exactly as it is. The old version filled
  // signed_name, signed_sig and accepted_at with the client's name and the current time —
  // fabricating a signature record on a document nobody had signed. One amber "preview"
  // line does not undo five pages of "SIGNED <name>" stamps; a preview must be unmistakably
  // unsigned everywhere a signature would appear.
  const preview = { ...q, accepted_package: q.accepted_package || q.default_package };
  try {
    const payload = pdfPayload(preview, preview.accepted_package);
    const pdf = await buildSignedPdf({ quote: preview, totals, settings, ...payload, preview: !signed });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="contract-${q.quote_number}.pdf"`);
    res.send(pdf);
  } catch (e) { res.status(500).json({ error: 'preview failed: ' + e.message }); }
});

module.exports = router;
module.exports.copyQuote = copyQuote;
module.exports.supersedeQuote = supersedeQuote;
module.exports.createQuote = createQuote;
module.exports.fullQuote = fullQuote;
module.exports.cachedTotals = cachedTotals;
