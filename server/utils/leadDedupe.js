// One client, one enquiry card. See DUPLICATES.md.
//
// A new enquiry is the SAME enquiry as an existing one when all three hold:
//   1. the first name or the last name matches
//   2. the address matches (street address when both have one; otherwise the suburb or
//      postcode; an enquiry with no location at all cannot be shown to be a different place)
//   3. the email or the phone matches
// A client with two properties therefore still gets two cards.
//
// What happens to a repeat:
//   · the earlier enquiry is open                → added to it
//   · closed (lost) within the last 90 days      → reopened, then added to it
//   · closed longer ago, or already won          → a fresh enquiry, with a note pointing back
// Existing duplicates on the board are left alone; this only acts on enquiries as they arrive.
const { db } = require('../db');
const { newId } = require('./ids');

for (const c of ['repeat_count INTEGER DEFAULT 0', 'last_repeat_at TEXT']) { try { db.exec(`ALTER TABLE leads ADD COLUMN ${c}`); } catch (e) {} }
db.exec(`CREATE TABLE IF NOT EXISTS lead_repeats (id TEXT PRIMARY KEY, lead_id TEXT, at TEXT DEFAULT (datetime('now')), source TEXT, channel TEXT,
  click_id TEXT, summary TEXT, reopened INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS lead_repeats_lead ON lead_repeats(lead_id);
CREATE INDEX IF NOT EXISTS lead_repeats_click ON lead_repeats(click_id);`);

const REOPEN_DAYS = 90;
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const TITLES = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'and', 'the', 'test']);
// First and last name, as given. "Sadhana" alone is both.
function nameEnds(name) {
  const t = norm(String(name || '').replace(/\(.*?\)/g, ' ')).split(' ').filter(w => w.length >= 2 && !TITLES.has(w) && !/^\d+$/.test(w));
  return t.length ? [...new Set([t[0], t[t.length - 1]])] : [];
}
const nameMatch = (a, b) => { const x = nameEnds(a), y = nameEnds(b); return x.some(n => y.includes(n)); };
// Last nine digits: 0412 345 678, +61 412 345 678 and 61412345678 are one number.
const phoneKey = p => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 8 ? d.slice(-9) : ''; };
const emailKey = e => String(e || '').trim().toLowerCase();

const STREET_WORDS = /\b(street|st|road|rd|avenue|ave|av|drive|dr|place|pl|court|ct|crescent|cres|cr|close|cl|lane|ln|parade|pde|way|circuit|cct|boulevard|bvd|blvd|terrace|tce|highway|hwy|grove|gr|square|sq|esplanade|esp|walk|rise|glen|row|mews)\b/;
// "Unit 3/12a Smith St, Earlwood NSW 2206" → "12a smith". Null when there is no street address.
function streetKey(address) {
  const a = norm(String(address || '').replace(/\b(unit|u|apt|apartment|flat|lot|shop|suite)\s*\d+[a-z]?\b/gi, ' ').replace(/\d+[a-z]?\s*\/\s*(?=\d)/g, ' '));
  const m = a.match(/\b(\d+[a-z]?)\s+([a-z]+(?:\s+[a-z]+)?)/);
  if (!m) return null;
  const words = m[2].split(' ').filter(w => !STREET_WORDS.test(w));
  return words.length ? m[1] + ' ' + words[0] : null;
}
const postcodeOf = (...parts) => { const m = parts.map(p => String(p || '')).join(' ').match(/\b([2-9]\d{3}|0[289]\d{2})\b(?!\s*[a-z]*\s*(?:st|street|rd|road|ave)\b)/i); return m ? m[1] : ''; };
// The suburb's name: the suburb field, or the address when that is all there is ("Earlwood").
function suburbKey(l) {
  let s = norm(l.suburb);
  if (!s && l.address && !streetKey(l.address)) s = norm(l.address);
  return s.replace(/\b(nsw|new south wales|australia|sydney)\b/g, ' ').replace(/\b\d{4}\b/g, ' ').replace(/\s+/g, ' ').trim();
}
function placeMatch(a, b) {
  const sa = streetKey(a.address), sb = streetKey(b.address);
  const ua = suburbKey(a), ub = suburbKey(b);
  const pa = postcodeOf(a.suburb, sa ? a.address.replace(/^[^,]*,?/, '') : a.address), pb = postcodeOf(b.suburb, sb ? b.address.replace(/^[^,]*,?/, '') : b.address);
  const noPlaceA = !sa && !ua && !pa, noPlaceB = !sb && !ub && !pb;
  if (noPlaceA || noPlaceB) return true;                       // nothing to compare on one side
  if (sa && sb) return sa === sb && !(ua && ub && ua !== ub && !(pa && pa === pb));
  // One or both gave only a suburb / postcode.
  if (ua && ub && (ua === ub || ua.includes(ub) || ub.includes(ua))) return true;
  if (pa && pb && pa === pb) return true;
  const ta = norm(a.address + ' ' + a.suburb), tb = norm(b.address + ' ' + b.suburb);
  return !!((ub && ub.length >= 4 && ta.includes(ub)) || (ua && ua.length >= 4 && tb.includes(ua)));
}
const sameClient = (a, b) => nameMatch(a.name, b.name)
  && ((emailKey(a.email) && emailKey(a.email) === emailKey(b.email)) || (phoneKey(a.phone) && phoneKey(a.phone) === phoneKey(b.phone)))
  && placeMatch(a, b);

