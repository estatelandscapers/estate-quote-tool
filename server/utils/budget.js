// Job budgets and the release gate. See BUDGETS.md.
//
//   signed quote ──▶ budget drafted from that quote's own costing, less the target saving
//                ──▶ an admin adjusts it, sets the start date and approves  ("released")
//                ──▶ only then can the purchase order be issued and the site go live
//
// Applies to quotes signed from the day this went in (setting budget_required_from). Older
// jobs carry on; a budget can be added to any of them, but nothing is held for it.
const { db, settingGet } = require('../db');
const { newId } = require('./ids');

db.exec(`CREATE TABLE IF NOT EXISTS job_budgets (
  quote_id TEXT PRIMARY KEY, status TEXT DEFAULT 'draft', saving_pct REAL DEFAULT 10,
  costed TEXT, budget TEXT, lines TEXT,
  hours REAL, crew INTEGER, hours_per_day REAL, crew_days REAL, sub_days REAL, costed_hours REAL, costed_crew_days REAL,
  small_job INTEGER, start_date TEXT, notes TEXT,
  approved_by TEXT, approved_at TEXT, reopened_at TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS job_sites (quote_id TEXT PRIMARY KEY, site_id TEXT, site_name TEXT, status TEXT, live INTEGER DEFAULT 0,
  supervisor TEXT, start_date TEXT, short_job INTEGER, reported_at TEXT DEFAULT (datetime('now')));`);
const setting = (k, v) => db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));
if (!settingGet('budget_required_from')) setting('budget_required_from', new Date().toISOString().slice(0, 19).replace('T', ' '));

const KINDS = [['material', 'Materials'], ['plant', 'Plant and equipment'], ['labour', 'Labour'], ['sub', 'Subcontractors'], ['delivery', 'Delivery'], ['overhead', 'Site overheads']];
const SMALL_DAYS = 2;                              // a job of this many crew days or fewer gets the short site routine
const savingDefault = () => { const n = parseFloat(settingGet('budget_saving_pct')); return n >= 0 && n <= 50 ? n : 10; };
const r0 = n => Math.round(n || 0), r1 = n => Math.round((n || 0) * 10) / 10;
const parse = (s, d) => { try { return JSON.parse(s) || d; } catch (e) { return d; } };
const sell = q => require('./contractValue').contractEx(q) || q.quoted_sell || 0;
const today = () => require('./refs').sydneyParts().ymd;

// Does this job have to be released before it can go to site?
const required = q => !!q && q.status === 'accepted' && !q.is_sample && String(q.accepted_at || '') >= String(settingGet('budget_required_from') || '9999');

// The signed configuration, costed: what the quote said this job would cost us.
function costing(q) {
  const { costQuote } = require('./costing');
  const c = costQuote({ ...q, default_package: q.accepted_package || q.default_package }, { useSelections: true });
  const s = c.selected;
  const costed = { material: r0(s.matCost), plant: r0(s.plantCost), labour: r0(s.labCost), sub: r0(s.subCost), delivery: r0(s.delivery), overhead: r0(s.ohCost) };
  const lines = c.perLine.map(l => { const t = l.tiers[l.selected] || {}; return { code: l.code, name: l.name, spec: t.spec || '', qty: l.qty, unit: l.unit, cost: r0(t.cost), hours: r1(t.hrs), subDays: r1(t.subDays) }; })
    .filter(l => l.name);
  return { costed, lines, hours: c.hours, crew: c.crew, hoursPerDay: Math.max(1, parseFloat(settingGet('hours_per_day') || '8')), crewDays: c.crewDays, subDays: c.subDays };
}
const apply = (costed, pct) => Object.fromEntries(KINDS.map(([k]) => [k, r0((costed[k] || 0) * (1 - pct / 100))]));
const halfUp = n => Math.max(0.5, Math.ceil((n || 0) * 2 - 1e-9) / 2);   // crew days in half days, never rounded down to nothing

