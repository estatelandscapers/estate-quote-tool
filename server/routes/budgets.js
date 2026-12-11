// Job budgets: the screen data, approval, and the two printable copies. Rules in utils/budget.js.
const express = require('express');
const { db, settingGet } = require('../db');
const B = require('../utils/budget');
const router = express.Router();
const isAdmin = req => req.user && req.user.role === 'admin';
const adminOnly = (req, res, next) => isAdmin(req) ? next() : res.status(403).json({ error: 'admin only' });
const who = req => (req.user && (req.user.name || req.user.username)) || '';
const quoteOf = (req, res) => {
  const q = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!q || q.is_sample || q.status !== 'accepted') { res.status(404).json({ error: 'That quote is not a signed job.' }); return null; }
  return q;
};
const run = (res, fn) => { try { res.json(fn()); } catch (e) { res.status(e.status || 500).json({ error: e.message }); } };

// What is holding jobs up (board and Projects banner). Everyone signed in sees it; no dollars in it.
router.get('/alerts', (req, res) => res.json(B.alerts()));
// One line per job for the Projects list.
router.get('/', (req, res) => {
  B.ensureDrafts();
  const rows = db.prepare("SELECT * FROM quotes WHERE status='accepted' AND COALESCE(is_sample,0)=0").all();
  res.json(rows.map(q => { const v = B.view(q, { money: isAdmin(req) }); return { quoteId: q.id, required: v.required, status: v.status, released: v.released, startDate: v.startDate || null,
    smallJob: !!v.smallJob, crewDays: v.crewDays ?? null, site: v.site, ...(isAdmin(req) ? { budgetTotal: v.budgetTotal ?? null, costedTotal: v.costedTotal ?? null, budgetMarginPct: v.budgetMarginPct ?? null } : {}) }; }));
});
router.get('/:id', (req, res) => { const q = quoteOf(req, res); if (!q) return; run(res, () => { if (isAdmin(req) && B.required(q)) B.draft(q); return B.view(q, { money: isAdmin(req) }); }); });
router.post('/:id/draft', adminOnly, (req, res) => { const q = quoteOf(req, res); if (!q) return; run(res, () => { B.draft(q, { rebuild: !!(req.body || {}).rebuild }); return B.view(q); }); });
router.put('/:id', adminOnly, (req, res) => { const q = quoteOf(req, res); if (!q) return; run(res, () => B.save(q, req.body || {}, who(req))); });
router.post('/:id/approve', adminOnly, (req, res) => { const q = quoteOf(req, res); if (!q) return; run(res, () => { if (req.body && Object.keys(req.body).length) B.save(q, req.body, who(req)); return B.approve(q, who(req)); }); });
router.post('/:id/reopen', adminOnly, (req, res) => { const q = quoteOf(req, res); if (!q) return; run(res, () => B.reopen(q, who(req))); });