// → { lead }  add the enquiry to this one (reopen first when `reopen`)
//   { link }  make a fresh enquiry, and mention this earlier one
//   {}        a new client
function find(inc) {
  try {
    if (!nameEnds(inc.name).length || (!emailKey(inc.email) && !phoneKey(inc.phone))) return {};
    const rows = db.prepare(`SELECT id,name,phone,email,address,suburb,status,stage,created_at,updated_at,enquiry_ref,notes,est_invited_at,job_type,source,channel
      FROM leads WHERE (email<>'' AND lower(email)=?) OR (phone IS NOT NULL AND phone<>'') ORDER BY created_at DESC`).all(emailKey(inc.email) || '\u0000');
    const hits = rows.filter(r => sameClient(inc, r));
    if (!hits.length) return {};
    const open = hits.find(r => !['Won', 'Lost'].includes(r.status));
    if (open) return { lead: open };
    const recent = hits.find(r => r.status === 'Lost' && Date.now() - new Date(String(r.updated_at || r.created_at).replace(' ', 'T') + 'Z').getTime() < REOPEN_DAYS * 864e5);
    if (recent) return { lead: recent, reopen: true };
    return { link: hits[0] };
  } catch (e) { console.log('[repeat] lookup failed:', e.message); return {}; }
}

const sydDate = () => new Date().toLocaleDateString('en-AU', { timeZone: 'Australia/Sydney', day: 'numeric', month: 'short', year: 'numeric' });
// Fold a repeat enquiry into the lead it belongs to. Never throws.
//   info: { source, channel, clickId, summary (what they sent this time), fields: { phone, email, address, suburb, job_type } }
function absorb(lead, info = {}, opts = {}) {
  try {
    const l = db.prepare('SELECT * FROM leads WHERE id=?').get(lead.id);
    if (!l) return null;
    let reopened = false;
    if (l.status === 'Lost' && opts.reopen !== false) {
      try { reopened = !!require('../routes/leads').reopenLead(l, 'Repeat enquiry'); } catch (e) { console.log('[repeat] reopen failed:', e.message); }
    }
    // Fill gaps only: what the team has typed is never overwritten.
    const f = info.fields || {}, set = [], args = [];
    for (const k of ['phone', 'email', 'suburb', 'job_type']) if (f[k] && !l[k]) { set.push(`${k}=?`); args.push(f[k]); }
    if (f.address && streetKey(f.address) && !streetKey(l.address)) { set.push('address=?'); args.push(f.address); }
    const today = require('./refs').todoDay();           // a repeat after 4 pm is tomorrow's job, like a new enquiry
    const summary = String(info.summary || '').trim().slice(0, 4000);
    const block = `— Enquired again ${sydDate()} via ${info.source || 'unknown'} —${summary ? '\n' + summary : ''}`;
    set.push('notes=?', 'next_followup=?', 'repeat_count=COALESCE(repeat_count,0)+1', "last_repeat_at=datetime('now')", "updated_at=datetime('now')");
    args.push([l.notes || '', block].filter(Boolean).join('\n\n'), today);
    db.prepare(`UPDATE leads SET ${set.join(', ')} WHERE id=?`).run(...args, l.id);
    db.prepare('INSERT INTO lead_repeats (id,lead_id,source,channel,click_id,summary,reopened) VALUES (?,?,?,?,?,?,?)')
      .run(newId(), l.id, info.source || '', info.channel || '', info.clickId || null, summary.slice(0, 1000), reopened ? 1 : 0);
    db.prepare('INSERT INTO lead_messages (id,lead_id,channel,stage,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?)')
      .run(newId(), l.id, 'note', db.prepare('SELECT stage FROM leads WHERE id=?').get(l.id).stage, 'system', 'logged',
        `Enquired again via ${info.source || 'unknown'}${reopened ? ' · this enquiry was closed, so it has been reopened' : ''}. Added here instead of making a second card.${summary ? '\n' + summary.slice(0, 600) : ''}`);
    console.log(`[repeat] ${l.enquiry_ref || l.id} ${l.name}: repeat via ${info.source}${reopened ? ' (reopened)' : ''}`);
    try { require('./push').notify({ title: `Enquired again: ${l.name}`, body: `${info.source || 'Repeat enquiry'} · added to ${l.enquiry_ref || 'their enquiry'}${reopened ? ' · reopened' : ''}`, url: '/admin/?lead=' + l.id, tag: 'lead-' + l.id }).catch(() => {}); } catch (e) {}
    return db.prepare('SELECT * FROM leads WHERE id=?').get(l.id);
  } catch (e) { console.log('[repeat] absorb failed:', e.message); return null; }
}
// For a fresh enquiry from a client we have dealt with before (won, or closed long ago).
function noteEarlier(newLeadId, earlier) {
  try {
    db.prepare('INSERT INTO lead_messages (id,lead_id,channel,stage,sent_by,outcome,note) VALUES (?,?,?,?,?,?,?)')
      .run(newId(), newLeadId, 'note', 'call1', 'system', 'logged', `Returning client: earlier enquiry ${earlier.enquiry_ref || ''} (${earlier.status === 'Won' ? 'won' : 'closed'}, ${String(earlier.created_at || '').slice(0, 10)}).`);
  } catch (e) {}
}
// A Google / Meta form submission we have already folded into a lead must not be read twice.
const seenClick = clickId => !!(clickId && db.prepare('SELECT 1 FROM lead_repeats WHERE click_id=?').get(clickId));

module.exports = { find, absorb, noteEarlier, seenClick, sameClient, nameMatch, placeMatch, streetKey, suburbKey, phoneKey, REOPEN_DAYS };