// Make (or rebuild) the draft for a signed quote. An approved budget is never touched here.
function draft(q, { rebuild = false, savingPct } = {}) {
  const cur = db.prepare('SELECT * FROM job_budgets WHERE quote_id=?').get(q.id);
  if (cur && (!rebuild || cur.status === 'approved')) return cur;
  const c = costing(q);
  const pct = savingPct != null ? savingPct : cur ? cur.saving_pct : savingDefault();
  const hours = r1(c.hours * (1 - pct / 100));
  const crewDays = c.hours > 0 ? halfUp(hours / c.crew / c.hoursPerDay) : 0;
  // A revision of a job that was already released keeps the start date it was given.
  const prev = cur ? null : db.prepare(`SELECT b.start_date FROM job_budgets b JOIN quotes x ON x.id=b.quote_id WHERE x.parent_number=? AND x.id<>? AND b.start_date IS NOT NULL ORDER BY b.updated_at DESC LIMIT 1`).get(q.parent_number, q.id);
  const vals = [pct, JSON.stringify(c.costed), JSON.stringify(apply(c.costed, pct)), JSON.stringify(c.lines), hours, c.crew, c.hoursPerDay, crewDays, c.subDays, c.hours, c.crewDays];
  if (cur) db.prepare(`UPDATE job_budgets SET saving_pct=?, costed=?, budget=?, lines=?, hours=?, crew=?, hours_per_day=?, crew_days=?, sub_days=?, costed_hours=?, costed_crew_days=?, updated_at=datetime('now') WHERE quote_id=?`).run(...vals, q.id);
  else db.prepare(`INSERT INTO job_budgets (saving_pct,costed,budget,lines,hours,crew,hours_per_day,crew_days,sub_days,costed_hours,costed_crew_days,quote_id,start_date) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(...vals, q.id, prev ? prev.start_date : null);
  return db.prepare('SELECT * FROM job_budgets WHERE quote_id=?').get(q.id);
}
// Every signed quote that needs a budget has a draft waiting. Cheap; safe to call often.
function ensureDrafts() {
  const from = settingGet('budget_required_from') || '9999';
  const rows = db.prepare(`SELECT q.* FROM quotes q WHERE q.status='accepted' AND COALESCE(q.is_sample,0)=0 AND q.accepted_at>=? AND NOT EXISTS (SELECT 1 FROM job_budgets b WHERE b.quote_id=q.id)`).all(from);
  for (const q of rows) {
    try {
      draft(q);
      console.log(`[budget] draft made for ${q.quote_number} (${q.client_name})`);
      require('./push').notify({ title: `Signed: set the budget for ${q.quote_number}`, body: `${q.client_name} · approve the budget and start date before this job goes to site.`, url: '/admin/?tab=jobs', tag: 'budget-' + q.id }).catch(() => {});
    } catch (e) { console.log('[budget] draft failed for', q.quote_number, e.message); }
  }
  return rows.length;
}

// The site copy carries no prices at all, including ones written into a description ("allowance $300").
const noMoney = t => String(t || '').replace(/\s*\([^()]*\$[^()]*\)/g, '').replace(/\$\s?[\d,]+(?:\.\d+)?(?:\s?(?:k|ea|each|per\s+\w+|\/\s?\w+))?/gi, '').replace(/\s{2,}/g, ' ').trim();
const smallOf = b => b.small_job != null ? !!b.small_job : ((b.crew_days || 0) + (b.sub_days || 0)) > 0 && ((b.crew_days || 0) + (b.sub_days || 0)) <= SMALL_DAYS;
const siteOf = quoteId => { const s = db.prepare('SELECT * FROM job_sites WHERE quote_id=?').get(quoteId); return s ? { siteId: s.site_id, name: s.site_name, status: s.status, live: !!s.live, supervisor: s.supervisor || '', startDate: s.start_date, reportedAt: s.reported_at } : null; };

// The whole budget, as the office sees it. money=false removes every dollar figure (the site copy).
function view(q, { money = true } = {}) {
  const b = db.prepare('SELECT * FROM job_budgets WHERE quote_id=?').get(q.id);
  const base = { quoteId: q.id, quoteNumber: q.quote_number, client: q.client_name, address: q.address, projectTitle: q.project_title || '',
    acceptedAt: q.accepted_at, required: required(q), exists: !!b, site: siteOf(q.id) };
  if (!b) return { ...base, status: 'none', released: !required(q) };
  const costed = parse(b.costed, {}), budget = parse(b.budget, {}), lines = parse(b.lines, []);
  const out = { ...base, status: b.status, released: b.status === 'approved' || !required(q), approved: b.status === 'approved',
    startDate: b.start_date || null, smallJob: smallOf(b), smallJobSet: b.small_job != null, notes: b.notes || '',
    crew: b.crew, hoursPerDay: b.hours_per_day, hours: b.hours, crewDays: b.crew_days, subDays: b.sub_days, costedHours: b.costed_hours, costedCrewDays: b.costed_crew_days,
    approvedBy: b.approved_by || '', approvedAt: b.approved_at || null, updatedAt: b.updated_at,
    lines: lines.map(l => money ? l : { code: l.code, name: noMoney(l.name), spec: noMoney(l.spec), qty: l.qty, unit: l.unit, hours: l.hours, subDays: l.subDays }) };
  if (!money) return out;
  const tot = o => KINDS.reduce((a, [k]) => a + (o[k] || 0), 0);
  const s = sell(q), ct = tot(costed), bt = tot(budget);
  return { ...out, savingPct: b.saving_pct, kinds: KINDS.map(([k, label]) => ({ key: k, label, costed: costed[k] || 0, budget: budget[k] || 0 })),
    costedTotal: ct, budgetTotal: bt, saving: ct - bt, sellExGst: r0(s), quotedCost: r0(q.quoted_cost || 0),
    costedMarginPct: s > 0 ? r1((s - ct) / s * 100) : null, budgetMarginPct: s > 0 ? r1((s - bt) / s * 100) : null };
}

function save(q, body, who) {
  const b = draft(q);
  if (b.status === 'approved') throw Object.assign(new Error('This budget is approved. Reopen it to change it.'), { status: 409 });
  const num = (v, max) => { const n = parseFloat(v); if (!(n >= 0 && n <= max)) throw Object.assign(new Error('Enter a number of 0 or more.'), { status: 400 }); return n; };
  let budget = parse(b.budget, {}), pct = b.saving_pct, hours = b.hours, crewDays = b.crew_days;
  if (body.savingPct !== undefined && num(body.savingPct, 50) !== b.saving_pct) {       // a new saving re-works every line from the costing
    pct = num(body.savingPct, 50); budget = apply(parse(b.costed, {}), pct);
    hours = r1((b.costed_hours || 0) * (1 - pct / 100)); crewDays = hours > 0 ? halfUp(hours / Math.max(1, b.crew) / Math.max(1, b.hours_per_day)) : 0;
  }
  if (body.budget && typeof body.budget === 'object') for (const [k] of KINDS) if (body.budget[k] !== undefined && body.budget[k] !== '') budget[k] = r0(num(body.budget[k], 5e7));
  if (body.crewDays !== undefined && body.crewDays !== '') { crewDays = num(body.crewDays, 2000); hours = r1(crewDays * Math.max(1, b.crew) * Math.max(1, b.hours_per_day)); }
  let start = b.start_date;
  if (body.startDate !== undefined) { start = body.startDate ? String(body.startDate).slice(0, 10) : null; if (start && !/^\d{4}-\d{2}-\d{2}$/.test(start)) throw Object.assign(new Error('Enter the start date.'), { status: 400 }); }
  const small = body.smallJob === undefined ? b.small_job : body.smallJob === null || body.smallJob === 'auto' ? null : body.smallJob ? 1 : 0;
  db.prepare(`UPDATE job_budgets SET saving_pct=?, budget=?, hours=?, crew_days=?, start_date=?, small_job=?, notes=?, updated_at=datetime('now') WHERE quote_id=?`)
    .run(pct, JSON.stringify(budget), hours, crewDays, start, small, body.notes !== undefined ? String(body.notes || '').slice(0, 2000) : b.notes, q.id);
  return view(q);
}
const log = (q, who, action, detail) => { try { db.prepare('INSERT INTO audit_log (id,entity_type,entity_id,actor,action,detail) VALUES (?,?,?,?,?,?)').run(newId(), 'budget', q.id, who || '', action, detail || ''); } catch (e) {} };
function approve(q, who) {
  const b = draft(q);
  if (!b.start_date) throw Object.assign(new Error('Set the start date before approving. The site goes live on that day.'), { status: 400 });
  db.prepare(`UPDATE job_budgets SET status='approved', approved_by=?, approved_at=datetime('now'), updated_at=datetime('now') WHERE quote_id=?`).run(who || '', q.id);
  db.prepare("UPDATE quotes SET updated_at=datetime('now') WHERE id=?").run(q.id);        // so the site tool's "changed since" check picks it up
  const v = view(q);
  log(q, who, 'approve', `budget $${v.budgetTotal} · start ${v.startDate} · ${v.crewDays} crew days${v.smallJob ? ' · small job' : ''}`);
  console.log(`[budget] ${q.quote_number} released by ${who}: start ${v.startDate}, ${v.crewDays} crew days`);
  return v;
}
function reopen(q, who) {
  db.prepare(`UPDATE job_budgets SET status='draft', reopened_at=datetime('now'), updated_at=datetime('now') WHERE quote_id=?`).run(q.id);
  db.prepare("UPDATE quotes SET updated_at=datetime('now') WHERE id=?").run(q.id);
  log(q, who, 'reopen', '');
  return view(q);
}
// May this job's purchase order be issued, and its site worked? null = yes; otherwise the reason.
function blocked(quoteId) {
  const q = db.prepare('SELECT * FROM quotes WHERE id=?').get(quoteId);
  if (!q || !required(q)) return null;
  const b = db.prepare('SELECT status FROM job_budgets WHERE quote_id=?').get(q.id);
  return b && b.status === 'approved' ? null : `Quote ${q.quote_number} is not released yet. An admin approves its budget and start date first (Projects → Budget).`;
}

// What the site tool is told (never a dollar figure).
function release(q) {
  const b = db.prepare('SELECT * FROM job_budgets WHERE quote_id=?').get(q.id);
  const req = required(q), ok = !!b && b.status === 'approved';
  return { required: req, approved: ok, released: ok || !req, startDate: ok ? b.start_date : null, smallJob: b ? smallOf(b) : false,
    crewDays: b ? b.crew_days : null, subDays: b ? b.sub_days : null, crew: b ? b.crew : null, approvedAt: ok ? b.approved_at : null };
}
function siteReport(q, body) {
  const s = v => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim();
  db.prepare(`INSERT INTO job_sites (quote_id,site_id,site_name,status,live,supervisor,start_date,short_job,reported_at) VALUES (?,?,?,?,?,?,?,?,datetime('now'))
    ON CONFLICT(quote_id) DO UPDATE SET site_id=excluded.site_id, site_name=excluded.site_name, status=excluded.status, live=excluded.live, supervisor=excluded.supervisor,
      start_date=excluded.start_date, short_job=excluded.short_job, reported_at=datetime('now')`)
    .run(q.id, s(body.siteId).slice(0, 80), s(body.name).slice(0, 160), s(body.status).slice(0, 20), body.live ? 1 : 0, s(body.supervisor).slice(0, 160), s(body.startDate).slice(0, 10) || null, body.shortJob ? 1 : 0);
  return { ok: true };
}

// ---- what needs someone's attention -------------------------------------------------------
//   unreleased   signed (and required) but no approved budget
//   startRisk    released, starting within 2 days or already started, and the site is not live or has no supervisor
function alerts() {
  ensureDrafts();
  const from = settingGet('budget_required_from') || '9999', t = today();
  const soon = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
  const rows = db.prepare(`SELECT q.* FROM quotes q WHERE q.status='accepted' AND COALESCE(q.is_sample,0)=0 AND q.accepted_at>=? ORDER BY q.accepted_at`).all(from);
  const unreleased = [], startRisk = [];
  for (const q of rows) {
    const b = db.prepare('SELECT * FROM job_budgets WHERE quote_id=?').get(q.id);
    const po = db.prepare("SELECT status FROM purchase_orders WHERE quote_id=? AND COALESCE(superseded,0)=0").get(q.id);
    if (po && po.status === 'closed') continue;                    // finished
    const row = { quoteId: q.id, quoteNumber: q.quote_number, client: q.client_name, signed: String(q.accepted_at || '').slice(0, 10) };
    if (!b || b.status !== 'approved') { unreleased.push({ ...row, days: Math.max(0, Math.floor((Date.now() - new Date(String(q.accepted_at).replace(' ', 'T') + 'Z')) / 864e5)) }); continue; }
    const s = siteOf(q.id);
    if (b.start_date && b.start_date <= soon) {
      const why = !s ? 'no site exists in the site tool' : !s.supervisor ? 'no supervisor is assigned to the site' : (b.start_date <= t && !s.live) ? 'the site is not live' : null;
      if (why) startRisk.push({ ...row, startDate: b.start_date, started: b.start_date <= t, why });
    }
  }
  return { unreleased, startRisk, count: unreleased.length + startRisk.length };
}
// Once a morning (8 am Sydney): one notification listing what is holding jobs up.
function tick() {
  try {
    const p = require('./refs').sydneyParts(), hour = new Date().toLocaleString('en-AU', { timeZone: 'Australia/Sydney', hour: 'numeric', hour12: false });
    ensureDrafts();
    if (parseInt(hour, 10) < 8 || settingGet('budget_alert_day') === p.ymd) return;
    setting('budget_alert_day', p.ymd);
    const a = alerts();
    if (!a.count) return;
    const parts = [];
    if (a.unreleased.length) parts.push(`${a.unreleased.length} signed job${a.unreleased.length === 1 ? '' : 's'} not released: ${a.unreleased.map(x => x.quoteNumber).join(', ')}`);
    a.startRisk.forEach(x => parts.push(`${x.quoteNumber} ${x.started ? 'has started' : 'starts ' + x.startDate}: ${x.why}`));
    console.log('[budget] morning alert: ' + parts.join(' | '));
    require('./push').notify({ title: 'Critical: jobs not ready for site', body: parts.join(' · ').slice(0, 300), url: '/admin/?tab=jobs', tag: 'budget-alert' }).catch(() => {});
  } catch (e) { console.log('[budget] tick', e.message); }
}
function start() { setTimeout(tick, 20000); setInterval(tick, 10 * 60e3); }

module.exports = { KINDS, SMALL_DAYS, required, draft, ensureDrafts, view, save, approve, reopen, blocked, release, siteReport, alerts, tick, start, savingDefault };