// ---- the two copies ---------------------------------------------------------------------
//   office  every figure: costed, budget, saving, margin               (admin only)
//   site    quantities and days only, not one dollar                   (any signed-in user)
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => '$' + Math.round(n || 0).toLocaleString('en-AU');
const dmy = d => d ? new Date(d + 'T00:00:00Z').toLocaleDateString('en-AU', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : 'not set';
const num = n => (Math.round((n || 0) * 10) / 10).toLocaleString('en-AU');
router.get('/:id/print', (req, res) => {
  const q = db.prepare('SELECT * FROM quotes WHERE id=?').get(req.params.id);
  if (!q || q.status !== 'accepted') return res.status(404).send('Not a signed job.');
  const office = req.query.copy !== 'site';
  if (office && !isAdmin(req)) return res.status(403).send('The office copy is for admins. Ask for the site copy.');
  const v = B.view(q, { money: office });
  if (!v.exists) return res.status(404).send('This job has no budget yet.');
  const perDay = Math.max(1, v.crew || 2) * Math.max(1, v.hoursPerDay || 8);
  const days = h => h ? num(Math.max(0.1, h / perDay)) : '';
  const state = v.approved ? `Approved by ${esc(v.approvedBy || 'admin')} · ${esc(String(v.approvedAt || '').slice(0, 10))}` : 'DRAFT: not approved';
  const head = `<div class="hd"><div><div class="brand">ESTATE <span>LANDSCAPERS</span></div><div class="muted">${esc(settingGet('company_name') || '')}</div></div>
    <div class="tag ${office ? 'office' : 'site'}">${office ? 'OFFICE COPY · with cost' : 'SITE COPY · no cost'}</div></div>
    <h1>${office ? 'Job budget' : 'Job brief'} · ${esc(v.quoteNumber)}</h1>
    <table class="meta"><tr><td><b>Client</b><br>${esc(v.client || '')}</td><td><b>Site</b><br>${esc(v.address || '')}</td><td><b>Start</b><br>${esc(dmy(v.startDate))}</td><td><b>Status</b><br>${state}</td></tr></table>`;
  const time = `<h2>Time allowed</h2><table class="meta"><tr><td><b>Crew days</b><br><span class="big">${num(v.crewDays)}</span></td><td><b>Crew size</b><br><span class="big">${esc(v.crew)}</span></td>
    <td><b>Subcontractor days</b><br><span class="big">${num(v.subDays)}</span></td><td><b>Routine</b><br>${v.smallJob ? 'Short job: daily steps only' : 'Full site routine'}</td></tr></table>`;
  let body;
  if (office) {
    body = `<h2>Budget</h2><table><thead><tr><th>Category</th><th class="r">Costed in the quote</th><th class="r">Budget</th><th class="r">Saving</th></tr></thead><tbody>
      ${v.kinds.filter(k => k.costed || k.budget).map(k => `<tr><td>${esc(k.label)}</td><td class="r">${money(k.costed)}</td><td class="r"><b>${money(k.budget)}</b></td><td class="r">${money(k.costed - k.budget)}</td></tr>`).join('')}
      <tr class="tot"><td>Total</td><td class="r">${money(v.costedTotal)}</td><td class="r">${money(v.budgetTotal)}</td><td class="r">${money(v.saving)} (${num(v.savingPct)}%)</td></tr></tbody></table>
      <table class="meta"><tr><td><b>Contract value ex GST</b><br><span class="big">${money(v.sellExGst)}</span></td><td><b>Margin as costed</b><br><span class="big">${v.costedMarginPct != null ? num(v.costedMarginPct) + '%' : '—'}</span></td>
        <td><b>Margin at budget</b><br><span class="big">${v.budgetMarginPct != null ? num(v.budgetMarginPct) + '%' : '—'}</span></td><td><b>Labour hours</b><br>${num(v.hours)} budget · ${num(v.costedHours)} costed</td></tr></table>
      ${time}
      <h2>Scope, as costed</h2><table><thead><tr><th>Code</th><th>Item</th><th class="r">Qty</th><th>Unit</th><th class="r">Hours</th><th class="r">Cost</th></tr></thead><tbody>
      ${v.lines.map(l => `<tr><td>${esc(l.code || '')}</td><td>${esc(l.name)}${l.spec ? `<div class="muted">${esc(l.spec)}</div>` : ''}</td><td class="r">${num(l.qty)}</td><td>${esc(l.unit || '')}</td><td class="r">${l.hours ? num(l.hours) : ''}</td><td class="r">${money(l.cost)}</td></tr>`).join('')}</tbody></table>`;
  } else {
    body = `${time}
      <h2>Scope and time per item</h2><table><thead><tr><th>Code</th><th>Item</th><th class="r">Qty</th><th>Unit</th><th class="r">Crew days</th><th class="r">Sub days</th></tr></thead><tbody>
      ${v.lines.map(l => `<tr><td>${esc(l.code || '')}</td><td>${esc(l.name)}${l.spec ? `<div class="muted">${esc(l.spec)}</div>` : ''}</td><td class="r">${num(l.qty)}</td><td>${esc(l.unit || '')}</td><td class="r">${days(l.hours)}</td><td class="r">${l.subDays ? num(l.subDays) : ''}</td></tr>`).join('')}</tbody></table>
      <p class="muted">Days per item are the quote's allowance and add up to more than the crew days above, which is the target for the whole job.</p>`;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${office ? 'Budget' : 'Job brief'} ${esc(v.quoteNumber)}</title>
<style>*{box-sizing:border-box}body{font-family:Arial,Helvetica,sans-serif;font-size:12.5px;color:#000;margin:0;padding:24px;max-width:900px;margin:auto}
.hd{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;border-bottom:3px solid #1E5BFF;padding-bottom:10px}.brand{font-weight:800;font-size:20px;letter-spacing:1px}.brand span{font-weight:500}
.tag{font-weight:800;font-size:11px;letter-spacing:.8px;padding:6px 10px;border-radius:6px;white-space:nowrap}.tag.office{background:#000;color:#fff}.tag.site{background:#1E5BFF;color:#fff}
h1{font-size:18px;margin:16px 0 8px}h2{font-size:13px;margin:18px 0 6px;text-transform:uppercase;letter-spacing:.6px;color:#444}
table{width:100%;border-collapse:collapse;margin-bottom:6px}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #ddd;vertical-align:top}th{font-size:10.5px;text-transform:uppercase;letter-spacing:.5px;color:#555;background:#F5F5F5}
.r{text-align:right;white-space:nowrap}.tot td{font-weight:800;border-top:2px solid #000}.meta td{border:1px solid #ddd;width:25%}.big{font-size:17px;font-weight:800}.muted{color:#666;font-size:11px}
.notes{border:1px solid #ddd;border-radius:6px;padding:8px 10px;white-space:pre-wrap}.bar{margin:14px 0}.bar button{font:inherit;font-weight:700;padding:8px 14px;border-radius:8px;border:0;background:#1E5BFF;color:#fff;cursor:pointer}
@media print{.bar{display:none}body{padding:0}}@media(max-width:600px){.meta td{display:block;width:100%}body{padding:14px}}</style></head><body>
<div class="bar"><button onclick="window.print()">Print or save as PDF</button></div>
${head}${body}${v.notes ? `<h2>Notes</h2><div class="notes">${esc(v.notes)}</div>` : ''}
<p class="muted" style="margin-top:18px">${office ? 'Confidential: contains costs and margin. Not for site.' : 'This copy carries no prices.'} Printed ${esc(new Date().toLocaleString('en-AU', { timeZone: 'Australia/Sydney' }))}.</p></body></html>`);
});
module.exports = router;
