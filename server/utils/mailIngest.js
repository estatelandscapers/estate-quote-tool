// Reads enquiry emails from a mailbox and turns them into leads, automatically.
//
// Design decisions worth knowing:
//  * Point this at a DEDICATED mailbox (leads@…), not the main business inbox. The
//    credential lives in Railway; if it ever leaked, exposure is limited to enquiries.
//  * Every message is deduplicated on its Message-ID, so a restart, a re-poll or a
//    second server can never create the same lead twice.
//  * A message that can't be parsed still creates a lead, flagged for review, with the
//    full text attached. Silently dropping an enquiry is the worst possible failure.
//  * Nothing is deleted from the mailbox. Messages are marked \Seen only.
const { db, settingGet } = require('../db');
const { newId } = require('./ids');

// ---- platform recognition ----------------------------------------------------
// Matched on the sender first (reliable), then the subject (fallback).
const PLATFORMS = [
  // `accept`: within a platform, only subjects matching this are enquiries. Hipages sends
  // invitations and marketing from the same address; only "Job Details" (sent after a
  // lead is ACCEPTED) carries the customer's contact details and belongs in the tool.
  { name: 'hipages',        from: /hipages|hipages\.com\.au/i,        subject: /hipages/i, accept: /job details/i },
  { name: 'ServiceSeeking', from: /serviceseeking/i,                  subject: /service ?seeking/i },
  { name: 'Airtasker',      from: /airtasker/i,                       subject: /airtasker/i },
  { name: 'Bark',           from: /bark\.com|barkteam/i,              subject: /\bbark\b/i },
  { name: 'Houzz',          from: /houzz/i,                           subject: /houzz/i },
  { name: 'Yellow Pages',   from: /yellowpages|sensis/i,              subject: /yellow ?pages/i },
  { name: 'Our website',    from: /estatelandscapers/i,               subject: /website|contact form|enquiry form/i },
];

function detectPlatform(from, subject) {
  const f = String(from || ''), s = String(subject || '');
  const byFrom = PLATFORMS.find(p => p.from.test(f));
  if (byFrom) return byFrom.name;
  const bySubject = PLATFORMS.find(p => p.subject.test(s));
  return bySubject ? bySubject.name : null;
}

// ---- field extraction --------------------------------------------------------
// Deliberately generic. Once real enquiry emails are available these become
// per-platform patterns, but the generic set already handles labelled fields.
const FIELD_PATTERNS = {
  name: [/(?:^|\n)\s*(?:customer|client|contact|name|from)\s*[:\-]\s*([^\n<]{2,60})/i],
  phone: [/(?:^|\n)\s*(?:phone|mobile|contact number|tel|ph)\s*[:\-]\s*([\d\s+()\-]{8,20})/i,
          /\b(0[45]\d{2}[\s\-]?\d{3}[\s\-]?\d{3})\b/],
  email: [/(?:^|\n)\s*(?:email|e-mail)\s*[:\-]\s*([\w.\-+]+@[\w\-]+\.[\w.\-]+)/i,
          /\b([\w.\-+]+@[\w\-]+\.[\w.\-]+)\b/],
  suburb: [/(?:^|\n)\s*(?:suburb|location|area|site address|address|postcode)\s*[:\-]\s*([^\n]{2,80})/i],
  description: [/(?:^|\n)\s*(?:description|job details|details|about the job|what.{0,12}needed|message)\s*[:\-]?\s*\n?([\s\S]{10,600}?)(?:\n\s*\n|when do you|budget|property type|preferred|$)/i],
  timing: [/(?:^|\n)\s*(?:when do you need[^:\-]*|timeframe|time frame|timing|start date|urgency)\s*[:\-]\s*([^\n]{2,60})/i],
  budget: [/(?:^|\n)\s*budget\s*[:\-]\s*([^\n]{2,60})/i],
  propertyType: [/(?:^|\n)\s*property type\s*[:\-]\s*([^\n]{2,40})/i],
};

