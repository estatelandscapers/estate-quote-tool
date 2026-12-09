// What hipages costs, so the Marketing tab can count it with Google and Meta. See MARKETING-HIPAGES.md.
//
//   cost of a lead   = the credits hipages charged to accept it × the dollar value of a credit
//   cost of a period = those lead costs + the monthly membership for the days in the period
//
// The hipages bot reports every accepted job (its own accepts as they happen, and the ones
// accepted by hand in hipages from its nightly sweep). Nothing is typed in by hand.
// All dollars are ex GST, like the Google and Meta figures.
const { db, settingGet } = require('../db');

db.exec(`CREATE TABLE IF NOT EXISTS hip_costs (job_id TEXT PRIMARY KEY, credits REAL, day TEXT, suburb TEXT, postcode TEXT, category TEXT,
  estimated INTEGER DEFAULT 0, accepted_by TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS hip_costs_day ON hip_costs(day);`);

const num = (k, d) => { const n = parseFloat(settingGet(k)); return Number.isFinite(n) && n >= 0 ? n : d; };
const rate = () => num('hip_credit_rate', 1);                       // dollars per credit, ex GST
const feeMonthly = () => num('hip_monthly_fee', 754.45);            // $829.90 inc GST = $754.45 ex GST
const feePerDay = () => feeMonthly() * 12 / 365;

// The bot's report. rows: [{ job_id, credits, day:'YYYY-MM-DD', suburb, postcode, category, estimated, by }]
function ingest(rows) {
  const up = db.prepare(`INSERT INTO hip_costs (job_id,credits,day,suburb,postcode,category,estimated,accepted_by) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(job_id) DO UPDATE SET
      credits = CASE WHEN excluded.estimated=0 OR hip_costs.estimated=1 THEN excluded.credits ELSE hip_costs.credits END,
      estimated = CASE WHEN excluded.estimated=0 THEN 0 ELSE hip_costs.estimated END,
      day = COALESCE(hip_costs.day, excluded.day), suburb = COALESCE(NULLIF(excluded.suburb,''), hip_costs.suburb),
      postcode = COALESCE(NULLIF(excluded.postcode,''), hip_costs.postcode), category = COALESCE(NULLIF(excluded.category,''), hip_costs.category),
      accepted_by = CASE WHEN hip_costs.accepted_by='bot' THEN 'bot' ELSE excluded.accepted_by END, updated_at = datetime('now')`);
  let n = 0;
  for (const r of (Array.isArray(rows) ? rows : []).slice(0, 2000)) {
    const job = String(r.job_id || '').trim(), credits = Number(r.credits), day = String(r.day || '').slice(0, 10);
    if (!/^\d{4,15}$/.test(job) || !(credits >= 0 && credits <= 1000) || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const s = (v, m) => String(v || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, m);
    up.run(job, credits, day, s(r.suburb, 60), s(r.postcode, 4), s(r.category, 80), r.estimated ? 1 : 0, r.by === 'bot' ? 'bot' : 'manual');
    n++;
  }
  if (n) db.prepare("INSERT INTO settings (key,value) VALUES ('hip_cost_last', datetime('now')) ON CONFLICT(key) DO UPDATE SET value=datetime('now')").run();
  return { ok: true, saved: n };
}

// Spend between two dates (from inclusive, to exclusive; to omitted = up to now).
function spend(from, to) {
  const r = to ? db.prepare('SELECT COALESCE(SUM(credits),0) c, COUNT(*) n, COALESCE(SUM(estimated),0) e FROM hip_costs WHERE day>=? AND day<?').get(from, to)
    : db.prepare('SELECT COALESCE(SUM(credits),0) c, COUNT(*) n, COALESCE(SUM(estimated),0) e FROM hip_costs WHERE day>=?').get(from);
  const days = Math.max(0, Math.round(((to ? new Date(to + 'T00:00:00Z') : new Date()) - new Date(from + 'T00:00:00Z')) / 864e5));
  // The membership only counts for days the account was actually in use here.
  const first = (db.prepare('SELECT MIN(day) d FROM hip_costs').get() || {}).d;
  const active = first ? Math.max(0, Math.min(days, Math.round(((to ? new Date(to + 'T00:00:00Z') : new Date()) - new Date((first > from ? first : from) + 'T00:00:00Z')) / 864e5))) : 0;
  const creditSpend = r.c * rate(), fee = feePerDay() * active;
  return { credits: Math.round(r.c), creditSpend, fee, total: creditSpend + fee, accepted: r.n, estimated: r.e, rate: rate(), feeMonthly: feeMonthly() };
}
const lastUpdate = () => settingGet('hip_cost_last') || null;
const rows = (from) => db.prepare('SELECT * FROM hip_costs WHERE day>=? ORDER BY day DESC, job_id DESC').all(from);
module.exports = { ingest, spend, rate, feeMonthly, lastUpdate, rows };
