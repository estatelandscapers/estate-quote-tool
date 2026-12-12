// What hipages costs, so the Marketing tab can count it with Google and Meta. See MARKETING-HIPAGES.md.
//
//   cost of a period = the monthly membership for the days in the period. Nothing else: the
//                      membership ($823.90 inc GST = $749.00 ex GST) includes 980 credits a month.
//   value of a credit = membership ÷ credits included (about $0.76 ex GST)
//   cost of a lead    = the credits hipages charged to accept it × that value, i.e. its share of
//                       the membership. Credits not used in the period show as "unused".
//   A calendar month using more credits than are included is flagged, not costed: hipages would
//   only charge more if top-up credits were bought.
//
// The hipages bot reports every accepted job (its own accepts as they happen, and the ones
// accepted by hand in hipages from its nightly sweep). Nothing is typed in by hand.
// All dollars are ex GST, like the Google and Meta figures.
const { db, settingGet } = require('../db');

db.exec(`CREATE TABLE IF NOT EXISTS hip_costs (job_id TEXT PRIMARY KEY, credits REAL, day TEXT, suburb TEXT, postcode TEXT, category TEXT,
  estimated INTEGER DEFAULT 0, accepted_by TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS hip_costs_day ON hip_costs(day);`);

const num = (k, d) => { const n = parseFloat(settingGet(k)); return Number.isFinite(n) && n >= 0 ? n : d; };
// The figures entered before 12 Dec 2026 assumed credits were bought on top; they no longer apply.
try { if (['754.45', '754.5'].includes(String(settingGet('hip_monthly_fee') || ''))) db.prepare("DELETE FROM settings WHERE key='hip_monthly_fee'").run(); db.prepare("DELETE FROM settings WHERE key='hip_credit_rate'").run(); } catch (e) {}
const feeMonthly = () => num('hip_monthly_fee', 749);               // $823.90 inc GST = $749.00 ex GST
const included = () => Math.max(1, num('hip_credits_included', 980));
const rate = () => feeMonthly() / included();                       // dollars per credit, ex GST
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
  const fee = feePerDay() * active, used = r.c * rate();
  // Calendar months in the period that used more credits than the membership includes.
  const over = db.prepare(`SELECT substr(day,1,7) m, SUM(credits) c FROM hip_costs WHERE substr(day,1,7) >= substr(?,1,7) ${to ? 'AND day < ?' : ''} GROUP BY 1 HAVING SUM(credits) > ? ORDER BY 1`)
    .all(...(to ? [from, to, included()] : [from, included()])).map(x => ({ month: x.m, credits: Math.round(x.c), over: Math.round(x.c - included()) }));
  return { credits: Math.round(r.c), creditSpend: used, used, unused: Math.max(0, fee - used), fee, total: fee, accepted: r.n, estimated: r.e,
    rate: rate(), feeMonthly: feeMonthly(), included: included(), creditsInPeriod: Math.round(included() * 12 / 365 * active), over };
}
const lastUpdate = () => settingGet('hip_cost_last') || null;
const rows = (from) => db.prepare('SELECT * FROM hip_costs WHERE day>=? ORDER BY day DESC, job_id DESC').all(from);
module.exports = { ingest, spend, rate, feeMonthly, included, lastUpdate, rows };