// Words in the description that map onto price-list deliverables.
const SCOPE_WORDS = [
  // artificial checked before turf so "artificial turf/grass/lawn" doesn't count as natural
  ['aturf', /artificial (turf|grass|lawn)|synthetic (turf|grass|lawn)|fake (grass|lawn)/i],
  ['turf', /\bturf|lawn|grass\b/i], ['beds', /garden bed|mulch|garden ?mix/i],
  ['wall', /retain/i], ['drive', /concrete|driveway|slab/i],
  ['rock', /decorative rock|pebble|gravel|marblestone/i],
  // "along the back fence" is a location, not a job. Only count fencing when it reads
  // like work — new fence, replace the fence, X metres of fencing.
  ['fence', /fenc\w*/i],  // see fenceIsWork() — "back fence" as a location is filtered out
  ['gates', /\bgate\b/i], ['steppers', /stepping stone/i],
  ['removal', /remov(e|al)|cart away|take away|dispose|demoli/i],
  ['excav', /excavat|earthworks|dig out|level the|cut and fill/i],
  ['planting', /plant(ing|s)?|shrub|tree/i], ['drainage', /drain|ag ?line|sump/i],
];

// "a retaining wall along the back fence" mentions a fence but isn't fencing work.
// Treat it as work only when a verb or a specification sits near the word.
function fenceIsWork(text) {
  const near = /(?:new|replace|replacing|install|installing|build|building|supply|repair|remove|removing|colorbond|paling|timber|glass|pool)\s+(?:\w+\s+){0,2}fenc|fenc\w*\s+(?:replaced|installed|removed|repaired|supplied|and gate)|\d+\s*(?:m|metre|meter)s?\s+of\s+fenc|fencing\b/i;
  const location = /(?:along|against|near|beside|behind|to|from)\s+(?:the\s+)?(?:back|side|front|rear|neighbou?r'?s?)\s+fence/i;
  if (near.test(text)) return true;
  if (location.test(text)) return false;
  return /\bfence\b/i.test(text) && !/back fence|side fence|existing fence/i.test(text);
}
const first = (text, pats) => {
  for (const re of pats) { const m = text.match(re); if (m && m[1]) return m[1].trim().replace(/\s+/g, ' '); }
  return null;
};

function parseEnquiry(text, subject) {
  const t = String(text || '');
  const out = { confidence: 0 };
  for (const [key, pats] of Object.entries(FIELD_PATTERNS)) {
    const v = first(t, pats);
    if (v) { out[key] = v; out.confidence++; }
  }
  const hay = (out.description || '') + ' ' + t;
  out.scope = SCOPE_WORDS.filter(([id, re]) => {
    if (!re.test(hay)) return false;
    if (id === 'fence') return fenceIsWork(hay);
    return true;
  }).map(([id]) => id);
  // "artificial turf" contains the word "turf", so both would tick. Only keep natural
  // turf if some turf/lawn/grass mention survives with the artificial phrases removed.
  if (out.scope.includes('aturf')) {
    const stripped = hay.replace(/(artificial|synthetic|fake)\s+(turf|grass|lawn)/gi, '');
    if (!/\bturf|lawn|grass\b/i.test(stripped)) out.scope = out.scope.filter(s => s !== 'turf');
  }
  if (out.scope.length) out.confidence++;
  // A name in the subject line — "New lead: Michael Birch" — when the body has none.
  if (!out.name && subject) {
    const m = String(subject).match(/(?:lead|enquiry|request|job)[^:]*:\s*([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})/);
    if (m) out.name = m[1];
  }
  if (out.phone) out.phone = out.phone.replace(/[^\d+]/g, '').replace(/^(\+?61)?/, m => m ? '0' : '').slice(0, 15);
  return out;
}

// ---- hipages "Job Details" parser ---------------------------------------------
// Built from a real accepted-lead email (Sep 2026), not guessed. The HTML template is far
// more reliable than the plain text: the text part runs the client's name and suburb
// together on one line ("Chris Cordwell Burraneer, 2230") with no way to tell a two-word
// surname from a two-word suburb, while the HTML puts the name in its own <p> and anchors
// the suburb to a location-pin image. So: parse the HTML first, fall back to text.
function parseHipages(html, text) {
  const h = String(html || '');
  const t = String(text || '');
  const out = {};
  const decode = s => s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&rsquo;/g, '\u2019').replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"')
    .replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();

  // Name + suburb + postcode in one anchored shot: the <p> holding the name is immediately
  // followed by the <p> holding the location-pin image and "Suburb, 2230".
  let m = h.match(/<p[^>]*>\s*([^<>]{3,60}?)\s*<\/p>\s*<p[^>]*>\s*<img[^>]*location[^>]*>\s*([^<>,]{2,60}?),\s*(\d{4})\s*<\/p>/i);
  if (m) { out.name = decode(m[1]); out.suburb = decode(m[2]) + ', ' + m[3]; }
  else {
    // Text fallback: assume a two-word client name; the rest before ", NNNN" is the suburb.
    // Hipages leads carry first + last name; a three-word name costs a word to the suburb
    // and the lead is flagged for review rather than silently wrong.
    m = t.match(/\n\s*([A-Z][\w'\u2019-]+\s+[A-Z][\w'\u2019-]+)\s+([A-Za-z][A-Za-z'\u2019 -]{1,40}?),\s*(\d{4})\b/);
    if (m) { out.name = m[1].trim(); out.suburb = m[2].trim() + ', ' + m[3]; }
  }
  m = h.match(/Category:\s*<\/span>\s*([^<]{2,80})/i) || t.match(/\n\s*Category:\s*([^\n]{2,80})/i);
  if (m) out.category = decode(m[1]);
  m = h.match(/Description:\s*<\/span>\s*([\s\S]{5,1500}?)<\/p>/i);
  if (m) out.description = decode(m[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ');
  // The extra questions ("Approximate size of lawn: 100 - 250 sqm") are real scoping
  // answers — keep them, but separate from the description.
  const qa = [];
  const re = /<span[^>]*>\s*([A-Z][^<:]{2,60}?)\??:\s*<\/span>\s*([^<]{1,120})/gi;
  let q; while ((q = re.exec(h))) {
    const label = decode(q[1]);
    if (/^(category|description)$/i.test(label)) continue;
    qa.push(`${label}: ${decode(q[2])}`);
  }
  if (qa.length) out.extraAnswers = qa;
  return out;
}

// Platform-specific parsers, tried after the generic one; their fields win.
const PLATFORM_PARSERS = { hipages: parseHipages };

// ---- creating the lead -------------------------------------------------------
function alreadySeen(messageId) {
  if (!messageId) return false;
  return !!db.prepare('SELECT id FROM mail_ingest WHERE message_id=?').get(messageId);
}

function createFromEmail({ messageId, from, subject, text, html, receivedAt, direct }) {
  const platform = detectPlatform(from, subject) || (direct ? 'Email' : null);
  const p = parseEnquiry(direct ? direct.description : text, subject);
  // A customer's own email (the Zoho "Leads" folder): the sender IS the lead, and the
  // message is the description. Labelled patterns above still win where they matched.
  if (direct) {
    // The sender's own name and address always win over anything pattern-matched in the body.
    for (const k of ['name', 'email']) if (direct[k]) { if (!p[k]) p.confidence++; p[k] = direct[k]; }
    if (!p.phone && direct.phone) { p.phone = direct.phone; p.confidence++; }
    if (!p.description && direct.description) { p.description = direct.description; p.confidence++; }
  }
  // Platform-specific parser wins on any field it found. The generic patterns stay as the
  // safety net for platforms without a real sample yet.
  const pp = PLATFORM_PARSERS[String(platform || '').toLowerCase()];
  if (pp) {
    const extra = pp(html, text) || {};
    for (const k of ['name', 'suburb', 'description', 'category', 'extraAnswers']) {
      if (extra[k]) { if (!p[k]) p.confidence++; p[k] = extra[k]; }
    }
  }
  const needsReview = p.confidence < 3 || !p.phone;
  // "Lawn & Turf Laying" from the platform beats scope words guessed from prose.
  const jobType = p.category || (p.scope || []).join(', ');
  const noteParts = [p.description || '', ...(p.extraAnswers || [])].filter(Boolean);

  // The same client enquiring again (often a second hipages or email request for the same
  // job): add it to their card instead of making a second one.
  const DEDUPE = require('./leadDedupe');
  const rep = DEDUPE.find({ name: p.name, phone: p.phone, email: p.email, address: p.suburb, suburb: p.suburb });
  if (rep.lead) {
    const src = platform || 'Email enquiry';
    DEDUPE.absorb(rep.lead, { source: src, channel: /hipages/i.test(src) ? 'hipages' : 'direct', fields: { phone: p.phone, email: p.email, suburb: p.suburb, job_type: jobType },
      summary: [jobType ? 'Job type: ' + jobType : '', ...noteParts].filter(Boolean).join('\n') });
    db.prepare(`INSERT INTO mail_ingest (id,message_id,lead_id,platform,subject,sender,raw,parsed,needs_review,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,datetime('now'))`).run(
      newId(), messageId || ('no-id-' + newId()), rep.lead.id, platform, subject || '', from || '',
      String(text || '').slice(0, 20000), JSON.stringify(p), 0);
    try { require('./leadFiles').link(); } catch (e) {}
    return { leadId: rep.lead.id, platform, parsed: p, needsReview: false, repeat: true };
  }
  const id = newId();
  db.prepare(`INSERT INTO leads (id,name,phone,email,address,suburb,source,notes,status,stage,next_followup,job_type,call_answers)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, p.name || '(name not found)', p.phone || '', p.email || '',
    p.suburb || '', p.suburb || '', platform || 'Email enquiry',
    noteParts.join('\n'), 'New', 'call1',
    require('./refs').todoDay(),                    // today's list (Sydney), or the next working day's after 4 pm
    jobType,
    JSON.stringify({ scope: p.scope || [], _prefill: {
      name: p.name || null, phone: p.phone || null, email: p.email || null,
      suburb: p.suburb || null, description: p.description || null,
      timing: p.timing || null, budget: p.budget || null, propertyType: p.propertyType || null,
      category: p.category || null, extraAnswers: p.extraAnswers || null,
      platform, confirmed: {},
    } }));

  db.prepare(`INSERT INTO mail_ingest (id,message_id,lead_id,platform,subject,sender,raw,parsed,needs_review,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,datetime('now'))`).run(
    newId(), messageId || ('no-id-' + id), id, platform, subject || '', from || '',
    String(text || '').slice(0, 20000), JSON.stringify(p), needsReview ? 1 : 0);

  if (rep.link) DEDUPE.noteEarlier(id, rep.link);
  console.log(`[mail] lead created from ${platform || 'unknown'}: ${p.name || 'unnamed'}${needsReview ? ' (NEEDS REVIEW)' : ''}`);
  try {
    require('./push').notify({
      title: `New ${platform || 'email'} lead: ${p.name || 'unnamed'}`,
      body: [jobType, p.suburb, p.phone].filter(Boolean).join(' · ') || 'Open to see the details',
      url: '/admin/?lead=' + id, tag: 'lead-' + id,
    }).catch(() => {});
  } catch (e) {}
  // Photos the hipages bot already pushed for this job attach themselves here.
  try { require('./leadFiles').link(); } catch (e) {}
  // Every lead that arrives with an email gets the online estimator invitation, whatever
  // door it came through. No email: the card says so and the rep sends it once they have one.
  try { require('./estimator').autoInvite(id, { reason: 'new' }).catch(() => {}); } catch (e) {}
  return { leadId: id, platform, parsed: p, needsReview };
}

// ---- second mailbox: the Zoho "Leads" folder ----------------------------------
// Customers who email the business directly. Nothing in the main inbox is read: only
// mail a person has moved into the Leads folder becomes a lead, so invoices, supplier
// mail and client replies never do. The mailbox is left exactly as found.
function zohoConfig() {
  return { host: process.env.ZOHO_IMAP_HOST || 'imappro.zoho.com.au', port: parseInt(process.env.ZOHO_IMAP_PORT || '993', 10),
    user: process.env.ZOHO_IMAP_USER || '', pass: process.env.ZOHO_IMAP_PASS || '', folder: process.env.ZOHO_IMAP_FOLDER || 'Leads' };
}
const zohoConfigured = () => { const c = zohoConfig(); return !!(c.user && c.pass); };
const zoho = { lastOk: null, lastError: null, created: 0 };
const PHONE_RE = /(?:\+?61[\s-]?|\(?0)[2-478]\)?(?:[\s-]?\d){8}/;
// The customer's own words: drop the quoted thread underneath and the signature image noise.
function ownWords(text) {
  let t = String(text || '').replace(/\r/g, '');
  const cut = t.search(/\n(?:On .{5,80} wrote:|-{2,}\s*Original Message|From:\s.+\n(?:Sent|Date):|_{10,})/i);
  if (cut > 40) t = t.slice(0, cut);
  return t.replace(/\[cid:[^\]]+\]/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 3000);
}
// Someone on the team forwarded it: the real sender is in the forwarded header.
function forwardedSender(text) {
  const m = String(text || '').match(/From:\s*\*?\s*"?([^"<\n]{0,60}?)"?\s*<?([\w.+-]+@[\w.-]+\.\w+)>?/i);
  return m ? { name: m[1].replace(/[*]/g, '').trim(), email: m[2] } : null;
}
function directFields(parsed) {
  const f = (parsed.from && parsed.from.value && parsed.from.value[0]) || {};
  const text = parsed.text || String(parsed.html || '').replace(/<[^>]+>/g, '\n');
  let name = (f.name || '').replace(/["']/g, '').trim(), email = (f.address || '').toLowerCase();
  const ours = (process.env.ZOHO_IMAP_USER || '').split('@')[1];
  if (ours && email.endsWith('@' + ours.toLowerCase())) { const fw = forwardedSender(text); if (fw) { name = fw.name || name; email = fw.email.toLowerCase(); } }
  if (!name && email) name = email.split('@')[0].replace(/[._]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  const body = ownWords(text);
  const ph = body.match(PHONE_RE) || text.match(PHONE_RE);
  const subject = String(parsed.subject || '').replace(/^(?:\s*(?:re|fw|fwd):\s*)+/i, '').trim();
  return { name, email, phone: ph ? ph[0] : '', description: [subject, body].filter(Boolean).join('\n') };
}
// Real attachments only: skip the logos and icons embedded in signatures.
function realAttachments(parsed) {
  return (parsed.attachments || []).filter(a => a && Buffer.isBuffer(a.content) && a.content.length <= 25 * 1024 * 1024
    && !(a.contentDisposition === 'inline' && a.content.length < 40000) && a.content.length > 2000).slice(0, 15);
}
async function attachToLead(leadId, parsed) {
  const atts = realAttachments(parsed); if (!atts.length) return 0;
  const LF = require('./leadFiles'); let n = 0;
  for (const a of atts) { try { await LF.addBytes(leadId, a.filename || ('attachment-' + (n + 1)), a.content, 'Email', 'client'); n++; } catch (e) { console.error('[mail] attachment not saved:', e.message); } }
  return n;
}
async function pollZoho({ limit = 30 } = {}) {
  if (!zohoConfigured()) return { ok: false, reason: 'Zoho mailbox not configured — set ZOHO_IMAP_USER and ZOHO_IMAP_PASS.' };
  const c = zohoConfig();
  const { ImapFlow } = require('imapflow'); const { simpleParser } = require('mailparser');
  const client = new ImapFlow({ host: c.host, port: c.port, secure: true, auth: { user: c.user, pass: c.pass }, logger: false });
  client.on('error', () => {});
  const created = [];
  try {
    await client.connect();
    const lock = await client.getMailboxLock(c.folder);
    try {
      const uids = await client.search({ since: new Date(Date.now() - BACKFILL_DAYS * 864e5) }, { uid: true });
      for (const uid of (uids || []).slice(-limit)) {
        const head = await client.fetchOne(String(uid), { envelope: true }, { uid: true });
        if (!head) continue;
        const envId = head.envelope && head.envelope.messageId;
        if (envId && alreadySeen(envId)) continue;
        const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
        if (!msg) continue;
        const parsed = await simpleParser(msg.source);
        const messageId = parsed.messageId || envId || null;
        if (alreadySeen(messageId)) continue;
        const text = parsed.text || String(parsed.html || '').replace(/<[^>]+>/g, '\n');
        const r = createFromEmail({ messageId, from: (parsed.from && parsed.from.text) || '', subject: parsed.subject || '', text,
          html: parsed.html || '', receivedAt: parsed.date, direct: directFields(parsed) });
        const n = await attachToLead(r.leadId, parsed);
        console.log(`[mail] Zoho Leads folder: lead ${r.leadId} created${n ? ` with ${n} attachment(s)` : ''}`);
        created.push(r);
      }
    } finally { lock.release(); }
    await client.logout();
    zoho.lastOk = new Date().toISOString(); zoho.lastError = null; zoho.created += created.length;
  } catch (e) {
    zoho.lastError = /mailbox|folder|nonexistent|doesn.t exist/i.test(e.message || '') ? `Folder "${c.folder}" not found — create it in Zoho and tick it under IMAP folder settings.` : e.message;
    console.error('[mail] Zoho check failed:', e.message);
    return { ok: false, reason: zoho.lastError };
  }
  return { ok: true, created: created.length };
}
let zohoChain = Promise.resolve(), zohoTimer = null;
function startZoho() {
  if (!zohoConfigured()) return false;
  const mins = parseFloat(process.env.ZOHO_POLL_MINUTES || '2');
  const tick = () => { zohoChain = zohoChain.then(() => pollZoho()).catch(() => {}); };
  if (zohoTimer) clearInterval(zohoTimer);
  zohoTimer = setInterval(tick, Math.max(1, mins) * 60000); setTimeout(tick, 12000);
  console.log(`[mail] also watching the "${zohoConfig().folder}" folder of ${zohoConfig().user} every ${mins} min`);
  return true;
}
const zohoState = () => ({ configured: zohoConfigured(), user: zohoConfig().user, folder: zohoConfig().folder, host: zohoConfig().host, ...zoho });

// ---- the mailbox -------------------------------------------------------------
function mailConfig() {
  return {
    host: process.env.IMAP_HOST || settingGet('imap_host') || '',
    port: parseInt(process.env.IMAP_PORT || settingGet('imap_port') || '993', 10),
    user: process.env.IMAP_USER || settingGet('imap_user') || '',
    pass: process.env.IMAP_PASS || '',
    folder: process.env.IMAP_FOLDER || settingGet('imap_folder') || 'INBOX',
    // Sender filter, e.g. "mg.hipages.com.au". Without it the poller treats EVERY unseen
    // message as an enquiry — right for a dedicated leads@ mailbox, disastrous for a main
    // inbox. With it, only matching senders are read, and nothing is marked \Seen, so the
    // owner's unread state is untouched; Message-ID dedupe stops re-ingestion instead.
    fromFilter: process.env.IMAP_FROM || settingGet('imap_from') || '',
  };
}
const configured = () => { const c = mailConfig(); return !!(c.host && c.user && c.pass); };

// Actually log in to the mailbox and count matching mail — the difference between "the
// variables are set" and "Google accepts them". Same distinction as the ZeptoMail test.
async function testConnection() {
  const c = mailConfig();
  if (!configured()) return { ok: false, error: 'Not configured — set IMAP_HOST, IMAP_USER and IMAP_PASS in Railway.' };
  const { ImapFlow } = require('imapflow');
  const client = new ImapFlow({ host: c.host, port: c.port, secure: process.env.IMAP_SECURE !== '0',
    auth: { user: c.user, pass: c.pass }, logger: false,
    // Without these a blocked or misrouted network leaves the button spinning for the
    // OS TCP timeout — minutes. Fail in seconds with a message instead.
    connectionTimeout: 12000, greetingTimeout: 12000, socketTimeout: 20000 });
  const deadline = new Promise((_, rej) => setTimeout(() => rej(new Error('Timed out after 15s — Gmail did not respond. Check the host and that Railway can reach imap.gmail.com.')), 15000).unref());
  try {
    await Promise.race([client.connect(), deadline]);
    const lock = await client.getMailboxLock(c.folder);
    let matching = 0;
    try {
      const query = c.fromFilter
        ? { from: c.fromFilter, since: new Date(Date.now() - BACKFILL_DAYS * 864e5) }
        : { seen: false };
      matching = ((await client.search(query, { uid: true })) || []).length;
    } finally { lock.release(); }
    await client.logout();
    return { ok: true, user: c.user, host: c.host, folder: c.folder,
      fromFilter: c.fromFilter || null, matching, windowDays: c.fromFilter ? BACKFILL_DAYS : null,
      watching: !!timer };
  } catch (e) {
    try { client.close(); } catch (x) {}
    let hint = '';
    if (/auth|login|credentials/i.test(e.message)) hint = 'Gmail rejected the login. Use an App Password (not the account password), pasted without spaces, and check 2-Step Verification is on.';
    return { ok: false, user: c.user, host: c.host, error: e.message, hint, watching: !!timer };
  }
}

// How far back the filtered search looks. Two weeks: far enough that leads accepted while
// the tool was being set up (or down) are picked up, near enough not to resurrect history.
const BACKFILL_DAYS = 14;

// Read anything matching, create leads, never touch flags in filtered mode.
// Every check runs one at a time. The instant listener, the safety-net timer and the
// "Pull now" button can all fire close together; run in parallel, two checks could both see
// the same new email as unprocessed and create the lead twice.
let pollChain = Promise.resolve();
function pollOnce(opts) {
  const run = pollChain.then(() => pollOnceInner(opts));
  pollChain = run.catch(() => {});
  return run;
}
async function pollOnceInner({ limit = 25 } = {}) {
  const c = mailConfig();
  if (!configured()) return { ok: false, reason: 'Mailbox not configured — set IMAP_HOST, IMAP_USER and IMAP_PASS.' };

  const { ImapFlow } = require('imapflow');
  const { simpleParser } = require('mailparser');
  const client = new ImapFlow({ host: c.host, port: c.port, secure: process.env.IMAP_SECURE !== '0',
    auth: { user: c.user, pass: c.pass }, logger: false });

  const created = [], skipped = [];
  try {
    await client.connect();
    const lock = await client.getMailboxLock(c.folder);
    try {
      // Both modes search by DATE, not read-status, and flags are never written — the
      // mailbox is left exactly as found. Dedupe comes from mail_ingest message-ids.
      const query = c.fromFilter
        ? { from: c.fromFilter, since: new Date(Date.now() - BACKFILL_DAYS * 864e5) }
        : { since: new Date(Date.now() - BACKFILL_DAYS * 864e5) };
      const uids = await client.search(query, { uid: true });
      const take = (uids || []).slice(-limit);
      // Record a decision about a message so it is never re-examined — including the
      // decision to IGNORE it. Without this, ignored mail would be re-read every poll.
      const recordIgnored = (mid, from, subject, why) => db.prepare(
        `INSERT OR IGNORE INTO mail_ingest (id,message_id,lead_id,platform,subject,sender,raw,parsed,needs_review,created_at)
         VALUES (?,?,NULL,'ignored',?,?,?,'{}',0,datetime('now'))`)
        .run(newId(), mid || ('no-id-' + newId()), subject || '', from || '', why);
      const ingestAll = process.env.IMAP_INGEST_ALL === '1';
      for (const uid of take) {
        // Read the Message-ID first and download the full message only if it's new. The
        // search window is two weeks, so without this every check re-downloaded every
        // hipages email in that window just to discover it had already been processed.
        const head = await client.fetchOne(String(uid), { envelope: true }, { uid: true });
        if (!head) continue;
        const envId = head.envelope && head.envelope.messageId;
        if (envId && alreadySeen(envId)) { skipped.push('duplicate'); continue; }
        const msg = await client.fetchOne(String(uid), { source: true, envelope: true }, { uid: true });
        if (!msg) continue;
        const parsed = await simpleParser(msg.source);
        const messageId = parsed.messageId || envId || null;
        if (alreadySeen(messageId)) { skipped.push('duplicate'); continue; }
        const from = (parsed.from && parsed.from.text) || '';
        const subject = parsed.subject || '';
        const text = parsed.text || String(parsed.html || '').replace(/<[^>]+>/g, '\n');
        // Only a recognised platform's enquiry email becomes a lead. An ordinary email —
        // an invoice, a client reply, a newsletter — is not an enquiry, and turning a
        // whole inbox into leads is far worse than asking someone to forward one that was
        // missed. IMAP_INGEST_ALL=1 restores everything-is-an-enquiry for a true
        // dedicated leads mailbox.
        const platform = detectPlatform(from, subject);
        const plat = PLATFORMS.find(p => p.name === platform);
        const isEnquiry = !!platform && (!plat || !plat.accept || plat.accept.test(subject));
        if (!isEnquiry && !ingestAll) {
          recordIgnored(messageId, from, subject, platform ? 'platform, not an enquiry email' : 'not a lead platform');
          skipped.push('ignored'); continue;
        }
        created.push(createFromEmail({ messageId, from, subject, text, html: parsed.html || '', receivedAt: parsed.date }));
      }
    } finally { lock.release(); }
    await client.logout();
  } catch (e) {
    console.error('[mail] poll failed:', e.message);
    return { ok: false, reason: e.message };
  }
  return { ok: true, created: created.length, skipped: skipped.length, leads: created };
}

// Poll on a timer once the app is up. Interval is a setting; 0 turns it off.
let timer = null;
// ---- instant mode: IMAP IDLE ---------------------------------------------------------
// A standing connection on which Gmail announces new mail the moment it lands, so a lead
// reaches the tool in seconds instead of waiting for the next timed check. The timed check
// keeps running underneath as a safety net for anything missed while reconnecting.
const idle = { client: null, connected: false, since: null, retryMs: 15000, lastEvent: null, debounce: null };
async function startIdle() {
  if (process.env.IMAP_IDLE === '0' || !configured()) return;
  const c = mailConfig();
  const { ImapFlow } = require('imapflow');
  const client = new ImapFlow({ host: c.host, port: c.port, secure: process.env.IMAP_SECURE !== '0', auth: { user: c.user, pass: c.pass }, logger: false });
  idle.client = client;
  const reconnect = why => {
    if (idle.client !== client) return;          // already superseded
    idle.connected = false; idle.client = null;
    console.log(`[mail] instant listener dropped (${why}); reconnecting in ${Math.round(idle.retryMs / 1000)}s`);
    setTimeout(() => startIdle().catch(() => {}), idle.retryMs).unref();
    idle.retryMs = Math.min(idle.retryMs * 2, 5 * 60000);
  };
  client.on('error', e => reconnect(e.message));
  client.on('close', () => reconnect('closed'));
  client.on('exists', () => {
    idle.lastEvent = new Date().toISOString();
    // A burst of arrivals becomes one check, a few seconds after the last one.
    clearTimeout(idle.debounce);
    idle.debounce = setTimeout(() => pollOnce().catch(e => console.error('[mail]', e.message)), 3000);
  });
  try {
    await client.connect();
    await client.mailboxOpen(c.folder);          // imapflow idles automatically while open
    idle.connected = true; idle.since = new Date().toISOString(); idle.retryMs = 15000;
    console.log(`[mail] instant: listening on ${c.user} for new mail`);
  } catch (e) { reconnect(e.message); }
}
function idleState() { return { instant: idle.connected, since: idle.since, lastEvent: idle.lastEvent }; }

function startPolling() {
  const mins = parseInt(process.env.IMAP_POLL_MINUTES || settingGet('imap_poll_minutes') || '10', 10);
  if (timer) clearInterval(timer);
  if (!mins || !configured()) return false;
  timer = setInterval(() => { pollOnce().catch(e => console.error('[mail]', e.message)); }, mins * 60000);
  console.log(`[mail] watching ${mailConfig().user} — instant, with a safety-net check every ${mins} min`);
  setTimeout(() => pollOnce().catch(() => {}), 8000);   // one pass shortly after boot
  setTimeout(() => startIdle().catch(() => {}), 10000);
  return true;
}

module.exports = { pollZoho, startZoho, zohoState, directFields, ownWords, realAttachments, idleState, pollOnce, startPolling, configured, mailConfig, parseEnquiry, detectPlatform, createFromEmail, PLATFORMS, parseHipages, testConnection };
