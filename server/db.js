// Database layer — node:sqlite (Node 22.5+, zero native deps).
// SQLite file lives on a persistent volume in production (see SETUP-GUIDE.md).
// Swap this single file for Postgres if the business outgrows one server.
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(process.env.DB_PATH || path.join(DATA_DIR, 'estate.db'));
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA journal_mode = WAL;');
// Multi-user safety. WAL lets many people read while one writes; busy_timeout makes a
// blocked write wait up to 5 seconds instead of failing instantly, which is what
// causes "database is locked" errors when two people save at the same moment.
db.exec('PRAGMA busy_timeout = 5000;');
db.exec('PRAGMA synchronous = NORMAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS price_items (
  id TEXT PRIMARY KEY, code TEXT, name TEXT NOT NULL, unit TEXT,
  behaviour TEXT DEFAULT 'none', -- none|remeasurable|rate_only|optional|allowance
  basic_spec TEXT, basic_sell REAL DEFAULT 0, basic_cost REAL DEFAULT 0,
  standard_spec TEXT, standard_sell REAL DEFAULT 0, standard_cost REAL DEFAULT 0,
  premium_spec TEXT, premium_sell REAL DEFAULT 0, premium_cost REAL DEFAULT 0,
  notes TEXT, sort_order INTEGER DEFAULT 0,
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS surcharges (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, trigger_note TEXT,
  kind TEXT DEFAULT 'percent', -- percent|fixed
  rate REAL DEFAULT 0, sort_order INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS quotes (
  id TEXT PRIMARY KEY, token TEXT UNIQUE NOT NULL,
  parent_number TEXT, quote_number TEXT,
  project_title TEXT, client_name TEXT, client_email TEXT, address TEXT,
  quote_date TEXT, validity_days INTEGER DEFAULT 14,
  default_package TEXT DEFAULT 'Standard',
  payment_schedule TEXT DEFAULT 'standard', -- standard|small
  site_notes TEXT DEFAULT '',
  special_clauses TEXT DEFAULT '',
  siteplan_data TEXT, siteplan_mime TEXT,
  applied_surcharges TEXT DEFAULT '[]', -- JSON [{id,name,kind,rate}]
  status TEXT DEFAULT 'draft', -- draft|viewed|accepted|superseded
  accepted_package TEXT, accepted_at TEXT,
  signed_name TEXT, signed_sig TEXT, signed_ip TEXT,
  created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS quote_items (
  id TEXT PRIMARY KEY,
  quote_id TEXT NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  scope INTEGER DEFAULT 1,
  price_item_id TEXT REFERENCES price_items(id) ON DELETE SET NULL,
  custom_code TEXT, custom_name TEXT, custom_unit TEXT, custom_rate REAL,
  qty REAL DEFAULT 1,
  tier_override TEXT,
  behaviour_override TEXT,
  shared_enabled INTEGER DEFAULT 0, shared_pct REAL DEFAULT 50,
  sort_order INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS quote_events (
  id TEXT PRIMARY KEY, quote_id TEXT NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL, payload TEXT, created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS checklist_template (
  id TEXT PRIMARY KEY, sort_order INTEGER DEFAULT 0, category TEXT, label TEXT, critical INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS quote_checklist (
  id TEXT PRIMARY KEY, quote_id TEXT NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  template_item_id TEXT, sort_order INTEGER DEFAULT 0, category TEXT, label TEXT,
  critical INTEGER DEFAULT 0, checked INTEGER DEFAULT 0, checked_by TEXT, checked_at TEXT, notes TEXT
);
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY, entity_type TEXT, entity_id TEXT, actor TEXT, action TEXT, detail TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
`);

// ---------------- NON-DESTRUCTIVE MIGRATION ----------------
// Adds new columns/tables to an EXISTING database without deleting data.
// Safe to run on every boot: duplicate-column errors are ignored.
function addColumn(table, col, def) {
  try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); } catch (e) { /* already exists */ }
}
// Rate-lock: each quote item snapshots the tier specs+rates at add-time so
// later pricing-sheet edits never change a quote that's already been built.
addColumn('quote_items', 'locked_basic_spec', 'TEXT');
addColumn('quote_items', 'locked_basic_sell', 'REAL');
addColumn('quote_items', 'locked_standard_spec', 'TEXT');
addColumn('quote_items', 'locked_standard_sell', 'REAL');
addColumn('quote_items', 'locked_premium_spec', 'TEXT');
addColumn('quote_items', 'locked_premium_sell', 'REAL');
addColumn('quote_items', 'locked_behaviour', 'TEXT');
// Quote-level: N/A choices (compulsory surcharge & siteplan), completeness
addColumn('quotes', 'siteplan_na', 'INTEGER DEFAULT 0');
addColumn('quotes', 'surcharges_na', 'INTEGER DEFAULT 0');
addColumn('quotes', 'is_complete', 'INTEGER DEFAULT 0');

// Purchase Orders
db.exec(`
CREATE TABLE IF NOT EXISTS purchase_orders (
  id TEXT PRIMARY KEY, quote_id TEXT REFERENCES quotes(id) ON DELETE CASCADE,
  po_number TEXT, client_name TEXT, address TEXT,
  siteplan_data TEXT, siteplan_mime TEXT, site_challenges TEXT DEFAULT '[]',
  status TEXT DEFAULT 'open', created_at TEXT DEFAULT (datetime('now')), closed_at TEXT
);
CREATE TABLE IF NOT EXISTS po_items (
  id TEXT PRIMARY KEY, po_id TEXT REFERENCES purchase_orders(id) ON DELETE CASCADE,
  code TEXT, name TEXT, spec TEXT, qty REAL, unit TEXT, removed INTEGER DEFAULT 0, sort_order INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS po_prints (
  id TEXT PRIMARY KEY, po_id TEXT REFERENCES purchase_orders(id) ON DELETE CASCADE,
  printed_by TEXT, printed_at TEXT DEFAULT (datetime('now'))
);
`);

const uid2=()=>crypto.randomUUID();
function settingGet2(key){const r=db.prepare("SELECT value FROM settings WHERE key=?").get(key);return r?r.value:null;}
function settingSet2(key,value){db.prepare("INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key,value);}
// ---------------- v7-v10 MIGRATIONS (non-destructive) ----------------
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, name TEXT, username TEXT UNIQUE, pass_hash TEXT,
  role TEXT DEFAULT 'estimator', created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  remember INTEGER DEFAULT 0, created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS vendors (
  id TEXT PRIMARY KEY, name TEXT, is_supplier INTEGER DEFAULT 1, is_subcontractor INTEGER DEFAULT 0,
  contact TEXT, phone TEXT, email TEXT, area TEXT, address TEXT, abn TEXT, terms TEXT,
  licence TEXT, insurance_expiry TEXT, swms INTEGER DEFAULT 0, notes TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS vendor_materials (
  id TEXT PRIMARY KEY, vendor_id TEXT REFERENCES vendors(id) ON DELETE CASCADE,
  name TEXT, unit TEXT, cost REAL DEFAULT 0, delivery_rule TEXT, review_by TEXT
);
CREATE TABLE IF NOT EXISTS recipes (
  id TEXT PRIMARY KEY, price_item_id TEXT UNIQUE REFERENCES price_items(id) ON DELETE CASCADE,
  method_default TEXT DEFAULT 'in',
  hrs_basic REAL DEFAULT 0, hrs_standard REAL DEFAULT 0, hrs_premium REAL DEFAULT 0,
  delivery_cost REAL DEFAULT 0, plant_cost REAL DEFAULT 0, plant_note TEXT,
  sub_basic REAL DEFAULT 0, sub_standard REAL DEFAULT 0, sub_premium REAL DEFAULT 0, sub_vendor TEXT
);
CREATE TABLE IF NOT EXISTS recipe_materials (
  id TEXT PRIMARY KEY, recipe_id TEXT REFERENCES recipes(id) ON DELETE CASCADE,
  name TEXT, unit TEXT, ratio REAL DEFAULT 0, wastage_pct REAL DEFAULT 5,
  kind TEXT DEFAULT 'common',
  vendor_name TEXT,
  cost_basic REAL DEFAULT 0, cost_standard REAL DEFAULT 0, cost_premium REAL DEFAULT 0,
  spec_basic TEXT, spec_standard TEXT, spec_premium TEXT, sort_order INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS po_vendors (
  id TEXT PRIMARY KEY, po_id TEXT REFERENCES purchase_orders(id) ON DELETE CASCADE,
  vendor_name TEXT, suffix TEXT, status TEXT DEFAULT 'ordered'
);
CREATE TABLE IF NOT EXISTS fy_close (
  id TEXT PRIMARY KEY, fy TEXT UNIQUE, overheads TEXT DEFAULT '{}',
  closed INTEGER DEFAULT 0, closed_at TEXT
);
`);
addColumn('quotes','customer_tier',"TEXT DEFAULT 'Silver'");
addColumn('quotes','crew_size','INTEGER DEFAULT 3');
// Upgraded databases can carry rows created before the column existed.
try { db.exec("UPDATE quotes SET crew_size=3 WHERE crew_size IS NULL"); } catch (e) {}
try { db.exec("UPDATE quotes SET customer_tier='Silver' WHERE customer_tier IS NULL"); } catch (e) {}
addColumn('quotes','quoted_cost','REAL');
addColumn('quotes','quoted_sell','REAL');
addColumn('quotes','accepted_mixed','TEXT');
addColumn('quote_items','method','TEXT');
addColumn('quote_items','wastage_override','REAL');
addColumn('po_items','vendor_name','TEXT');
addColumn('po_items','kind',"TEXT DEFAULT 'site'");
addColumn('po_items','unit_cost','REAL DEFAULT 0');
addColumn('purchase_orders','site_hours','REAL DEFAULT 0');
addColumn('purchase_orders','crew_size','INTEGER DEFAULT 2');
addColumn('purchase_orders','revision','INTEGER DEFAULT 1');
addColumn('purchase_orders','superseded','INTEGER DEFAULT 0');
addColumn('purchase_orders','supersedes_id','TEXT');
addColumn('purchase_orders','sub_days','REAL DEFAULT 0');
addColumn('po_items','po_status',"TEXT DEFAULT 'pending'");
addColumn('quote_items','sub_days','REAL');
addColumn('quotes','lead_id','TEXT');
addColumn('quotes','email_status','TEXT');
addColumn('quotes','email_detail','TEXT');
addColumn('quotes','selections_locked','INTEGER DEFAULT 0');
addColumn('price_items','description','TEXT');
addColumn('quote_items','desc_override','TEXT');
addColumn('vendors','code_no','INTEGER');
addColumn('quote_items','sel_method','TEXT');
addColumn('quote_items','sel_vendor_id','TEXT');
addColumn('quote_items','sel_sub_days','REAL');
// Q1: site-specific sell value AND matching cost, per tier
addColumn('quote_items','val_basic','REAL');
addColumn('quote_items','val_standard','REAL');
addColumn('quote_items','val_premium','REAL');
addColumn('quote_items','cost_basic','REAL');
addColumn('quote_items','cost_standard','REAL');
addColumn('quote_items','cost_premium','REAL');
addColumn('quote_items','value_override','INTEGER DEFAULT 0');
// Q2: custom lines carry full spec so they can be promoted to a real price item
addColumn('quote_items','custom_desc','TEXT');
addColumn('quote_items','custom_behaviour',"TEXT DEFAULT 'none'");
addColumn('quote_items','custom_tiered','INTEGER DEFAULT 0');
addColumn('quote_items','custom_spec_basic','TEXT');
addColumn('quote_items','custom_spec_standard','TEXT');
addColumn('quote_items','custom_spec_premium','TEXT');
addColumn('quote_items','promoted_price_item_id','TEXT');
// A site-specific value is a UNIT rate by default so qty x rate works; tick lump to hold
// the figure regardless of quantity.
addColumn('quote_items','value_lump','INTEGER DEFAULT 0');
// Same deliverable more than once — RW-1, RW-2 — each with its own location note.
addColumn('quote_items','instance_no','INTEGER DEFAULT 1');
addColumn('quote_items','location_note','TEXT');
addColumn('quote_items','promo_status',"TEXT DEFAULT 'none'");
// View attribution: internal (us) vs client, plus a visitor key for de-duping
addColumn('quote_events','viewer',"TEXT DEFAULT 'client'");
addColumn('quote_events','visitor_key','TEXT');
addColumn('quotes','sent_at','TEXT');
addColumn('quotes','sent_to','TEXT');
addColumn('quotes','sent_subject','TEXT');
addColumn('quotes','sent_message','TEXT');
addColumn('quotes','send_count','INTEGER DEFAULT 0');
// Lost quotes: kept for the record, hidden from the working list like superseded ones
addColumn('quotes','lost_at','TEXT');
addColumn('quotes','lost_reason','TEXT');
// A counter, not a timestamp. Two saves in the same second produce identical
// timestamps (SQLite has one-second resolution), so a timestamp cannot detect a
// concurrent edit. This increments on every change and never collides.
addColumn('quotes','rev_no','INTEGER DEFAULT 0');
addColumn('quotes','sent_by','TEXT');
// Cached quote total. Listing 40 quotes was re-running the full costing engine for
// every one — thousands of queries per page load. rev_no already bumps on every
// change, so caching against it is self-invalidating.
addColumn('quotes','cached_value','REAL');
addColumn('quotes','cached_rev','INTEGER');
addColumn('quotes','cached_value_ex','REAL');   // ex-GST, kept alongside — dividing by 1.1 is not safe once surcharges are involved
   // who emailed it — matters once more than one person can
// Extra-wastage price uplift, held per tier so the client link, contract and totals agree
addColumn('quote_items','waste_uplift_basic','REAL DEFAULT 0');
addColumn('quote_items','waste_uplift_standard','REAL DEFAULT 0');
addColumn('quote_items','waste_uplift_premium','REAL DEFAULT 0');
// Q2: price items know they came from a custom line and whether a recipe is still needed
addColumn('price_items','status',"TEXT DEFAULT 'live'");
addColumn('price_items','from_custom','INTEGER DEFAULT 0');
addColumn('price_items','origin_quote','TEXT');
addColumn('price_items','recipe_status',"TEXT DEFAULT 'none'");
addColumn('price_items','entered_cost_basic','REAL');
addColumn('price_items','entered_cost_standard','REAL');
addColumn('price_items','entered_cost_premium','REAL');

// ---- Deliverable sections (admin organisation only — NOT shown on the client link) ----
// A flat list of 20+ deliverables was unworkable to reorder. Sections group them in the
// Pricing tab; the client quote and contract are unchanged and still read straight from
// sort_order, which is recomputed as section order then position within the section.
db.exec(`CREATE TABLE IF NOT EXISTS price_sections (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, sort_order INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')))`);
addColumn('price_items','section_id','TEXT');

// Seed the starting sections once, and file the existing deliverables into them by code.
// Guarded so it never runs again — the owner can rename, add and delete sections freely.
if (db.prepare('SELECT COUNT(*) c FROM price_sections').get().c === 0) {
  const SECTIONS = [
    ['Preliminaries',        ['PL','EW']],
    ['Soft landscaping',     ['GT','GA','GM','TR','PW','ST']],
    ['Hard landscaping',     ['RW','CP','PC']],
    ['Fencing & gates',      ['FC','FA','FG','FT']],
    ['Demolition & disposal',['RM','RD','SC2']],
    ['Accessories',          ['AL','AC']],
  ];
  const insS = db.prepare('INSERT INTO price_sections (id,name,sort_order) VALUES (?,?,?)');
  const setI = db.prepare('UPDATE price_items SET section_id=? WHERE code=?');
  SECTIONS.forEach(([name, codes], i) => {
    const sid = 'sec_' + name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    insS.run(sid, name, i + 1);
    codes.forEach(c => setI.run(sid, c));
  });
  console.log('[db] seeded ' + SECTIONS.length + ' deliverable sections');
}
db.exec(`
CREATE TABLE IF NOT EXISTS leads (
  id TEXT PRIMARY KEY, name TEXT, phone TEXT, email TEXT, address TEXT,
  source TEXT DEFAULT 'Phone', notes TEXT, status TEXT DEFAULT 'New',
  quote_id TEXT, stage TEXT DEFAULT 'noanswer', next_followup TEXT,
  job_type TEXT, suburb TEXT,
  created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS site_visits (
  id TEXT PRIMARY KEY, lead_id TEXT, quote_id TEXT,
  visit_date TEXT, visit_time TEXT, duration_min INTEGER DEFAULT 30,
  status TEXT DEFAULT 'booked',        -- booked | done | cancelled
  note TEXT, booked_by TEXT,
  created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS mail_ingest (
  id TEXT PRIMARY KEY, message_id TEXT UNIQUE, lead_id TEXT, platform TEXT,
  subject TEXT, sender TEXT, raw TEXT, parsed TEXT,
  needs_review INTEGER DEFAULT 0, reviewed INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS quote_sessions (
  id TEXT PRIMARY KEY, quote_id TEXT, visitor_key TEXT, started_at TEXT, ended_at TEXT,
  active_seconds INTEGER DEFAULT 0, device TEXT, city TEXT, sections TEXT, lines TEXT,
  package_clicks TEXT, max_scroll INTEGER DEFAULT 0, reached_accept INTEGER DEFAULT 0,
  sign_step INTEGER DEFAULT 0, copy_attempts INTEGER DEFAULT 0, print_attempts INTEGER DEFAULT 0,
  events INTEGER DEFAULT 0, rolled_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS visitor_geo (
  visitor_key TEXT PRIMARY KEY, city TEXT, region TEXT, country TEXT, device TEXT, looked_up_at TEXT
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY, user TEXT, endpoint TEXT UNIQUE, keys_json TEXT, ua TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS lead_messages (
  id TEXT PRIMARY KEY, lead_id TEXT REFERENCES leads(id) ON DELETE CASCADE,
  channel TEXT, stage TEXT, subject TEXT, body TEXT,
  sent_by TEXT, outcome TEXT, note TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS materials (
  id TEXT PRIMARY KEY, name TEXT, unit TEXT, category TEXT DEFAULT 'material',
  notes TEXT, default_vendor_id TEXT, monthly_cost REAL DEFAULT 0, code_no INTEGER,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS recipe_v2 (
  id TEXT PRIMARY KEY, price_item_id TEXT REFERENCES price_items(id) ON DELETE CASCADE,
  variant TEXT, is_default INTEGER DEFAULT 0, delivery_cost REAL DEFAULT 0, notes TEXT,
  UNIQUE(price_item_id, variant)
);
CREATE TABLE IF NOT EXISTS recipe_component (
  id TEXT PRIMARY KEY, recipe_id TEXT REFERENCES recipe_v2(id) ON DELETE CASCADE,
  kind TEXT DEFAULT 'material',
  material_id TEXT, vendor_id TEXT, tiered INTEGER DEFAULT 0,
  mat_basic TEXT, mat_standard TEXT, mat_premium TEXT,
  ratio REAL DEFAULT 0, wastage_pct REAL DEFAULT 5,
  hrs_basic REAL DEFAULT 0, hrs_standard REAL DEFAULT 0, hrs_premium REAL DEFAULT 0,
  sub_basis TEXT DEFAULT 'unit', sub_basic REAL DEFAULT 0, sub_standard REAL DEFAULT 0, sub_premium REAL DEFAULT 0,
  sub_days REAL DEFAULT 0, amount REAL DEFAULT 0, label TEXT, sort_order INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS material_vendors (
  id TEXT PRIMARY KEY, material_id TEXT REFERENCES materials(id) ON DELETE CASCADE,
  vendor_id TEXT REFERENCES vendors(id) ON DELETE CASCADE,
  cost REAL DEFAULT 0, delivery_rule TEXT, review_by TEXT, preferred INTEGER DEFAULT 0
);
`);
// Lead follow-up console — added after the tables exist, or the ALTER runs first and fails
addColumn('leads','stage',"TEXT DEFAULT 'noanswer'");
addColumn('leads','next_followup','TEXT');
addColumn('leads','job_type','TEXT');
addColumn('leads','suburb','TEXT');
addColumn('leads','call_answers','TEXT');      // JSON — everything captured on the call
addColumn('leads','referred_by','TEXT');
addColumn('leads','declined_reason','TEXT');
addColumn('materials','retired','INTEGER DEFAULT 0');
// Client link on/off — the quote is never deleted, just hidden behind a "call us" page
addColumn('quotes','link_off','INTEGER DEFAULT 0');
// Documents (drawings) received, and where they live in OneDrive
addColumn('leads','docs_received','TEXT');
addColumn('leads','docs_note','TEXT');
addColumn('leads','docs_channel','TEXT');
// Website enquiry identity. `enquiry_ref` replaces a `notes LIKE ref||'%'` lookup that let
// an unauthenticated caller pass '%' and match somebody else's lead. `enquiry_token` is the
// unguessable half — references are sequential, so format validation alone still lets an
// attacker walk ENQ-2026-0001, 0002, ... and write into each. `enquiry_completed` makes the
// completion callback single-use so even the real client can't append repeatedly.
addColumn('leads','enquiry_ref','TEXT');
addColumn('leads','enquiry_token','TEXT');
addColumn('leads','enquiry_completed','INTEGER DEFAULT 0');
// What the browser SAID it was going to upload, as JSON. Kept so the server can later ask
// OneDrive what actually landed and compare. Without this there is nothing to reconcile
// against — the server would only ever know what the browser chose to report.
addColumn('leads','enquiry_files','TEXT');
// A sample quote: a real quote the client can play with on their phone during the site
// visit, flagged so it never expires, cannot be accepted, and is kept out of every total.
addColumn('quotes','is_sample','INTEGER DEFAULT 0');
// Website enquiries with a budget under $25k. Still accepted, flagged for triage.
addColumn('leads','small_project','INTEGER DEFAULT 0');
// Signature evidence. The signed PDF is STORED at signing, with its SHA-256, so the record
// of what was agreed can never drift when the terms in Settings or the quote are edited
// later. The consent wording, signing method, email, IP and browser go with it.
addColumn('quotes','signed_pdf','BLOB');
addColumn('quotes','signed_pdf_sha256','TEXT');
addColumn('quotes','signed_method','TEXT');
addColumn('quotes','signed_email','TEXT');
addColumn('quotes','signed_ua','TEXT');
addColumn('quotes','signed_consent','TEXT');
addColumn('quotes','signed_terms','TEXT');
// An accepted quote replaced by a later accepted revision. Its signed record stays intact;
// it simply stops counting as a live job (Projects, Selections, revenue).
addColumn('quotes','superseded_at','TEXT');
addColumn('quotes','superseded_by','TEXT');
// v57: a replaced revision stops counting at once, but is held "to close" until the office
// confirms it. Closing files it as the predecessor and records who closed it, when, and
// what moved across to the revision that replaced it.
addColumn('quotes','supersede_pending','INTEGER DEFAULT 0');
addColumn('quotes','superseded_closed_at','TEXT');
addColumn('quotes','superseded_closed_by','TEXT');
addColumn('quotes','superseded_carried','TEXT');
// ---- v21: pipeline board, manual won, client-link behaviour ----
// A lead dragged to a step by hand. Holds until NEW evidence arrives (a quote built, drawings
// in, a discovery call recorded) — the snapshot taken at drag time is what "new" is measured
// against. Parked leads leave the board and the follow-up list until unparked.
addColumn('leads','stage_override','INTEGER');
addColumn('leads','override_snapshot','TEXT');
addColumn('leads','parked','INTEGER DEFAULT 0');
addColumn('leads','parked_at','TEXT');
// ---- v22: online estimator (website) ----
// A 4-digit code (with the email it went to) opens the estimator for this lead; the token
// secures the session after the code exchange. Answers are versioned in est_answers and
// mirrored into call_answers when a run reaches the ballpark. est_status: invited | started |
// completed | booked | noemail.
addColumn('leads','est_code','TEXT');
addColumn('leads','est_code_expires','TEXT');
addColumn('leads','est_token','TEXT');
addColumn('leads','est_answers','TEXT');
addColumn('leads','est_status','TEXT');
// ---- Marketing (v34 scaffold): ad platform connections and daily campaign stats ----------
db.exec(`
CREATE TABLE IF NOT EXISTS ad_connections (
  platform TEXT PRIMARY KEY,                 -- 'meta' | 'google'
  status TEXT DEFAULT 'disconnected',        -- disconnected | connected | error
  account_id TEXT, account_name TEXT, currency TEXT,
  secret TEXT,                               -- meta: system-user token; google: the key the Ads script presents
  config TEXT,                               -- JSON: extra settings (lead form ids, time zone, etc.)
  last_pull_at TEXT, last_error TEXT,
  created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS ad_campaigns (
  id TEXT PRIMARY KEY,                       -- platform:campaign_id
  platform TEXT, campaign_id TEXT, name TEXT, status TEXT,   -- ACTIVE | PAUSED | ENDED | REMOVED
  daily_budget REAL, objective TEXT, ads_live INTEGER, ads_paused INTEGER, ads_in_review INTEGER,
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS ad_daily (
  platform TEXT, day TEXT, campaign_id TEXT,
  spend REAL DEFAULT 0, impressions INTEGER DEFAULT 0, clicks INTEGER DEFAULT 0,
  leads INTEGER DEFAULT 0,                   -- the platform's own lead/conversion count
  reach INTEGER, frequency REAL, impression_share REAL,
  updated_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (platform, day, campaign_id)
);
CREATE INDEX IF NOT EXISTS idx_ad_daily_day ON ad_daily(day);
`);
// ---- Works timeline (v36): contracted jobs, their variations, and works % by month -----
db.exec(`
CREATE TABLE IF NOT EXISTS timeline_items (
  id TEXT PRIMARY KEY,
  parent_id TEXT,                            -- NULL = a job; set = a separate item under that job (variation)
  quote_id TEXT,                             -- signed quote in this tool (jobs only); NULL for jobs added by hand
  source TEXT DEFAULT 'manual',              -- tool | manual
  quote_number TEXT, client TEXT, address TEXT, label TEXT,
  value REAL,                                -- hand-entered value (manual jobs, variations) or an override of the quote's
  margin_pct REAL,                           -- hand-entered margin or an override; NULL on a tool job = use its costing
  notes TEXT, sort_order INTEGER DEFAULT 0, archived INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS timeline_blocks (
  item_id TEXT, month TEXT,                  -- 'YYYY-MM'
  planned_pct REAL DEFAULT 0, planned_lock INTEGER DEFAULT 0,
  actual_pct REAL, actual_lock INTEGER DEFAULT 0,
  updated_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (item_id, month)
);
CREATE INDEX IF NOT EXISTS idx_tl_items_quote ON timeline_items(quote_id);
`);
addColumn('leads','channel','TEXT');          // meta | google | hipages | direct | referral | other — set by marketing.attribution
addColumn('leads','campaign_ref','TEXT');     // platform campaign id or UTM campaign the enquiry arrived with
addColumn('leads','ad_ref','TEXT');           // which ad: utm_content the enquiry arrived with (e.g. ad-c)
addColumn('leads','click_id','TEXT');         // gclid / fbclid when the website form passed one
addColumn('leads','est_invited_at','TEXT');
db.exec(`CREATE TABLE IF NOT EXISTS estimate_events (
  id TEXT PRIMARY KEY, lead_id TEXT, visitor_key TEXT, event_type TEXT, payload TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_est_events_lead ON estimate_events(lead_id, created_at);
CREATE INDEX IF NOT EXISTS idx_leads_est_code ON leads(est_code);`);
// ---- v25: email open tracking + delayed intro email ----
// Every email the tool sends carries a pixel whose id is the lead_messages row id (em_<id>).
// The pixel Worker forwards each open here; one row per open. scheduled_emails holds the
// delayed estimator invitation (est_invite_delay_min) until it is sent or cancelled.
db.exec(`CREATE TABLE IF NOT EXISTS email_opens (
  id TEXT PRIMARY KEY, message_id TEXT, lead_id TEXT, opened_at TEXT, country TEXT, ua TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_email_opens_msg ON email_opens(message_id);
CREATE INDEX IF NOT EXISTS idx_email_opens_lead ON email_opens(lead_id);
CREATE TABLE IF NOT EXISTS scheduled_emails (
  id TEXT PRIMARY KEY, lead_id TEXT, kind TEXT, due_at TEXT, sent_at TEXT, cancelled_at TEXT, reason TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sched_due ON scheduled_emails(due_at, sent_at, cancelled_at);`);
// A job won outside the client link (client PO, returned contract, email approval). The
// evidence file is stored and fingerprinted exactly like an e-signed contract.
addColumn('quotes','won_method','TEXT');           // 'esign' | 'manual'
addColumn('quotes','won_how','TEXT');              // po | contract | email
addColumn('quotes','copied_from','TEXT');          // quote id this one was duplicated from
addColumn('quotes','copy_review','TEXT');          // JSON {key:{by,at}} — pre-send confirmations on a copied quote
addColumn('quotes','won_ref','TEXT');
addColumn('quotes','won_approved_by','TEXT');
addColumn('quotes','won_note','TEXT');
addColumn('quotes','won_value','REAL');            // contract value ex GST as approved
addColumn('quotes','won_file','BLOB');
addColumn('quotes','won_file_name','TEXT');
addColumn('quotes','won_file_mime','TEXT');
addColumn('quotes','won_file_sha256','TEXT');
addColumn('quotes','won_marked_by','TEXT');
addColumn('quotes','won_prev_status','TEXT');
addColumn('quotes','won_reverted_at','TEXT');
// One-time: list totals are cached per quote and only recomputed when the quote changes.
// The total formula changed (it now follows the client's package changes), so every cached
// value is cleared once and recomputed lazily on the next list. Keyed so it runs once.
try {
  if (settingGet2('totals_formula') !== '2') {
    db.exec('UPDATE quotes SET cached_rev=NULL');
    settingSet2('totals_formula', '2');
    console.log('[db] list totals cache cleared (formula v2)');
  }
} catch (e) { console.error('[db] totals cache reset failed:', e.message); }
// One-time: special clauses used to be frozen into each quote at creation, so edits to the
// Editor default never reached existing quotes — and there is no per-quote clauses UI, so
// that frozen copy could never be seen or changed. Unsigned quotes now inherit the live
// default (blank = inherit); signed quotes keep their text as part of the signed record.
try {
  if (settingGet2('clauses_inherit') !== '1') {
    const n = db.prepare("UPDATE quotes SET special_clauses='' WHERE status NOT IN ('accepted','superseded') AND (signed_name IS NULL OR signed_name='')").run().changes;
    settingSet2('clauses_inherit', '1');
    console.log(`[db] ${n} unsigned quote(s) now inherit the default special clauses`);
  }
} catch (e) { console.error('[db] clauses migration failed:', e.message); }
// Site-specific sell/cost: one figure covers all three packages unless the line is marked
// "different per package". The builder used to save only the quote's default package, so
// a client upgrade silently fell back to the rate card (and to zero cost). Fill the gaps
// from the package the figure was entered against. Lines marked per-package are left alone.
try {
  if (settingGet2('vo_all_tiers') !== '1') {
    const rows = db.prepare(`SELECT qi.id, qi.price_item_id, qi.val_basic, qi.val_standard, qi.val_premium, qi.cost_basic, qi.cost_standard, qi.cost_premium,
        COALESCE(q.default_package,'Standard') dp FROM quote_items qi JOIN quotes q ON q.id=qi.quote_id
      WHERE qi.value_override=1 AND COALESCE(qi.custom_tiered,0)=0`).all();
    const up = db.prepare('UPDATE quote_items SET val_basic=?, val_standard=?, val_premium=?, cost_basic=?, cost_standard=?, cost_premium=? WHERE id=?');
    let n = 0;
    rows.forEach(r => {
      const k = String(r.dp).toLowerCase();
      const v = r['val_' + k], c = r['cost_' + k];
      // Custom lines carry one figure by definition; catalogue lines only get their blanks filled.
      const custom = !r.price_item_id;
      const V = {}, C = {};
      ['basic', 'standard', 'premium'].forEach(t => {
        V[t] = custom ? (v != null ? v : r['val_' + t]) : (r['val_' + t] != null ? r['val_' + t] : v);
        C[t] = custom ? (c != null ? c : r['cost_' + t]) : (r['cost_' + t] != null ? r['cost_' + t] : c);
      });
      if (['basic', 'standard', 'premium'].some(t => V[t] !== r['val_' + t] || C[t] !== r['cost_' + t])) {
        up.run(V.basic, V.standard, V.premium, C.basic, C.standard, C.premium, r.id); n++;
      }
    });
    settingSet2('vo_all_tiers', '1');
    console.log(`[db] ${n} site-specific line(s) now carry their figure on every package`);
  }
} catch (e) { console.error('[db] site-specific tiers migration failed:', e.message); }
// Leads typed in before the lead page had an address field often carry the full street
// address in Suburb and just the suburb in Address. Swap those once: suburb holds a street
// number, address holds none.
try {
  if (settingGet2('lead_addr_swap') !== '1') {
    const rows = db.prepare("SELECT id, address, suburb FROM leads WHERE suburb GLOB '*[0-9]*' AND COALESCE(address,'') NOT GLOB '*[0-9]*'").all()
      .filter(r => /^\s*\d+[a-z]?[\s/-]/i.test(r.suburb || '') && String(r.suburb).length > 10);
    const up = db.prepare('UPDATE leads SET address=?, suburb=? WHERE id=?');
    rows.forEach(r => up.run(r.suburb, r.address || '', r.id));
    settingSet2('lead_addr_swap', '1');
    if (rows.length) console.log(`[db] ${rows.length} lead(s): street address moved from Suburb to Address`);
  }
} catch (e) { console.error('[db] address swap migration failed:', e.message); }
// for databases created before these columns existed
addColumn('materials','default_vendor_id','TEXT');
addColumn('materials','monthly_cost','REAL DEFAULT 0');
addColumn('materials','code_no','INTEGER');



function settingGet(key, fb = null) {
  const r = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
  return r ? r.value : fb;
}
function settingSet(key, value) {
  db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
}
const uid = () => crypto.randomUUID();

// ---------------- SEED (first run only) ----------------
if (!settingGet('seeded_v2')) {
  settingSet('management_pin_hash', crypto.createHash('sha256').update('1234').digest('hex'));
  settingSet('company_name', 'Estate Landscapers');
  settingSet('company_abn', 'ABN 94 636 443 108');
  settingSet('company_lic', 'LIC 487076C');
  settingSet('company_address', '33/275 Annangrove Road, Rouse Hill NSW 2155');
  settingSet('company_location', '33/275 Annangrove Road, Rouse Hill NSW 2155');
  settingSet('company_email', 'info@estatelandscapers.com.au');
  settingSet('company_phone', '+61 414 147 008');
  settingSet('association_line', 'Member — Landscape Association NSW & ACT');
  settingSet('tagline', 'Integrity. Precision. Value.');
  settingSet('pkg_desc_basic', 'Practical, budget-conscious materials that meet council and DA requirements.');
  settingSet('pkg_desc_standard', 'Our most popular balance of durability, finish and street appeal.');
  settingSet('pkg_desc_premium', 'Designer materials and finishes for maximum property value.');
  settingSet('pay_sched_standard', "10% on acceptance · 20% on site establishment · 30% at 50% complete · 30% at 80% complete · 10% at practical completion");
  settingSet('pay_sched_small', "50% on acceptance · 40% on day 1 on site (site establishment) · 10% on completion of works");
  settingSet('warranty_text', [
    'All hard works carry a structural warranty in accordance with NSW HIA and Department of Fair Trading requirements.',
    'Statutory warranties under the Home Building Act 1989 (NSW) apply to all works — including due care and skill, compliance with plans and law, suitable materials, and fitness for purpose.',
    "Turf supplied with grower's Warranty Certificate and maintenance guide including weed management.",
    'Defects liability: notify us of any defect within 7 days of Practical Completion — confirmed defects are jointly inspected and rectified within an agreed timeframe at no cost to you.',
    'Warranty exclusions: client-supplied materials; plant failure from weather, maintenance, pests or external factors; works carried out at the Client\u2019s request in good faith and at no cost.',
  ].join('\n'));
  settingSet('protections_text', [
    'Licensed contractor — LIC 487076C|Licensed for structural landscaping under NSW Fair Trading.',
    'Fully insured|Public Liability, Workers Compensation, and Tools & Machinery insurance held and current on every job.',
    'Member — Landscape Association NSW & ACT|Bound by the association\u2019s professional standards.',
    'Transparent variations|No surprise costs — any change is quoted in writing and only proceeds with your approval.',
    'Progress payments tied to milestones|You only ever pay for stages as they are delivered.',
    'Joint defect inspection|Walkthrough together before Practical Completion, rectification dates agreed in writing.',
  ].join('\n'));
  settingSet('default_special_clauses', 'SC-1. Rock excavation, if encountered, charged at $120/hr + GST as a variation.\nSC-2. Exposed aggregate with off-white cement priced separately prior to pour.');
  settingSet('standard_conditions', `1. Definitions\nContract means the quotation, these Terms & Conditions, drawings, specifications, and any approved variations. Contractor means Estate Landscapers. Client means the person, company, or entity accepting the quotation and includes the registered owner of the property; where the Client and property owner differ, both shall be jointly and severally liable. Works means all labour, materials, equipment, and services described in the quotation and any approved variations. Contract Price means the total price stated in the quotation, subject to adjustment in accordance with this Contract. Practical Completion means the stage at which the Works are complete and fit for their intended purpose, with only minor defects that do not prevent use.\n\n2. Formation of Contract\nThis Contract becomes legally binding upon the earliest of: a) written acceptance of the quotation; b) payment of any deposit; or c) the Contractor commencing the Works.\n\n3. Contract Documents\nThe Contract comprises the quotation, these Terms & Conditions, drawings and specifications, and any written variations. In the event of inconsistency, the Contractor shall clarify and determine the applicable interpretation prior to execution of the Works.\n\n4. Contract Price\nThe Contract Price includes GST unless otherwise stated and is subject to adjustment in accordance with this Contract, including variations, latent conditions, and price escalation.\n\n5. Price Escalation and Market Adjustment\nDue to fluctuations in the construction and landscaping industry, the Contract Price is subject to adjustment for increases in material costs, supplier pricing, delivery and freight charges, fuel and logistics, and consumables including concrete, steel, timber, aggregates, and plant stock. Any such increase shall be supported by supplier documentation and shall be payable as a variation including the Contractor's standard margin. Where the duration of the Works exceeds three (3) months from commencement, the Contractor reserves the right to review the remaining scope and adjust pricing to reflect current market rates via a variation submitted for approval.\n\n6. Payment Terms\nAs per the payment schedule stated on the quotation. All payments are due within three (3) calendar days of invoice. Payments are not conditional upon third-party inspections, certifications, approvals, or minor defects. Failure to make payment when due constitutes a substantial breach and entitles the Contractor to suspend the Works.\n\n7. Security of Payment\nThe Contractor reserves all rights under the Building and Construction Industry Security of Payment Act 1999 (NSW).\n\n8. Scope of Works and Exclusions\nOnly works expressly stated in the quotation are included. All other works constitute variations, including rock excavation; relocation or adjustment of utilities; stormwater or hydraulic upgrades; engineering or design services; contaminated material or asbestos; latent site conditions.\n\n9. Variations\nNo variation shall be carried out unless approved in writing by the Client. Variations shall be valued using contract rates or reasonable market rates and shall include a margin of 20% for overhead, supervision, and profit.\n\n10. Latent Conditions\nLatent conditions include physical conditions differing materially from those reasonably anticipated, including rock, buried structures, unknown services, groundwater, or unsuitable soil. The Contractor is entitled to additional costs and an extension of time for latent conditions.\n\n11. Time for Completion\nAny timeframe provided is an estimate only.\n\n12. Extensions of Time\nThe Contractor is entitled to a reasonable extension of time for delays caused by weather or site conditions; Client delays or instructions; authority or approval delays; variations; supply shortages; or any cause beyond the Contractor's control.\n\n13. Delay Costs and Standdown\nWhere the Works are delayed due to the Client or third parties, the Contractor is entitled to an extension of time and recovery of delay costs. A standdown rate of minimum $3,000 per calendar day applies where the Contractor is unable to proceed due to site access restrictions, delays, or Client-related issues.\n\n14. Practical Completion\nPractical Completion is achieved when the Works are capable of being used for their intended purpose. Minor defects do not prevent Practical Completion and do not justify withholding payment.\n\n15. Defects Liability\nThe Client must notify the Contractor of any defects within seven (7) days of Practical Completion. The Contractor shall rectify confirmed defects within a reasonable timeframe. No liability or warranty applies to Client-supplied materials; plant failure due to weather, maintenance, pests, or external factors; or works carried out at the Client's request in good faith and at no cost. Statutory warranties under NSW legislation apply.\n\n16. Site Access\nThe Client must provide full, safe, and uninterrupted access to the site. Any change to access conditions constitutes a variation.\n\n17. Utilities and Services\nThe Client is responsible for identifying all underground and existing services. The Contractor shall not be liable for damage to services that are not accurately identified.\n\n18. Materials, Title and Risk\nRisk in materials passes to the Client upon delivery to site. Ownership of all materials remains with the Contractor until full payment is received.\n\n19. Insurance\nThe Contractor maintains public liability and workers compensation insurance. Where required under the Home Building Act 1989 (NSW), HBCF insurance shall be provided by the Client at their own cost. The Client is responsible for insuring the property, existing structures, and site conditions.\n\n20. Suspension of Works\nThe Contractor may suspend the Works where payment is overdue; site conditions are unsafe; access is restricted; or approvals or information are delayed. All associated costs, including remobilisation, are payable by the Client.\n\n21. Termination\nThe Contractor may terminate where breach by the Client continues after notice, including non-payment. Upon termination the Contractor is entitled to payment for all Works completed, costs incurred, and loss of profit on remaining Works.\n\n22. No Set-Off\nThe Client shall not withhold, delay, or set off any payment due under this Contract for any reason, including alleged defects.\n\n23. Client Obligations\nThe Client must provide all required approvals and decisions within one (1) calendar day; ensure uninterrupted access; and not interfere with or direct the Contractor's workers.\n\n24. Approvals\nUnless otherwise stated, the Contractor shall obtain required approvals. All authority fees and charges are payable by the Client.\n\n25. Neighbouring Property\nThe Contractor shall not be liable for damage to neighbouring property arising from ground movement, excavation, soil pressure, or pre-existing conditions beyond its control.\n\n26. Limitation of Liability\nTo the maximum extent permitted by law, the Contractor's liability is limited to the Contract Price. The Contractor shall not be liable for indirect or consequential loss.\n\n27. Dispute Resolution\nThe parties shall first attempt to resolve any dispute through good-faith negotiation.\n\n28. Force Majeure\nThe Contractor shall not be liable for delays caused by events beyond its control.\n\n29. Entire Agreement\nThis Contract constitutes the entire agreement between the parties.\n\n30. Acceptance\nPayment of the deposit constitutes full acceptance of this Contract and all Terms & Conditions.\n\n31. Governing Law\nThis Contract is governed by the laws of New South Wales, Australia.`);

  const P = db.prepare(`INSERT INTO price_items (id,code,name,unit,behaviour,basic_spec,basic_sell,standard_spec,standard_sell,premium_spec,premium_sell,notes,sort_order) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const items = [
    ['PL','Establishment, supervision & insurances','sum','none','Included',1250,'Included',1250,'Included',1250,'Fixed line on every quote'],
    ['EW','General trim, earthworks & cleanup','shift','none','Excavator + operator',1500,'Excavator + operator',1500,'Excavator + operator',1500,''],
    ['GT','Turf supply & install','m2','none','Kikuyu',40,'Sir Walter / Buffalo',45,'Sir Grange',65,''],
    ['GM','Gardenmix & mulch','m2','none','GardenMix + Natural Mulch',75,'Organic Garden Mix + Decorative Mulch',85,'Premium Soil Mixes + Decorative Hardwood Mulch',100,''],
    ['ST','Edging at change of material','m','none','Timber H4',35,'Charcoal brick',45,'Corten steel',55,''],
    ['RW','Retaining wall — up to 1.2m high','m','none','Timber sleeper',475,'Concrete sleeper',600,'Rendered block',910,''],
    ['CP','Concrete driveway','m2','none','Plain concrete',180,'Colour concrete',225,'Exposed aggregate (starting rate)',400,'Off-white cement priced higher per job'],
    ['PW','Weedmat & decorative rock','m2','none','20mm minus rock',60,'River pebbles',80,'White marble',120,''],
    ['FC','Colorbond fence 1.8m','m','remeasurable','Colorbond 1.8m',125,'Colorbond 1.8m',125,'Colorbond 1.8m',125,'Base + priced add-ons (corner posts, lap & cap)'],
    ['FA','Aluminium fence ≤1.2m','m','none','Aluminium tubular',349,'Aluminium tubular',349,'Aluminium tubular',349,''],
    ['FG','Gate — width up to 900mm','ea','none','Colorbond',750,'Aluminium',900,'Custom metal (from)',1500,'Closing panels counted under respective fence type & length'],
    ['FT','Timber sleeper under Colorbond fence','ea','remeasurable','CCL treated sleeper',40,'CCL treated sleeper',40,'CCL treated sleeper',40,'Standard rate $40/ea'],
    ['PC','Stepping stones','ea','none','Charcoal 300×600 / 400×400',40,'Porcelain / Bluestone 400×600',50,'Pavers 600×900',95,''],
    ['RM','Removal of soil/concrete (up to 10t)','load','remeasurable','10t truck load',1500,'10t truck load',1500,'10t truck load',1500,''],
    ['RD','Demolition works','day','none','Excavator + cutting tools',1500,'Excavator + cutting tools',1500,'Excavator + cutting tools',1500,'Disposal under Scope 2 · No allowance for ACM (asbestos)'],
    ['TR','Plants / shrubs & trees','lump','none','Site specific',0,'Site specific',0,'Site specific',0,'Priced per quote'],
    ['AL','Letterbox','ea','allowance','Standard (allowance $200)',400,'Mid-range (allowance $300)',500,'Designer (allowance $400)',600,''],
    ['AC','Clothesline','ea','none','Wall mounted',400,'16m post mounted',500,'25m post mounted',600,''],
    ['SC2','Disposal of construction waste','m3','remeasurable','At cost + 15%',350,'At cost + 15%',350,'At cost + 15%',350,'Scope 2 — invoice-substantiated'],
  ];
  items.forEach((r,i)=>P.run(uid(),r[0],r[1],r[2],r[3],r[4],r[5],r[6],r[7],r[8],r[9],r[10],i));

  const S = db.prepare('INSERT INTO surcharges (id,name,trigger_note,kind,rate,sort_order) VALUES (?,?,?,?,?,?)');
  [
    ['Difficult access','No machinery access to work area / hand-carry materials','percent',10],
    ['Steep slope','Site slope over ~15°','percent',15],
    ['Narrow side access','Access under 1200mm clearance','fixed',750],
    ['Rear yard — no vehicle access','All materials through the house / over fence','fixed',1200],
    ['Double storey / scaffold zone','Works under scaffold or restricted drop zones','fixed',500],
  ].forEach((r,i)=>S.run(uid(),r[0],r[1],r[2],r[3],i));

  const C = db.prepare('INSERT INTO checklist_template (id,sort_order,category,label,critical) VALUES (?,?,?,?,?)');
  [
    ['Engineering & Approvals',"Structural engineer's design/detail obtained and on file",1],
    ['Engineering & Approvals',"Wall height/spec confirmed against engineer's certified drawing",1],
    ['Engineering & Approvals','Council/DA approval sighted where required',1],
    ['Site & Services','Dial Before You Dig / underground services locate completed',1],
    ['Site & Services','Stormwater, sewer, power & comms marked on site',1],
    ['Site & Services','Access, surcharges & standdown terms confirmed with client',0],
    ['Excavation & Footings',"Footing depth matches engineer's detail",1],
    ['Excavation & Footings','Rock / tree roots logged for variation quote',0],
    ['Drainage','Ag line (socked) installed to rear of wall',1],
    ['Drainage','Free-draining backfill placed to full wall height',0],
    ['Drainage','Ag line discharge point confirmed',1],
    ['Structural Materials','Concrete strength / mix matches spec',1],
    ['Finish & Handover','Photos taken of footings and drainage before backfill (warranty record)',1],
    ['Finish & Handover','Client walkthrough completed and sign-off obtained',0],
  ].forEach((r,i)=>C.run(uid(),i,r[0],r[1],r[2]));

  settingSet('seeded_v2','1');
}

// seeds for v7-v10 (run once each)
if (!settingGet2('seed_v7')) {
 try {
  // First run only: one admin login with a random password, printed once in the start-up log.
  // No password is ever written in the code. The owner must change it at first sign-in.
  if (!db.prepare('SELECT 1 FROM users LIMIT 1').get()) {
    const first = crypto.randomBytes(12).toString('base64url');
    db.prepare('INSERT OR IGNORE INTO users (id,name,username,pass_hash,role) VALUES (?,?,?,?,?)')
      .run(uid2(), 'Admin', 'admin', crypto.createHash('sha256').update(first).digest('hex'), 'admin');
    settingSet2('first_admin_temp', '1');
    console.log('[setup] First admin login created. Username: admin  Temporary password: ' + first + '  (change it at first sign-in)');
  }
  const iv=db.prepare('INSERT OR IGNORE INTO vendors (id,name,is_supplier,is_subcontractor,contact,phone,area,terms) VALUES (?,?,?,?,?,?,?,?)');
  const vHT=uid2(); iv.run(vHT,'Hunter Turf',1,0,'Dave','0412 000 111','Kellyville - 12 km','30 days');
  const vBS=uid2(); iv.run(vBS,'Benedict Sands',1,0,'Sales','02 9000 0000','Chipping Norton','Account');
  const vFD=uid2(); iv.run(vFD,'Fencing Direct',1,0,'Sam','0414 555 666','Blacktown - 18 km','COD');
  const vAB=uid2(); iv.run(vAB,'ABC Concreting',1,1,'Tony','0413 222 333','Rouse Hill - 4 km','14 days');
  db.prepare('UPDATE vendors SET licence=?, insurance_expiry=? WHERE id=?').run('LIC 123456C','2026-12-31',vAB);
  // placeholder recipes for GT, RW, FC (editable - user replaces with real numbers)
  const gt=db.prepare("SELECT id FROM price_items WHERE code='GT'").get();
  const rw=db.prepare("SELECT id FROM price_items WHERE code='RW'").get();
  const fc=db.prepare("SELECT id FROM price_items WHERE code='FC'").get();
  const cp=db.prepare("SELECT id FROM price_items WHERE code='CP'").get();
  const ir=db.prepare('INSERT OR IGNORE INTO recipes (id,price_item_id,method_default,hrs_basic,hrs_standard,hrs_premium,delivery_cost,plant_cost,plant_note,sub_basic,sub_standard,sub_premium,sub_vendor) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const im=db.prepare('INSERT OR IGNORE INTO recipe_materials (id,recipe_id,name,unit,ratio,wastage_pct,kind,vendor_name,cost_basic,cost_standard,cost_premium,spec_basic,spec_standard,spec_premium,sort_order) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  if (gt){const r=uid2(); ir.run(r,gt.id,'in',0.150,0.150,0.170,180,85,'Turf cutter',28,32,46,null);
    im.run(uid2(),r,'Turf variety','m2',1.00,5,'tiered','Hunter Turf',8.50,13.50,22.00,'Kikuyu','Sir Walter','Sir Grange',0);
    im.run(uid2(),r,'Turf underlay sand','m3',0.030,10,'common','Benedict Sands',68,68,68,null,null,null,1);
    im.run(uid2(),r,'Starter fertiliser','kg',0.020,5,'common','Nuturf',4.20,4.20,4.20,null,null,null,2);}
  if (rw){const r=uid2(); ir.run(r,rw.id,'in',2.50,2.80,5.00,220,180,'Excavator',300,390,600,null);
    im.run(uid2(),r,'Wall units','m',1.00,8,'tiered','Adbri Masonry',114.00,200.50,226.00,'Treated sleepers','Concrete sleepers','Besser block + render',0);
    im.run(uid2(),r,'Drainage + backfill','m',1.00,0,'common','Benedict Sands',26.20,26.20,26.20,null,null,null,1);}
  if (fc){const r=uid2(); ir.run(r,fc.id,'in',0.35,0.35,0.35,140,0,'',88,88,88,null);
    im.run(uid2(),r,'Colorbond kit (sheet, posts, rails, concrete)','m',1.00,7,'common','Fencing Direct',49.90,49.90,49.90,null,null,null,0);}
  if (cp){const r=uid2(); ir.run(r,cp.id,'sub',0,0,0,0,0,'',128,155,280,'ABC Concreting');}
 } catch (e) { console.error('[seed v7] skipped:', e.message); }
  // Always mark seeded — a partial seed must never crash-loop the app on restart.
  settingSet2('seed_v7','1');
}


// Setting defaults are applied on EVERY boot, not inside a seed guard — otherwise a new
// setting added in a later version never appears on a database that has already been
// seeded, and the field renders blank forever. Existing values are never overwritten.
[['tier_bronze','15'],['tier_silver','25'],['tier_gold','35'],
 ['age_flag','7'],['age_chase','14'],['age_dead','30'],
 ['crew_day_rate','1150'],['crew_people','3'],['extra_person_rate','420'],['hours_per_day','8'],
 ['work_days_per_month','21'],['quote_number_start','1410'],
 ['sig_hot_opens','3'],['sig_hot_window_h','48'],['sig_hot_active_min','5'],['sig_hot_toggles','2'],
 ['sig_warm_days','7'],['sig_warm_active_sec','60'],['sig_warm_opens','2'],['sig_hot_fade_days','3'],['sig_warm_fade_days','7'],
 ['events_rollup_days','30'],
 ['default_crew_size','3'],['default_customer_tier','Silver'],['imap_poll_minutes','10'],['imap_folder','INBOX'],['imap_port','993'],
 ['email_signature','Smit Gajera\nEstate Landscapers\nT: +61 414 147 008\nE: info@estatelandscapers.com.au\nA: Unit 33/275 Annangrove Rd, Rouse Hill NSW 2155'],
 ['quote_email_subject','Landscape Works Fee Proposal — Quote {{number}} — Estate Landscapers'],
 ['projects_delivered','300+'],['rating_stars','5.0'],['rating_source','Google'],['rating_count',''],
 ["link_off_message","We have prepared a detailed proposal for your project and we would like to walk you through it.\n\nPlease give us a call and we will go through the scope, answer any questions and get your quote back in front of you."],
 ['quote_email_body','Hi {{firstname}},\n\nThank you for the opportunity to quote on your project. Your proposal is ready to view using the link below.\n\nThe quote shows three levels of finish so you can compare — tap through and let me know your thoughts.\n\nHappy to walk you through any of it.']
].forEach(([k,v]) => { const cur = settingGet2(k); if (cur === null || cur === undefined || cur === '') settingSet2(k,v); });

// ---- v11: Materials & Plant library + three recipe variants per deliverable ----
if (!settingGet2('seed_v11')) {
 try {
  const M = db.prepare('INSERT OR IGNORE INTO materials (id,name,unit,category,default_vendor_id) VALUES (?,?,?,?,?)');
  const MV = db.prepare('INSERT OR IGNORE INTO material_vendors (id,material_id,vendor_id,cost,delivery_rule,preferred) VALUES (?,?,?,?,?,?)');
  // make sure every vendor referenced below exists
  const IV = db.prepare('INSERT OR IGNORE INTO vendors (id,name,is_supplier,is_subcontractor,area,terms) VALUES (?,?,?,?,?,?)');
  [['Kennards Hire',1,0,'Rouse Hill - 3 km','Account'],
   ['Nuturf',1,0,'Wetherill Park','30 days'],
   ['Adbri Masonry',1,0,'Wetherill Park','30 days'],
   ['Lawn Solutions',1,0,'Richmond - 28 km','COD'],
   ['GreenScape Turf Co',0,1,'Kellyville - 9 km','14 days']].forEach(v => IV.run(uid2(), v[0], v[1], v[2], v[3], v[4]));
  const vend = n => { const r = db.prepare('SELECT id FROM vendors WHERE name=?').get(n); return r ? r.id : null; };
  const mk = (name, unit, cat, vendorName, cost, delivery) => {
    const id = uid2(); const vid = vend(vendorName);
    M.run(id, name, unit, cat, vid);
    if (vid) MV.run(uid2(), id, vid, cost, delivery || '', 1);
    return id;
  };
  const mKik = mk('Kikuyu turf','m2','material','Hunter Turf',8.50,'$180 / load');
  const mSW  = mk('Sir Walter turf','m2','material','Hunter Turf',13.50,'$180 / load');
  const mSG  = mk('Sir Grange turf','m2','material','Hunter Turf',22.00,'$180 / load');
  const mSand= mk('Turf underlay sand','m3','material','Benedict Sands',68.00,'$140 / load');
  const mFert= mk('Starter fertiliser','kg','material','Benedict Sands',4.20,'incl.');
  const mTimb= mk('Treated timber sleeper','ea','material','Fencing Direct',28.00,'$120 / pallet');
  const mConS= mk('Concrete sleeper 200x75','ea','material','ABC Concreting',48.00,'$220 / pallet');
  const mBlk = mk('Besser block + render','m2','material','ABC Concreting',95.00,'$220 / pallet');
  const mDrain=mk('Ag line + gravel backfill','m','material','Benedict Sands',13.80,'incl.');
  const mCB  = mk('Colorbond kit 1.8m','m','material','Fencing Direct',49.90,'$140 flat');
  const pTurf= mk('Turf cutter','day','plant','Kennards Hire',85.00,'pickup');
  const pExc = mk('Excavator 1.7t','day','plant','Kennards Hire',340.00,'delivered');

  const RV = db.prepare('INSERT OR IGNORE INTO recipe_v2 (id,price_item_id,variant,is_default,delivery_cost) VALUES (?,?,?,?,?)');
  const RC = db.prepare(`INSERT OR IGNORE INTO recipe_component
    (id,recipe_id,kind,material_id,tiered,mat_basic,mat_standard,mat_premium,ratio,wastage_pct,
     hrs_basic,hrs_standard,hrs_premium,sub_basis,sub_basic,sub_standard,sub_premium,sub_days,amount,label,sort_order)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const item = c => { const r = db.prepare('SELECT id FROM price_items WHERE code=?').get(c); return r ? r.id : null; };
  const mat = (rid,o,i) => RC.run(uid2(),rid,'material',o.material||null,o.tiered?1:0,o.b||null,o.s||null,o.p||null,
      o.ratio||0,o.waste==null?5:o.waste,0,0,0,'unit',0,0,0,0,0,o.label||null,i);
  const lab = (rid,o,i) => RC.run(uid2(),rid,'labour',null,0,null,null,null,0,0,o.b||0,o.s||0,o.p||0,'unit',0,0,0,0,0,'Own crew',i);
  const plant=(rid,o,i)=> RC.run(uid2(),rid,'plant',o.material||null,0,null,null,null,o.days||1,0,0,0,0,'unit',0,0,0,0,o.amount||0,o.label||'Plant',i);
  const sub = (rid,o,i) => { const id=uid2();
    RC.run(id,rid,'sub',null,0,null,null,null,0,0,0,0,0,o.basis||'unit',o.b||0,o.s||0,o.p||0,o.days||0,0,o.label||'Subcontractor',i);
    if (o.vendor) db.prepare('UPDATE recipe_component SET vendor_id=? WHERE id=?').run(vend(o.vendor), id); };

  // GT — turf
  const gt = item('GT');
  if (gt) {
    const a=uid2(); RV.run(a,gt,'in',1,180);
    mat(a,{tiered:1,b:mKik,s:mSW,p:mSG,ratio:1.00,waste:5,label:'Turf variety'},0);
    mat(a,{material:mSand,ratio:0.030,waste:10,label:'Underlay sand'},1);
    mat(a,{material:mFert,ratio:0.020,waste:5,label:'Starter fertiliser'},2);
    plant(a,{material:pTurf,amount:85,label:'Turf cutter'},3);
    lab(a,{b:0.150,s:0.150,p:0.170},4);
    const b=uid2(); RV.run(b,gt,'sub',0,0);
    sub(b,{basis:'unit',b:28,s:32,p:46,days:1.5,label:'Turf supply & lay',vendor:'GreenScape Turf Co'},0);
    const c=uid2(); RV.run(c,gt,'mixed',0,180);
    mat(c,{tiered:1,b:mKik,s:mSW,p:mSG,ratio:1.00,waste:5,label:'Turf variety'},0);
    mat(c,{material:mSand,ratio:0.030,waste:10,label:'Underlay sand'},1);
    sub(c,{basis:'unit',b:9,s:9,p:12,days:1.0,label:'Laying labour',vendor:'GreenScape Turf Co'},2);
    lab(c,{b:0.040,s:0.040,p:0.050},3);
  }
  // RW — retaining wall
  const rw = item('RW');
  if (rw) {
    const a=uid2(); RV.run(a,rw,'in',1,220);
    mat(a,{tiered:1,b:mTimb,s:mConS,p:mBlk,ratio:3.5,waste:8,label:'Wall units'},0);
    mat(a,{material:mDrain,ratio:1.0,waste:0,label:'Drainage + backfill'},1);
    plant(a,{material:pExc,amount:340,label:'Excavator'},2);
    lab(a,{b:2.50,s:2.80,p:5.00},3);
    const b=uid2(); RV.run(b,rw,'sub',0,0);
    sub(b,{basis:'unit',b:300,s:390,p:600,days:2.5,label:'Wall supply & install',vendor:'ABC Concreting'},0);
    const c=uid2(); RV.run(c,rw,'mixed',0,220);
    mat(c,{tiered:1,b:mTimb,s:mConS,p:mBlk,ratio:3.5,waste:8,label:'Wall units'},0);
    sub(c,{basis:'unit',b:180,s:220,p:340,days:1.5,label:'Install labour',vendor:'ABC Concreting'},1);
    lab(c,{b:0.60,s:0.60,p:0.80},2);
  }
  // FC — fence
  const fc = item('FC');
  if (fc) {
    const a=uid2(); RV.run(a,fc,'in',1,140);
    mat(a,{material:mCB,ratio:1.0,waste:7,label:'Colorbond kit'},0);
    lab(a,{b:0.35,s:0.35,p:0.35},1);
    const b=uid2(); RV.run(b,fc,'sub',0,0);
    sub(b,{basis:'unit',b:88,s:88,p:88,days:1.0,label:'Fence supply & install',vendor:'Fencing Direct'},0);
    const c=uid2(); RV.run(c,fc,'mixed',0,140);
    mat(c,{material:mCB,ratio:1.0,waste:7,label:'Colorbond kit'},0);
    sub(c,{basis:'unit',b:32,s:32,p:32,days:0.5,label:'Install labour',vendor:'Fencing Direct'},1);
  }
  // CP — driveway (subcontract default)
  const cp = item('CP');
  if (cp) {
    const a=uid2(); RV.run(a,cp,'sub',1,0);
    sub(a,{basis:'unit',b:128,s:155,p:280,days:3.0,label:'Concrete supply & lay',vendor:'ABC Concreting'},0);
    const b=uid2(); RV.run(b,cp,'in',0,0);
    lab(b,{b:0.35,s:0.35,p:0.42},0);
    const c=uid2(); RV.run(c,cp,'mixed',0,0);
    sub(c,{basis:'unit',b:96,s:118,p:210,days:2.0,label:'Pour & finish',vendor:'ABC Concreting'},0);
    lab(c,{b:0.12,s:0.12,p:0.15},1);
  }
 } catch (e) { console.error('[seed v11] skipped:', e.message); }
 settingSet2('seed_v11','1');
}


// ---- v12: codes, overheads, descriptions ----
if (!settingGet2('seed_v12')) {
 try {
  // vendor codes V1, V2... in creation order
  db.prepare("SELECT id FROM vendors WHERE code_no IS NULL ORDER BY created_at, name").all()
    .forEach((v, i) => {
      const max = db.prepare('SELECT MAX(code_no) m FROM vendors').get().m || 0;
      db.prepare('UPDATE vendors SET code_no=? WHERE id=?').run(max + 1, v.id);
    });
  // material codes per category
  ['material', 'plant', 'overhead'].forEach(cat => {
    db.prepare('SELECT id FROM materials WHERE code_no IS NULL AND category=? ORDER BY created_at, name').all(cat)
      .forEach(m => {
        const max = db.prepare('SELECT MAX(code_no) m FROM materials WHERE category=?').get(cat).m || 0;
        db.prepare('UPDATE materials SET code_no=? WHERE id=?').run(max + 1, m.id);
      });
  });
  // seed overhead items (monthly)
  if (!db.prepare("SELECT id FROM materials WHERE category='overhead'").get()) {
    const io = db.prepare("INSERT INTO materials (id,name,unit,category,monthly_cost,code_no) VALUES (?,?,?,'overhead',?,?)");
    io.run(uid2(), 'Supervision & site insurances', 'month', 2400, 1);
    io.run(uid2(), 'Vehicles & fuel', 'month', 3100, 2);
    io.run(uid2(), 'Office & admin', 'month', 4200, 3);
  }
  settingSet2('work_days_per_month', settingGet2('work_days_per_month') || '21');
  // default scope descriptions
  const DESC = {
    PL: 'Site establishment, ongoing supervision, public liability and works insurances for the duration of the project.',
    EW: 'General earthworks including cut, fill, levelling and site trim to design levels; removal of spoil off site.',
    GT: 'Supply and install turf to prepared areas including turf underlay sand, starter fertiliser, rolling and consolidation.',
    GM: 'Supply and place organic garden mix and decorative mulch to garden beds, cultivated and edged.',
    ST: 'Supply and plant selected stock incl. staking and initial watering-in.',
    RW: 'Construct retaining wall to engineering requirements including footings, drainage line and gravel backfill.',
    CP: 'Form, pour and finish concrete to driveways/paths including mesh reinforcement and expansion joints.',
    PW: 'Lay weedmat and decorative rock/pebble to designated areas, edged and consolidated.',
    FC: 'Supply and install 1.8m Colorbond fence including posts, rails, footings and gates as scheduled.',
    FA: 'Supply and fit aluminium slat/feature panels as scheduled.',
    FG: 'Supply and hang gates including hinges, latch and lock as scheduled.'
  };
  Object.entries(DESC).forEach(([code, txt]) => {
    db.prepare('UPDATE price_items SET description=COALESCE(description, ?) WHERE code=?').run(txt, code);
  });
 } catch (e) { console.error('[seed v12] skipped:', e.message); }
 settingSet2('seed_v12', '1');
}

// ---------------- v42: INVENTORY (equipment register, usage log, photos) ----------------
// Photos are NOT stored here — inv_photos holds the OneDrive address and a fingerprint.
// Usage logs and photo rows are append-only: no route updates or deletes them.
db.exec(`
CREATE TABLE IF NOT EXISTS inv_locations (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, archived INTEGER DEFAULT 0,
  created_by TEXT, created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS inv_people (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, active INTEGER DEFAULT 1,
  created_by TEXT, created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS inv_items (
  id TEXT PRIMARY KEY, serial TEXT NOT NULL UNIQUE COLLATE NOCASE, description TEXT NOT NULL,
  needs_service INTEGER DEFAULT 0, last_service_date TEXT, next_service_date TEXT, service_interval_months INTEGER,
  location_id TEXT REFERENCES inv_locations(id), status TEXT DEFAULT 'in',
  held_by TEXT REFERENCES inv_people(id), out_since TEXT, last_photo_id TEXT, notes TEXT,
  archived_at TEXT, created_by TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS inv_photos (
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES inv_items(id), log_id TEXT,
  storage TEXT, od_item_id TEXT, od_path TEXT, web_url TEXT,
  sha256 TEXT NOT NULL UNIQUE, bytes INTEGER, width INTEGER, height INTEGER,
  taken_at TEXT, uploaded_by TEXT, uploaded_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS inv_logs (
  id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES inv_items(id), type TEXT NOT NULL,
  person_id TEXT, person_name TEXT, location_id TEXT, location_name TEXT,
  notes TEXT, photo_id TEXT, service_date TEXT, next_service_date TEXT,
  logged_by TEXT, created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS inv_logs_item ON inv_logs(item_id, created_at);
CREATE INDEX IF NOT EXISTS inv_photos_item ON inv_photos(item_id, uploaded_at);
`);
['Office', 'Northmead'].forEach(n => {
  try { db.prepare('INSERT OR IGNORE INTO inv_locations (id,name,created_by) VALUES (?,?,?)').run(crypto.randomUUID(), n, 'system'); } catch (e) {}
});

// v50: the final contract price ex GST of an accepted quote (deliverables + surcharges + Scope 2).
addColumn('quotes', 'contract_ex', 'REAL');
// v65: client surcharge or discount, per deliverable and across the whole quote (percent; negative = discount)
addColumn('quote_items', 'client_adj_pct', 'REAL');
addColumn('quotes', 'client_adj_pct', 'REAL');
// v66: every email is on the lead History, failed and bounced ones included.
['quote_id TEXT', 'fail_reason TEXT', 'bounce_kind TEXT', 'prev_stage TEXT', 'prev_status TEXT', 'prev_followup TEXT', 'backfilled INTEGER DEFAULT 0']
  .forEach(c => addColumn('lead_messages', c.split(' ')[0], c.split(' ').slice(1).join(' ')));
addColumn('quotes', 'send_fail', 'TEXT');
db.exec(`CREATE TABLE IF NOT EXISTS mail_sent (track TEXT PRIMARY KEY, to_addr TEXT, subject TEXT, created_at TEXT DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS idx_mail_sent_to ON mail_sent(to_addr);
CREATE TABLE IF NOT EXISTS mail_events (id TEXT PRIMARY KEY, kind TEXT, ref TEXT, recipient TEXT, subject TEXT, reason TEXT, message_id TEXT, created_at TEXT DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS idx_lead_messages_quote ON lead_messages(quote_id);`);
// v44: stock level for items kept in numbers (blades, fuel, PPE). NULL = not counted.
addColumn('inv_items', 'qty', 'REAL');
addColumn('inv_items', 'min_qty', 'REAL');

module.exports = { db, settingGet, settingSet, settingGet2, settingSet2 };
