// Estate Landscapers — admin SPA (v7: logins, vendors, recipes, costing, jobs, FY close)
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const api = (p, opts) => {
  // A stale click handler can fire after the view has changed and the id is gone.
  // Sending /quotes/null just produces noise and 404s, so drop it here.
  if (/\/(null|undefined)(\/|$)/.test(p)) return Promise.resolve({ error: 'stale request ignored', stale: true });
  return fetch('/api' + p, opts).then(async r => {
    if (r.status === 401) { location.href = '/admin/login.html'; return {}; }
    const t = await r.text();
    let d; try { d = t ? JSON.parse(t) : {}; } catch { d = {}; }
    // Signed in, but the login must be secured first (starter password, or no email): show that screen.
    if (r.status === 403 && d && d.secure && !p.startsWith('/auth/')) { location.reload(); return {}; }
    if (!r.ok && !d.error) d.error = `Request failed (${r.status})`;
    return d;
  });
};
const money = n => (n < 0 ? '−$' : '$') + Math.abs(Math.round(n || 0)).toLocaleString('en-AU');
const money2 = n => '$' + (n || 0).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = s => (s == null ? '' : String(s)).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const TIERS = ['Basic', 'Standard', 'Premium'];
const TIER_LABEL = { Basic: 'Essential', Standard: 'Premium', Premium: 'Luxe' }; const tl = t => TIER_LABEL[t] || t;   // names shown; the keys stay Basic/Standard/Premium
const BEHAV = { none: '', remeasurable: 'Remeasurable', rate_only: 'Rate only', optional: 'Optional', allowance: 'Allowance' };
let USER = null;
let state = { tab: 'leads', leadsSub: 'summary', precallDone: false, hideClosed: true, calMonth: null, leadId: null, leadStage: null, leadPhase: null, callStep: 0, showLost: false, pendingCheckedAt: 0, incGst: false, editorSub: 'surcharges', matCat: 'material', pricingSub: 'live', recipesSub: 'live', pendingCounts: { pricing: 0, recipes: 0 }, recipeCode: null, recipeVariant: null, selQuoteId: null, quoteId: null, poId: null, showSuperseded: false, scrollY: 0, jobsFy: 'all' };

// Date as YYYY-MM-DD in the BROWSER'S timezone. Never toISOString().slice() for this:
// toISOString converts to UTC first, and Sydney is UTC+10, so "1 October, midnight" becomes
// "30 September, 2pm" and the date string comes out a day early. That one conversion made
// the calendar's next-month button compute the same month forever, skipped August going
// backwards, and cut month-end Fridays out of the visits query. It also made "today" turn
// over at 10am instead of midnight.
// Stored timestamps are UTC ("2026-09-29 08:41:12", from SQLite's datetime('now') on the
// Railway server). Show them in Sydney time. Daylight saving is handled by the browser's
// timezone data, so 4 October rolls from +10 to +11 on its own.
const sydTime = v => {
  if (!v) return '';
  const s = String(v).trim();
  const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z');
  if (isNaN(d)) return s.slice(0, 16);
  const p = new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(d).reduce((a, x) => (a[x.type] = x.value, a), {});
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
};
// tel: link for an Australian number as typed ("0421 836 441" -> tel:+61421836441).
const telHref = ph => { const d = String(ph || '').replace(/\D/g, ''); if (!d) return ''; return 'tel:' + (d.startsWith('61') ? '+' + d : d.startsWith('0') ? '+61' + d.slice(1) : d); };
const localYmd = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// Text boxes grow to fit their content. A two-row textarea holding an eight-line scope
// description hid six of them behind a scrollbar too small to notice on a phone. Runs on
// every textarea the app renders and again on each keystroke; capped so a pasted essay
// can't take over the page.
const autosize = ta => {
  if (!ta || ta.tagName !== 'TEXTAREA') return;
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight + 2, 420) + 'px';
};
document.addEventListener('input', e => autosize(e.target));
let _asRaf = 0;
new MutationObserver(() => {
  if (_asRaf) return;
  _asRaf = requestAnimationFrame(() => { _asRaf = 0; document.querySelectorAll('textarea').forEach(autosize); });
}).observe(document.getElementById('app'), { childList: true, subtree: true });

// Close a replaced signed revision as the predecessor of the one that replaced it.
// `p` = { id, quoteNumber, by: { quoteNumber }, carry: { selections, po, poKept, locked } }
const methodWord = m => m === 'esign' || !m ? 'e-signed' : m === 'po' ? 'won by PO' : m === 'contract' ? 'contract returned' : 'approved by email';
function carryLines(c, toNum, fromNum) {
  c = c || {}; const out = [];
  if (c.po) out.push(`Purchase order ${c.po.number} and its order history`);
  if (c.selections) out.push(`${c.selections} selection${c.selections === 1 ? '' : 's'} (how each item is done and who supplies it)`);
  if (c.poKept) out.push(`Not moved: PO ${c.poKept} stays on ${fromNum}, because ${toNum} already has its own PO`);
  out.push('Photos and files stay with the job, each still marked with the revision it came in under');
  return out;
}
async function closePredecessor(p, done) {
  const by = p.by ? p.by.quoteNumber : null;
  const msg = by
    ? `Close ${p.quoteNumber} as the predecessor of ${by}?\n\n${by} is the won job. ${p.quoteNumber} already counts for nothing; closing it files it in the record, with its signed contract kept exactly as signed.\n\nMoves to ${by}:\n` + carryLines(p.carry, by, p.quoteNumber).map(x => '  • ' + x).join('\n') + '\n\nThis cannot be undone from the screen.'
    : `Close ${p.quoteNumber} as superseded?\n\nNo newer revision has been signed, so nothing replaces it: the job leaves Won, Projects, Selections and revenue. The signed contract is kept.`;
  if (!confirm(msg)) return;
  const r = await api('/quotes/' + p.id + '/supersede', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
  if (r.error) return toast(r.error);
  toast(r.by ? `${r.closed} closed — predecessor of ${r.by}${r.carried && r.carried.po ? ' · PO ' + r.carried.po.number + ' moved' : ''}` : `${r.closed} closed as superseded`);
  if (done) done(r);
}
function toast(msg) { let t = $('#toast'); if (!t) { t = document.createElement('div'); t.id = 'toast'; t.className = 'toast'; document.body.appendChild(t); } t.textContent = msg; t.classList.add('show'); setTimeout(() => t.classList.remove('show'), 2200); }
// Downscale a picked image in the browser before it goes near the network.
// This was CALLED but never defined — every site-plan upload threw silently and
// nothing ever reached the server. A 4-8MB phone photo would also blow past the
// 15MB JSON body limit once base64 inflates it by a third, so shrinking here is
// not cosmetic. The server compresses again; this just makes the upload survivable.
const UPLOAD_MAX_DIM = 2000;
function shrinkImage(file) {
  return new Promise((resolve, reject) => {
    if (!file) return reject(new Error('No file'));
    const fr = new FileReader();
    fr.onerror = () => reject(new Error('Could not read that file'));
    fr.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('That file is not a readable image'));
      img.onload = () => {
        try {
          const longest = Math.max(img.width, img.height);
          const scale = longest > UPLOAD_MAX_DIM ? UPLOAD_MAX_DIM / longest : 1;
          const w = Math.max(1, Math.round(img.width * scale));
          const h = Math.max(1, Math.round(img.height * scale));
          const cv = document.createElement('canvas');
          cv.width = w; cv.height = h;
          const cx = cv.getContext('2d');
          // PNGs may carry transparency; flatten onto white so it doesn't go black as JPEG.
          cx.fillStyle = '#fff'; cx.fillRect(0, 0, w, h);
          cx.drawImage(img, 0, 0, w, h);
          // Line drawings keep PNG; photographs become JPEG. Same rule as the server.
          const keepPng = /png/i.test(file.type) && scale === 1;
          const outMime = keepPng ? 'image/png' : 'image/jpeg';
          const url = cv.toDataURL(outMime, 0.85);
          const data = url.split(',')[1] || '';
          if (!data) return reject(new Error('Could not encode that image'));
          resolve({ data, mime: outMime, size: Math.round((data.length * 3) / 4) });
        } catch (e) { reject(e); }
      };
      img.src = fr.result;
    };
    fr.readAsDataURL(file);
  });
}
const LOGO = `<img src="/assets/logo-icon.png" alt="Estate Landscapers" style="height:34px;width:auto;display:block;">`;
const isAdmin = () => USER && USER.role === 'admin';

async function boot() {
  USER = await api('/auth/me');
  if (!USER || !USER.role) return; // redirected
  // A login on a starter password, or with nowhere to send codes, gets one screen and nothing else.
  if (USER.mustChange || USER.needsEmail) return secGate(USER);
  const deep = /[?&](lead|tab)=/.test(location.search);   // a notification link goes straight in
  shell();
  if (typeof secNudge === 'function') secNudge();
  if (!deep && typeof osWelcome === 'function') osWelcome();
}
// ---- v21: side drawer, link signal, behaviour record ---------------------------------
function ensureDrawer() {
  if ($('#drawer')) return;
  const s = document.createElement('div'); s.className = 'scrim'; s.id = 'scrim'; document.body.appendChild(s);
  const d = document.createElement('aside'); d.className = 'drawer'; d.id = 'drawer'; d.innerHTML = '<button class="x" id="drawerX" aria-label="Close">×</button><div id="drawerBody"></div>'; document.body.appendChild(d);
  const close = () => { d.classList.remove('on'); s.classList.remove('on'); };
  s.addEventListener('click', close); $('#drawerX').addEventListener('click', close);
  // Escape closes this window only. With a lead open underneath, the lead stays open.
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && d.classList.contains('on')) { e.stopImmediatePropagation(); close(); } });
}
// ---- Lead drawer: a lead opens over the board, half the screen, instead of its own page.
// leadConsole() renders into the drawer body exactly as it rendered into the page; any
// "back to leads" inside it (leadsTab / leadsSummary called with the drawer body) closes
// the drawer and refreshes the page behind it.
const LEAD_DRAWER = { body: null };
function ensureLeadDrawer() {
  if ($('#leadDrawer')) return;
  if (!$('#leadScrim')) { const s = document.createElement('div'); s.className = 'scrim'; s.id = 'leadScrim'; document.body.appendChild(s); s.addEventListener('click', closeLeadDrawer); }
  const d = document.createElement('aside'); d.className = 'drawer wide'; d.id = 'leadDrawer';
  d.innerHTML = '<button class="x" id="leadDrawerX" aria-label="Close">×</button><button class="btn btn-ghost btn-sm" id="leadDrawerFull" style="position:absolute;right:52px;top:calc(12px + env(safe-area-inset-top,0px));" title="Open this lead as a full page — handy for the call script on a phone">⤢ Full page</button><div id="leadDrawerBody"></div>'; document.body.appendChild(d);
  $('#leadDrawerX').addEventListener('click', closeLeadDrawer);
  $('#leadDrawerFull').addEventListener('click', () => {
    const id = state.leadId; const dd = $('#leadDrawer');
    dd.classList.remove('on'); $('#leadScrim').classList.remove('on'); LEAD_DRAWER.body = null;
    state.leadId = id; state.leadFull = true; window.scrollTo(0, 0); leadConsole($('#view'));
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('#leadDrawer').classList.contains('on')) closeLeadDrawer(); });
}
function openLeadDrawer(id) {
  ensureLeadDrawer();
  state.leadId = id;
  LEAD_DRAWER.body = $('#leadDrawerBody');
  LEAD_DRAWER.body.innerHTML = '<p class="muted">Loading…</p>';
  $('#leadDrawer').classList.add('on'); $('#leadScrim').classList.add('on'); $('#leadDrawer').scrollTop = 0;
  leadConsole(LEAD_DRAWER.body);
}
function closeLeadDrawer() {
  const d = $('#leadDrawer'); if (!d || !d.classList.contains('on')) { LEAD_DRAWER.body = null; return; }
  d.classList.remove('on'); $('#leadScrim').classList.remove('on');
  LEAD_DRAWER.body = null; state.leadId = null; state.leadStage = null;
  // The board behind may have changed (a call logged, a step moved) — repaint it.
  if (state.tab === 'leads' && (state.leadsSub || 'summary') === 'summary' && $('#leadBody')) leadsSummary($('#view'));
}
function openDrawer(html) { ensureDrawer(); $('#drawerBody').innerHTML = html; $('#drawer').classList.add('on'); $('#scrim').classList.add('on'); $('#drawer').scrollTop = 0; }
function closeDrawer() { const d = $('#drawer'); if (d) { d.classList.remove('on'); $('#scrim').classList.remove('on'); } }
const SIG_LABEL = { hot: 'hot', warm: 'warm', cold: 'cold', unopened: 'not opened', unsent: 'not sent' };
const estChip = (e) => e ? `<span class="chip link sig-${e.signal}" title="${esc(e.why || '')}">estimate · ${SIG_LABEL[e.signal] || e.signal}${e.why ? ' · ' + esc(e.why) : ''}</span>` : '';
const sigChip = (sig, why, extra) => sig ? `<span class="chip link sig-${sig}" title="${esc(why || '')}" ${extra || ''}>link · ${SIG_LABEL[sig] || sig}${why ? ' · ' + esc(why) : ''}</span>` : '';
const secs = s => { s = Math.round(s || 0); return s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${s}s`; };
async function openBehaviour(quoteId) {
  openDrawer('<div class="muted">Loading…</div>');
  const a = await api('/quotes/' + quoteId + '/analytics');
  if (a.error) return openDrawer(`<h3>Behaviour record</h3><p class="muted">${esc(a.error)}</p>`);
  const maxSec = Math.max(1, ...a.sections.map(s => s.seconds), ...a.lines.map(l => l.seconds));
  const bar = (label, sec) => `<div class="r"><span>${esc(label)}</span><div class="bar"><i style="width:${Math.round(sec / maxSec * 100)}%"></i></div><span class="num">${secs(sec)}</span></div>`;
  const pk = ['Basic', 'Standard', 'Premium'].map(k => `${tl(k)} ${a.packages[k] || 0}×`).join(' · ');
  const accept = a.signStep >= 3 ? 'Signed' : a.signStep >= 2 ? 'Reached the signature step, did not sign' : a.reachedAccept ? 'Opened the contract review, did not sign' : 'Never tapped Accept';
  openDrawer(`<h3>Quote ${esc(a.quoteNumber)} · behaviour record</h3>
    <div class="muted" style="font-size:12px;">${esc(a.client || '')}${a.address ? ' · ' + esc(a.address) : ''}${a.sentAt ? ' · sent ' + esc(sydTime(a.sentAt)) + (a.sentBy ? ' by ' + esc(a.sentBy) : '') : ' · not sent yet'}</div>
    <div class="kv"><div><div class="l">Opens</div><div class="v">${a.opens}</div></div><div><div class="l">Devices</div><div class="v">${a.devices}</div></div><div><div class="l">Reading time</div><div class="v" style="font-size:14px;">${esc(a.activeLabel)}</div></div><div><div class="l">Signal</div><div class="v"><span class="signal sig-${a.signal}">${SIG_LABEL[a.signal] || a.signal}</span></div></div></div>
    <div class="read"><b>What this looks like:</b> ${esc(a.read)}<div class="muted" style="font-size:10.5px;margin-top:6px;">Rule-based reading of the pattern — a prompt for the call, not a verdict. Signal: ${esc(a.signalWhy || '')}.</div></div>
    ${a.sections.length ? `<div class="dsec"><h4>Where their time went</h4><div class="heat">${a.sections.map(s => bar(s.name, s.seconds)).join('')}</div></div>` : ''}
    ${a.lines.length ? `<div class="dsec"><h4>Deliverable lines they lingered on</h4><div class="heat">${a.lines.map(l => bar(l.code + (l.name ? ' · ' + l.name : ''), l.seconds)).join('')}</div></div>` : ''}
    <div class="dsec"><h4>Packages compared · Accept</h4><div class="muted" style="font-size:12.5px;">${pk} &nbsp;·&nbsp; ${accept}${a.printAttempts ? ` &nbsp;·&nbsp; tried to print ${a.printAttempts}×` : ''}${a.copyAttempts ? ` &nbsp;·&nbsp; tried to copy ${a.copyAttempts}×` : ''}</div></div>
    <div class="dsec"><h4>Every open, newest first</h4>${a.sessions.length ? a.sessions.map(s => `<div class="sess"><div class="t"><span style="color:var(--ink)">${esc(sydTime(s.startedAt))}</span><span>${esc(s.device)}${s.city ? ' · ' + esc(s.city) : ''} · ${esc(s.activeLabel)}${s.maxScroll ? ' · read to ' + s.maxScroll + '%' : ''}</span></div><div class="p">${esc(s.summary)}</div></div>`).join('') : '<p class="muted">Not opened yet.</p>'}</div>
    <div class="dsec" style="display:flex;gap:8px;flex-wrap:wrap;"><button class="btn btn-blue btn-sm" id="bhQuote">Open quote ${esc(a.quoteNumber)}</button><button class="btn btn-ghost btn-sm" id="bhClose">Close</button></div>`);
  $('#bhQuote').addEventListener('click', () => { closeDrawer(); state.tab = 'quotes'; state.quoteId = a.quoteId; state.leadId = null; state.scrollY = 0; shell(); });
  $('#bhClose').addEventListener('click', closeDrawer);
}
async function openFigure(key, url) {
  openDrawer('<div class="muted">Loading…</div>');
  const f = await api(url || ('/dashboard/figure/' + key));
  if (f.error) return openDrawer(`<h3>Figure</h3><p class="muted">${esc(f.error)}</p>`);
  const hasM = USER && USER.role === 'admin' && f.rows.some(r => r.margin != null);
  openDrawer(`<h3>${esc(f.title)}${f.total != null ? ' · ' + money(f.total) : ''}</h3><div class="muted" style="font-size:12px;margin:4px 0 10px;">${esc(f.note || '')} ${f.rows.length} row${f.rows.length === 1 ? '' : 's'}.</div>
    <div style="overflow-x:auto;"><table class="feedtbl"><thead><tr><th>Quote</th><th>Client</th><th>Package / note</th><th class="right">Ex GST</th>${hasM ? '<th class="right">Cost</th><th class="right">Margin</th>' : ''}</tr></thead><tbody>
    ${f.rows.map(r => `<tr class="row" data-q="${esc(r.quoteId || '')}" data-l="${esc(r.leadId || '')}"><td><b>${esc(r.quoteNumber || '—')}</b>${r.wonMethod === 'manual' ? ' <span class="chip won">PO</span>' : ''}</td><td>${esc(r.client || '')}</td><td class="muted">${esc(r.package || '')}${r.note ? ' · ' + esc(r.note) : ''}</td><td class="right">${r.value != null ? money(r.value) : '—'}</td>${hasM ? `<td class="right">${r.cost != null ? money(r.cost) : '—'}</td><td class="right" style="white-space:nowrap;">${r.margin != null ? money(r.margin) + (r.marginPct != null ? ` <span class="muted">${r.marginPct}%</span>` : '') : '—'}${r.priced === false ? ' <span class="muted">no costing</span>' : ''}</td>` : ''}</tr>`).join('') || `<tr><td colspan="${hasM ? 6 : 4}" class="muted">Nothing in this figure.</td></tr>`}</tbody></table></div>${hasM ? `<div class="muted" style="font-size:11px;margin-top:6px;">Total margin ${money(f.rows.reduce((a, r) => a + (r.margin || 0), 0))}.</div>` : ''}`);
  $$('#drawerBody tr.row').forEach(r => r.addEventListener('click', () => {
    closeDrawer();
    if (r.dataset.q) { state.tab = 'quotes'; state.quoteId = r.dataset.q; state.leadId = null; state.scrollY = 0; shell(); }
    else if (r.dataset.l) { if (state.tab !== 'leads') { state.tab = 'leads'; state.leadsSub = 'summary'; state.leadId = r.dataset.l; shell(); } else openLeadDrawer(r.dataset.l); }
  }));
}

function currentTheme() { let m = null; try { m = localStorage.getItem('estate-theme'); } catch (e) {} return m === 'dark' || m === 'amoled' ? m : 'light'; }
function applyTheme(m) {
  const r = document.documentElement;
  // AMOLED is Dark with the surfaces taken to black, so every existing night-mode rule
  // (data-theme="dark") still applies and only the palette underneath changes.
  if (m === 'dark' || m === 'amoled') r.setAttribute('data-theme', 'dark'); else r.removeAttribute('data-theme');
  if (m === 'amoled') r.setAttribute('data-amoled', ''); else r.removeAttribute('data-amoled');
  const tc = document.querySelector('meta[name="theme-color"]'); if (tc) tc.setAttribute('content', m === 'amoled' ? '#050506' : m === 'dark' ? '#111419' : '#FCFCFD');
}
// ---- v43 frame helpers ---------------------------------------------------------------
const SETUP_TABS = ['pricing', 'recipes', 'vendors', 'editor'];      // gathered under Setup on the dock
const MOBILE_TABS = ['marketing', 'leads', 'quotes', 'jobs'];        // the phone's bottom bar; the rest sit under More
let NAV_TABS = [];
const NAV_SHORT = { po: 'Orders' };                                  // dock label only; the page title keeps the full name
const NAV_ICONS = {
  marketing: '<path d="M4 19V10M10 19V5M16 19v-7M21 19H3"/>',
  leads: '<circle cx="9" cy="8" r="3.500"/><path d="M2.500 20c.6-3.600 3.200-5.500 6.500-5.500s5.900 1.900 6.500 5.500M17 5.500a3 3 0 010 5.500M19 14.800c1.500.9 2.400 2.600 2.700 5.200"/>',
  costing: '<circle cx="12" cy="12" r="9"/><path d="M14.800 9.300c-.5-1-1.600-1.500-2.800-1.500-1.600 0-2.900.8-2.900 2.100 0 2.900 5.900 1.400 5.900 4.200 0 1.300-1.300 2.100-3 2.100-1.300 0-2.500-.6-3.100-1.600M12 6v12"/>',
  timeline: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4M7 14h5M7 17.500h9"/>',
  quotes: '<path d="M7 3h8l4 4v14H7zM15 3v4h4M10 12h6M10 16h6"/>',
  materials: '<path d="M4 7h16M4 12h16M4 17h10"/><circle cx="18.500" cy="17" r="1.500"/>',
  jobs: '<path d="M3 20h18M5 20V9l7-5 7 5v11M10 20v-6h4v6"/>',
  selections: '<path d="M4 6h10M4 12h16M4 18h8"/><circle cx="18" cy="6" r="2"/><circle cx="16" cy="18" r="2"/>',
  po: '<path d="M3 5h3l2.500 11h10l2-8H7.500"/><circle cx="10" cy="19.500" r="1.300"/><circle cx="17" cy="19.500" r="1.300"/>',
  inventory: '<path d="M3 8l9-5 9 5v8l-9 5-9-5zM3 8l9 5 9-5M12 13v8"/>',
  pricing: '<path d="M20.500 13.500l-7 7a1.500 1.500 0 01-2.100 0L3 12V3h9l8.500 8.400a1.500 1.500 0 010 2.100z"/><circle cx="7.500" cy="7.500" r="1.300"/>',
  recipes: '<path d="M6 3h11a2 2 0 012 2v16H8a2 2 0 01-2-2zM6 17h13M10 7h5M10 11h5"/>',
  vendors: '<path d="M3 9l1.500-5h15L21 9M4 9v11h16V9M3 9h18M9 20v-6h6v6"/>',
  editor: '<path d="M4 20h4L19 9l-4-4L4 16zM13.500 6.500l4 4"/>',
  setup: '<circle cx="12" cy="12" r="3"/><path d="M12 2.500v3M12 18.500v3M2.500 12h3M18.500 12h3M5.300 5.300l2.100 2.100M16.600 16.600l2.100 2.100M18.700 5.300l-2.100 2.100M7.400 16.600l-2.100 2.100"/>',
  more: '<rect x="4" y="4" width="6.500" height="6.500" rx="1.500"/><rect x="13.500" y="4" width="6.500" height="6.500" rx="1.500"/><rect x="4" y="13.500" width="6.500" height="6.500" rx="1.500"/><rect x="13.500" y="13.500" width="6.500" height="6.500" rx="1.500"/>'
};
const navIcon = k => `<svg class="nico" viewBox="0 0 24 24" aria-hidden="true">${NAV_ICONS[k] || NAV_ICONS.more}</svg>`;
// Keeps the top-bar title, the phone's bottom bar and the Setup button in step with the tab.
function paintFrame() {
  const t = NAV_TABS.find(x => x[0] === state.tab);
  const pt = document.querySelector('#pageTitle'); if (pt) pt.textContent = t ? t[1] : '';
  let hit = false;
  document.querySelectorAll('.tabbar button[data-tab]').forEach(b => { const on = b.dataset.tab === state.tab; if (on) hit = true; b.classList.toggle('on', on); });
  const more = document.querySelector('#moreBtn'); if (more) more.classList.toggle('on', !hit);
  const sb = document.querySelector('#setupBtn'); if (sb) sb.classList.toggle('on', SETUP_TABS.includes(state.tab));
}
let LAST_TAB = null;
function shell() {
  // Order: Leads | Quotes Pricing Recipes Vendors Editor | Projects Purchase Orders
  const pc = state.pendingCounts || {};
  const badge = t => (t === 'pricing' && pc.pricing) ? `<span class="navdot">${pc.pricing}</span>`
    : (t === 'recipes' && pc.recipes) ? `<span class="navdot">${pc.recipes}</span>`
    : (t === 'timeline' && pc.timeline) ? `<span class="navdot" title="Month-end actuals to confirm">${pc.timeline}</span>` : '';
  const all = [['marketing', 'Marketing'], ['leads', 'Leads'], ['costing', 'Costing'], ['timeline', 'Timeline'], ['quotes', 'Quotes'], ['pricing', 'Pricing'], ['materials', 'Costs'],
               ['recipes', 'Recipes'], ['vendors', 'Vendors'], ['editor', 'Editor'],
               ['jobs', 'Projects'], ['selections', 'Selections'], ['po', 'Purchase Orders'], ['inventory', 'Inventory']];
  // Admin sees everything. Everyone else works the delivery side of the business:
  // Leads, Quotes, Costs, Projects, Selections and Purchase Orders — but not the
  // rate card, the recipes or the vendor terms, and no money in the delivery tabs.
  const adminOnlyTabs = ADMIN_TABS;
  const tabs = all.filter(t => isAdmin() || !adminOnlyTabs.includes(t[0]));
  if (!tabs.find(t => t[0] === state.tab)) state.tab = 'leads';
  // v43 frame: a dock down the left (a bottom bar plus a launcher on phones), a thin top bar
  // with the search box and the account menu, and the content edge to edge. The tabs, what
  // they open and who may see them are exactly as before.
  NAV_TABS = tabs;
  const btn = t => `<button data-tab="${t[0]}" class="${state.tab === t[0] ? 'on' : ''}" title="${t[1]}">${navIcon(t[0])}<span class="lbl">${NAV_SHORT[t[0]] || t[1]}</span>${badge(t[0])}</button>`;
  const main = tabs.filter(t => !SETUP_TABS.includes(t[0])), setup = tabs.filter(t => SETUP_TABS.includes(t[0]));
  const pri = MOBILE_TABS.map(k => tabs.find(t => t[0] === k)).filter(Boolean);
  const initials = String(USER.name || '?').trim().split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase();
  $('#app').innerHTML = `
    <aside class="dock" id="dock">
      <button type="button" class="dockbrand" data-home title="Go to Leads">${LOGO}</button>
      <div class="launchhead"><b>All sections</b><button class="x" id="launchX" aria-label="Close">×</button></div>
      <nav class="nav" id="nav" aria-label="Sections">
        ${main.map((t, i) => `${(t[0] === 'quotes' || t[0] === 'jobs') && i > 0 ? '<span class="navsep"></span>' : ''}${btn(t)}`).join('')}
        ${setup.length ? `<span class="navgrow"></span><div class="navgrp" id="setupGrp"><button type="button" class="grpbtn" id="setupBtn" title="Setup — pricing, recipes, vendors, editor" aria-haspopup="true">${navIcon('setup')}<span class="lbl">Setup</span></button><div class="grppop" id="setupPop"><div class="grptitle">Setup</div>${setup.map(btn).join('')}</div></div>` : ''}
      </nav>
    </aside>
    <div class="top">
      <div class="brand"><button type="button" class="brandlogo" data-home title="Go to Leads">${LOGO}</button><div><b id="pageTitle"></b><span>Estate Landscapers</span></div></div>
      <button type="button" class="osearch" id="osSearch" title="Search everything (Ctrl K)"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.500-3.500"/></svg><span>Search leads, quotes, projects, orders, stock…</span><kbd>Ctrl K</kbd></button>
      <div class="acct">
        <button type="button" class="avatar" id="acctBtn" title="${esc(USER.name)} · ${isAdmin() ? 'Admin' : 'Estimator'}" aria-haspopup="true">${esc(initials)}</button>
        <div class="acctpop" id="acctPop">
          <div class="who"><b>${esc(USER.name)}</b><span class="tag ${isAdmin() ? 'tag-accepted' : 'tag-draft'}">${isAdmin() ? 'Admin' : 'Estimator'}</span></div>
          <div class="acctrow"><span>Appearance</span><div class="themeseg" id="themeSeg" role="group" aria-label="Appearance — your choice on this device, separate from the phone's setting"><i class="thumb" aria-hidden="true"></i><button data-m="light" title="Light">Light</button><button data-m="dark" title="Dark — dark grey, best on LCD screens">Dark</button><button data-m="amoled" title="AMOLED — true black, best on OLED screens">AMOLED</button></div></div>
          <div class="acctrow"><span>Lead notifications</span><button class="btn btn-ghost btn-sm" id="bell" title="Lead notifications on this device">🔔</button></div>
          <div class="acctrow"><span>Password, passkeys, codes</span><button class="btn btn-ghost btn-sm" id="myLogin">My login</button></div>
          <div class="acctrow"><span></span><button class="btn btn-ghost btn-sm" id="signout">Sign out</button></div>
        </div>
      </div>
    </div>
    <div class="wrap" id="view"></div>
    <nav class="tabbar" id="tabbar" aria-label="Sections">${pri.map(t => `<button data-tab="${t[0]}">${navIcon(t[0])}<span>${t[1]}</span></button>`).join('')}<button type="button" id="moreBtn">${navIcon('more')}<span>More</span></button></nav>`;
  const goTab = t => {
    state.tab = t; state.quoteId = null; state.poId = null; state.selQuoteId = null;
    // Leads from the bar is always the Summary — never the lead or sub-view you left.
    if (t === 'leads') { state.leadId = null; state.leadFull = false; state.leadsSub = 'summary'; state.leadPhase = null; closeLeadDrawer(); }
    // Quotes from the bar always opens on Sent.
    if (t === 'quotes') { state.quotesTab = 'sent'; state.qSig = null; }
    document.body.classList.remove('launch'); const sp = $('#setupGrp'); if (sp) sp.classList.remove('open');
    window.scrollTo(0, 0);
    route();
  };
  document.querySelectorAll('.nav button[data-tab], .tabbar button[data-tab]').forEach(b => b.addEventListener('click', () => goTab(b.dataset.tab)));
  // The logo (dock, and the top bar on a phone) goes to the Leads summary.
  document.querySelectorAll('[data-home]').forEach(b => b.addEventListener('click', () => goTab('leads')));
  if ($('#setupBtn')) $('#setupBtn').addEventListener('click', e => { e.stopPropagation(); $('#setupGrp').classList.toggle('open'); $('.acct').classList.remove('open'); });
  $('#moreBtn').addEventListener('click', () => document.body.classList.toggle('launch'));
  $('#launchX').addEventListener('click', () => document.body.classList.remove('launch'));
  $('#acctBtn').addEventListener('click', e => { e.stopPropagation(); $('.acct').classList.toggle('open'); const g = $('#setupGrp'); if (g) g.classList.remove('open'); });
  $('#osSearch').addEventListener('click', () => { if (typeof osSearch === 'function') osSearch(); });
  if (!shell._once) {
    shell._once = true;
    // Clicking anywhere else closes the Setup and account pop-outs.
    document.addEventListener('click', e => {
      const a = document.querySelector('.acct'); if (a && !a.contains(e.target)) a.classList.remove('open');
      const g = document.querySelector('#setupGrp'); if (g && !g.contains(e.target)) g.classList.remove('open');
      if (document.body.classList.contains('launch') && !e.target.closest('#dock') && !e.target.closest('#moreBtn')) document.body.classList.remove('launch');
    });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') { document.body.classList.remove('launch'); document.querySelectorAll('.acct.open, #setupGrp.open').forEach(x => x.classList.remove('open')); } });
  }
  $('#myLogin').addEventListener('click', () => { $('.acct').classList.remove('open'); secPanel(); });
  $('#signout').addEventListener('click', async () => { await api('/auth/logout', { method: 'POST' }); location.href = '/admin/login.html'; });
  // Appearance: Light, Dark (grey, LCD) or AMOLED (true black). An explicit per-device
  // choice, never the phone's system setting. index.html applies it before first paint.
  const themeSeg = $('#themeSeg');
  const paintTheme = () => { const m = currentTheme(); themeSeg.dataset.m = m; themeSeg.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', b.dataset.m === m ? 'true' : 'false')); };
  applyTheme(currentTheme()); paintTheme();
  themeSeg.querySelectorAll('button').forEach(b => b.addEventListener('click', () => {
    // A short cross-fade so the whole screen changes together instead of snapping.
    const root = document.documentElement; root.classList.add('theming'); setTimeout(() => root.classList.remove('theming'), 420);
    applyTheme(b.dataset.m); try { localStorage.setItem('estate-theme', b.dataset.m); } catch (e) {}
    paintTheme();
  }));
  ensureDrawer();
  // Notification bell: enable push on this device, or send a test once enabled.
  const bell = $('#bell');
  const paintBell = async () => {
    if (!('Notification' in window) || !('PushManager' in window)) { bell.textContent = '🔔'; bell.title = 'Notifications need the app installed to your home screen'; return; }
    const reg = await navigator.serviceWorker.getRegistration('/').catch(() => null);
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    bell.textContent = sub ? '🔔 On' : '🔔';
    bell.title = sub ? 'Notifications are on for this device — tap to send a test' : 'Tap to get a notification on this device when a lead arrives';
  };
  paintBell();
  bell.addEventListener('click', async () => {
    if (!('Notification' in window) || !('PushManager' in window)) {
      return toast('On iPhone, first add the tool to your home screen (Safari → Share → Add to Home Screen), then open it from there.');
    }
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (sub) { const r = await api('/push/test', { method: 'POST' }); return toast(r.sent ? `Test sent to ${r.sent} device(s)` : 'No devices registered'); }
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') return toast('Notifications were not allowed. Check this app in your phone settings.');
    const { key } = await api('/push/vapid');
    const raw = atob(key.replace(/-/g, '+').replace(/_/g, '/').padEnd(key.length + (4 - key.length % 4) % 4, '='));
    const appKey = Uint8Array.from(raw, c => c.charCodeAt(0));
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appKey });
    const r = await api('/push/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subscription: sub.toJSON() }) });
    if (r.error) return toast(r.error);
    toast('Notifications on — you\'ll get one here when a lead arrives'); paintBell();
  });
  // A notification opens straight into its lead: /admin/?lead=<id>
  const qp = new URLSearchParams(location.search);
  if (qp.get('lead')) { state.tab = 'leads'; state.leadId = qp.get('lead'); history.replaceState(null, '', '/admin/'); }
  else if (qp.get('tab')) { state.tab = qp.get('tab'); history.replaceState(null, '', '/admin/'); }
  route();
}
// Tabs only the admin sees. Estimators get Marketing, Leads, Quotes and the delivery tabs —
// not Costing (secured value, margins, profit), the Timeline, or the rate-card tabs.
const ADMIN_TABS = ['editor', 'pricing', 'recipes', 'vendors', 'costing', 'timeline'];
function route() {
  if (!isAdmin() && ADMIN_TABS.includes(state.tab)) state.tab = 'leads';
  document.querySelectorAll('.nav button[data-tab]').forEach(b => b.classList.toggle('on', b.dataset.tab === state.tab));
  paintFrame();
  const v = $('#view');
  v.classList.toggle('wide', state.tab === 'timeline');
  // Moving to a different tab: what loads next rises into place. Only on a tab change —
  // views repaint themselves constantly and must not re-animate every time they do.
  if (LAST_TAB !== state.tab) {
    LAST_TAB = state.tab; v.classList.remove('enter'); void v.offsetWidth; v.classList.add('enter');
    clearTimeout(route._t); route._t = setTimeout(() => v.classList.remove('enter'), 1100);
  }
  if (typeof invBadge === 'function') invBadge();
  // Pending counts refresh at most once a minute. They were previously fetched on every
  // single render — two extra round-trips per click, which is what made the tool feel laggy.
  const PENDING_TTL = 60000;
  if (isAdmin() && Date.now() - (state.pendingCheckedAt || 0) > PENDING_TTL) {
    state.pendingCheckedAt = Date.now();
    Promise.all([api('/quotes/pending/price-items'), api('/recipes/pending'), api('/timeline/pending-count')]).then(([p, r, tl]) => {
      const next = { pricing: (p || []).length, recipes: (r || []).length, timeline: (tl && tl.count) || 0 };
      const pc0 = state.pendingCounts || {};
      if (next.pricing !== pc0.pricing || next.recipes !== pc0.recipes || next.timeline !== pc0.timeline) {
        state.pendingCounts = next;
        const nav = document.querySelector('.nav');
        if (nav) nav.querySelectorAll('button[data-tab]').forEach(b => {
          const t = b.dataset.tab; const n = t === 'pricing' ? next.pricing : t === 'recipes' ? next.recipes : t === 'timeline' ? next.timeline : 0;
          b.querySelectorAll('.navdot').forEach(d => d.remove());
          if (n) b.insertAdjacentHTML('beforeend', `<span class="navdot">${n}</span>`);
        });
      }
    }).catch(() => {});
  }
  if (state.tab === 'marketing') return marketingTab(v);
  if (state.tab === 'costing') return costingTab(v);
  if (state.tab === 'timeline') return timelineTab(v);
  if (state.tab === 'leads') { const id = state.leadId; if (id && state.leadFull) return leadConsole(v); const p = leadsTab(v); if (id) Promise.resolve(p).then(() => openLeadDrawer(id)); return p; }
  if (state.tab === 'quotes') return state.quoteId ? quoteEditor(v) : quotesList(v);
  if (state.tab === 'jobs') return jobsTab(v);
  if (state.tab === 'po') return state.poId ? poEditor(v) : poList(v);
  if (state.tab === 'inventory') return inventoryTab(v);
  if (state.tab === 'vendors') return vendorsTab(v);
  if (state.tab === 'materials') return materialsTab(v);
  if (state.tab === 'recipes') return recipesTab(v);
  if (state.tab === 'selections') return state.selQuoteId ? selectionDetail(v) : selectionsTab(v);
  if (state.tab === 'pricing') return pricingSheet(v);
  if (state.tab === 'editor') return editorTab(v);
}

// ---------------- LEADS (enquiries + figures) ----------------
const LEAD_STATUS = ['New', 'Contacted', 'Quoted', 'Won', 'Lost'];

const PHCOL = ['', '#1E5BFF', '#6A3E9C', '#B08D3E', '#2E7D46', '#888'];
async function leadsTab(v) {
  // "Back to leads" from inside the drawer: close it and refresh the summary behind it.
  if (LEAD_DRAWER.body && v === LEAD_DRAWER.body) { closeLeadDrawer(); return leadsTab($('#view')); }
  state.leadFull = false;
  const sub = state.leadsSub || 'summary';
  v.innerHTML = `<div class="card" style="padding:12px 16px;">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
        <div class="seg" id="leadSeg">
          <button data-v="summary" class="${sub === 'summary' ? 'on' : ''}">Summary</button>
          <button data-v="enquiries" class="${sub === 'enquiries' ? 'on' : ''}">Enquiries</button>
          <button data-v="calendar" class="${sub === 'calendar' ? 'on' : ''}">Calendar</button>
        </div>
        <button class="btn btn-blue" id="addLead">+ New enquiry</button>
      </div></div>
    <div id="leadBody">Loading…</div>`;
  $('#leadSeg').querySelectorAll('button').forEach(b => b.addEventListener('click', () => {
    state.leadsSub = b.dataset.v; state.leadPhase = null; leadsTab(v);
  }));
  $('#addLead').addEventListener('click', () => editLead(null, v));
  if (sub === 'summary') return leadsSummary(v);
  if (sub === 'calendar') return leadsCalendar(v);
  return leadsEnquiries(v);
}

// ---------- TAB 1 · SUMMARY: figures on top, then the pipeline ----------
// ---------------- MARKETING (v34 scaffold — structure; see MARKETING.md) ----------------
async function marketingTab(v) {
  v.innerHTML = '<p class="muted">Loading…</p>';
  const days = state.mktDays || 30;
  const [m, conn] = await Promise.all([api('/marketing/summary?days=' + days), api('/marketing/connections')]);
  if (!m || m.error) { v.innerHTML = `<div class="card"><h2>Marketing</h2><p class="muted">${esc((m && m.error) || 'Could not load.')}</p></div>`; return; }
  const connected = (m.connections || []).some(c => c.status === 'connected');
  const tile = (key, label, value, note, cls) => `<div class="stat ${cls || ''} tap" data-mfig="${key}" role="button" tabindex="0"><div class="k">${label}</div><div class="v">${value}</div>${note ? `<div class="n">${note}</div>` : ''}</div>`;
  const pair = (key, label, a, an, b, bn, cls) => `<div class="stat ${cls || ''} tap" data-mfig="${key}" role="button" tabindex="0"><div class="k">${label}</div><div class="pair"><div><div class="v">${a}</div><div class="n">${an}</div></div><div class="r"><div class="v">${b}</div><div class="n">${bn}</div></div></div></div>`;
  const plat = p => `<span class="plat ${p}">${{ meta: 'Meta', google: 'Google', hipages: 'Hipages', direct: 'Direct', leadsite: 'Lead sites', referral: 'Referral' }[p] || esc(p)}</span>`;
  const dash = x => x == null ? '—' : x;
  const ch = m.channels || {};
  const c = m.connections.reduce((a, x) => (a[x.platform] = x, a), {});
  v.innerHTML = `
  <div class="card"><div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
      <div><h2>Marketing</h2><div class="sub">Spend and results from Google Ads, Meta and hipages, matched to the enquiries, quotes and wins in this tool. Meta refreshes at 6 am Sydney; Google when its script runs; hipages when its bot accepts a lead. All figures ex GST. Tap a tile for the list behind it.</div></div>
      <div class="seg" id="mktDays">${[7, 30, 90].map(d => `<button data-d="${d}" class="${days === d ? 'on' : ''}">${d} days</button>`).join('')}</div></div>
    <div class="rule"></div>
    ${!connected ? `<div class="warnbox" style="margin-bottom:12px;"><b>Nothing connected yet.</b> The tiles fill in once Meta or Google is connected — the guide is at the bottom of this page. Lead counts by channel already work from the enquiries' sources.</div>` : ''}
    <div class="grid4">
      ${pair('spend', 'Marketing spend, ' + days + ' d', money(m.spend.total), `Google ${money(m.spend.google)} · Meta ${money(m.spend.meta)} · hipages ${money(m.spend.hipages)}`, money(m.spend.perDay) + ' / day', m.spend.budgetPerDay ? `ads ${money(m.spend.adsPerDay)} of ${money(m.spend.budgetPerDay)} / day budget` : 'all channels', 'hero')}
      ${pair('ads', 'Live ads', m.ads.live, `in ${m.ads.campaigns} campaign${m.ads.campaigns === 1 ? '' : 's'}`, `${m.ads.paused} paused`, `${m.ads.inReview} in review`)}
      ${pair('leads', 'Paid leads, ' + days + ' d', m.all.leads, `Google ${m.leads.google} · Meta ${m.leads.meta} · hipages ${m.hipages.leads}`, m.leads.platformReported, 'ad platforms report')}
      ${pair('cpl', 'Cost per lead', m.all.perLead != null ? money(m.all.perLead) : '—', `Google ${m.cost.perLeadGoogle != null ? money(m.cost.perLeadGoogle) : '—'} · Meta ${m.cost.perLeadMeta != null ? money(m.cost.perLeadMeta) : '—'} · hipages ${m.hipages.perLead != null ? money(m.hipages.perLead) : '—'}`, m.spend.prev ? (m.spend.total >= m.spend.prev ? '↑' : '↓') + ' ' + Math.round(Math.abs(m.spend.total - m.spend.prev) / Math.max(1, m.spend.prev) * 100) + '%' : '—', 'spend vs the ' + days + ' d before')}
    </div>
    <div class="grid4" style="margin-top:10px;">
      ${tile('cpq', 'Cost per quote', m.all.perQuote != null ? money(m.all.perQuote) : '—', `${m.all.quoted} of ${m.all.leads} paid leads quoted${m.all.leads ? ' (' + Math.round(m.all.quoted / m.all.leads * 100) + '%)' : ''}`)}
      ${tile('cpw', 'Cost per won job', m.all.perWon != null ? money(m.all.perWon) : '—', `${m.all.won} win${m.all.won === 1 ? '' : 's'} from paid leads · ${money(m.all.wonValue)} secured`)}
      ${tile('roas', 'Return on marketing spend', m.all.roas != null ? m.all.roas + '×' : '—', `${money(m.all.wonValue)} won ÷ ${money(m.spend.total)} spent`, m.all.roas ? 'goodbox' : '')}
      ${tile('slow', 'Ad leads not called within 2 h', `${m.leads.slow} of ${m.leads.tool}`, 'speed is the cheapest lever — ad leads called inside 2 h quote far more often', m.leads.slow ? 'warnbox' : '')}
    </div>
    <h3 style="margin:16px 0 6px;font-size:12px;letter-spacing:.5px;text-transform:uppercase;color:var(--grey);">By channel, ${days} d — what each cost and what came of it</h3>
    <div style="overflow-x:auto;"><table class="feedtbl"><thead><tr><th>Channel</th><th class="right">Spend</th><th class="right">Leads</th><th class="right">Cost / lead</th><th class="right">Quoted</th><th class="right">Cost / quote</th><th class="right">Won</th><th class="right">Cost / won job</th><th class="right">Won value</th><th class="right">Return</th></tr></thead><tbody>
      ${(() => { const d = (a, b) => b ? money(Math.round(a / b)) : '—'; const row = (k, spend, c, wonValue) => `<tr class="tap" data-mfig="ch_${k}" role="button" tabindex="0"><td>${plat(k)}</td><td class="right">${money(spend)}</td><td class="right">${c.n || 0}</td><td class="right">${k === 'hipages' && m.hipages.perLead != null ? money(m.hipages.perLead) : d(spend, c.n)}</td><td class="right">${c.q || 0}</td><td class="right">${d(spend, c.q)}</td><td class="right">${c.w || 0}</td><td class="right">${d(spend, c.w)}</td><td class="right">${wonValue != null ? money(wonValue) : '—'}</td><td class="right">${wonValue != null && spend > 0 ? (Math.round(wonValue / spend * 10) / 10) + '×' : '—'}</td></tr>`;
        const wv = m.wonValueBy || {}; return row('google', m.spend.google, ch.google || {}, wv.google) + row('meta', m.spend.meta, ch.meta || {}, wv.meta) + row('hipages', m.spend.hipages, ch.hipages || {}, wv.hipages)
          + `<tr style="font-weight:800;"><td>All paid</td><td class="right">${money(m.spend.total)}</td><td class="right">${m.all.leads}</td><td class="right">${m.all.perLead != null ? money(m.all.perLead) : '—'}</td><td class="right">${m.all.quoted}</td><td class="right">${m.all.perQuote != null ? money(m.all.perQuote) : '—'}</td><td class="right">${m.all.won}</td><td class="right">${m.all.perWon != null ? money(m.all.perWon) : '—'}</td><td class="right">${money(m.all.wonValue)}</td><td class="right">${m.all.roas != null ? m.all.roas + '×' : '—'}</td></tr>`; })()}
    </tbody></table></div>
    <div class="stat tap" data-mfig="hip" role="button" tabindex="0" style="margin-top:10px;"><div class="k">${plat('hipages')} cost, ${days} d</div>
      <div class="n" style="font-size:12px;line-height:1.6;"><b>${money(m.hipages.spend)}</b> membership for these ${days} days (${'$' + (+m.hipages.feeMonthly).toFixed(2)} a month ex GST, ${'$' + (m.hipages.feeMonthly * 1.1).toFixed(2)} inc GST, with ${m.hipages.included} credits a month). ${m.hipages.credits} of about ${m.hipages.creditsInPeriod} credits used on ${m.hipages.accepted} accepted lead${m.hipages.accepted === 1 ? '' : 's'}${m.hipages.perLeadCredits != null ? `, average ${money(m.hipages.perLeadCredits)} a lead at ${'$' + (+m.hipages.rate).toFixed(2)} a credit` : ''}${m.hipages.unused ? `; ${money(m.hipages.unused)} of credits not used` : ''}.
        ${(m.hipages.over || []).length ? `<br><b style="color:var(--warn-ink);">${m.hipages.over.map(o => `${o.month}: ${o.credits} credits used, ${o.over} over the ${m.hipages.included} included`).join('; ')}.</b> Not costed: if you bought top-up credits, tell me and they will be added.` : ''}
        ${m.hipages.estimated ? `<br>${m.hipages.estimated} lead${m.hipages.estimated === 1 ? ' has' : 's have'} an estimated price because hipages did not show it.` : ''}
        ${m.hipages.accepted !== m.hipages.leads ? `<br>${m.hipages.accepted} accepted on hipages, ${m.hipages.leads} hipages enquir${m.hipages.leads === 1 ? 'y' : 'ies'} in this tool for the same days.` : ''}
        <br><span class="muted">${m.hipages.lastUpdate ? 'Last report from the hipages bot ' + esc(sydTime(m.hipages.lastUpdate)) : 'Waiting for the first report from the hipages bot.'} Tap for the list.</span></div></div>
    <h3 style="margin:16px 0 6px;font-size:12px;letter-spacing:.5px;text-transform:uppercase;color:var(--grey);">All enquiries by source, ${days} d</h3>
    <div class="grid4">${['meta', 'google', 'hipages', 'direct'].map(k => `<div class="stat tap" data-mfig="ch_${k}" role="button" tabindex="0"><div class="k">${plat(k)}</div><div class="v">${(ch[k] || {}).n || 0}</div><div class="n">${(ch[k] || {}).q || 0} quoted · ${(ch[k] || {}).w || 0} won</div></div>`).join('')}</div>
    <div class="muted" style="font-size:11px;margin-top:6px;">Also: other lead sites ${(ch.leadsite || {}).n || 0} · referral ${(ch.referral || {}).n || 0} · other ${(ch.other || {}).n || 0}. Channel comes from the enquiry's source, its campaign tags and any ad click id.</div>
    ${m.budget ? `<div style="margin-top:10px;font-size:12px;"><b>This month:</b> ${money(m.budget.spent)} of ${money(m.budget.month)} budget (${m.budget.pct}%) with ${m.budget.monthPct}% of the month gone · heading for ${money(m.budget.projected)}<div class="bar" style="height:6px;border-radius:4px;background:var(--line);overflow:hidden;margin-top:4px;"><i style="display:block;height:100%;width:${Math.min(100, m.budget.pct)}%;background:${m.budget.pct > m.budget.monthPct + 15 ? '#C8441C' : 'var(--blue)'};"></i></div></div>` : ''}
  </div>

  <div class="card"><div class="cardhead"><h2>Campaigns</h2><button class="btn btn-ghost btn-sm" id="mktRefresh" title="Fetch the latest figures from Meta now. Google sends its own figures when its script runs."><svg class="rico" viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 10-2.300 5.700M20 4v7h-7"/></svg>Refresh</button></div><div class="sub">Every campaign the platforms report, ${days} days. "Leads here" are enquiries in this tool attributed to the campaign; "platform" is the platform's own count.</div><div class="rule"></div>
    ${m.campaigns.length ? `<div style="overflow-x:auto;"><table class="feedtbl"><thead><tr><th>Campaign</th><th>Status</th><th class="right">Spend</th><th class="right">Clicks</th><th class="right">Leads here</th><th class="right">Platform</th><th class="right">CPL</th><th class="right">Quoted</th><th class="right">Ads live</th></tr></thead><tbody>
      ${m.campaigns.map(k => `<tr><td>${plat(k.platform)} ${esc(k.name)}</td><td><span class="tag tag-${k.status === 'ACTIVE' ? 'accepted' : 'draft'}">${esc(k.status || '')}</span></td><td class="right">${money(k.spend)}</td><td class="right">${k.clicks}</td><td class="right">${k.toolLeads}</td><td class="right muted">${k.platformLeads}</td><td class="right">${k.cpl != null ? money(k.cpl) : '—'}</td><td class="right">${k.toolQuoted}</td><td class="right">${dash(k.adsLive)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">No campaign data yet.</p>'}
  </div>

  <div class="card"><h2>Levers this week</h2><div class="sub">What to change, worked out from the numbers above. Red first, then amber; green is where to put more.</div><div class="rule"></div>
    ${(m.levers || []).length ? m.levers.map(l => `<div class="lever"><span class="dot ${l.level}"></span><div><b>${esc(l.title)}</b>${esc(l.body)}</div>${l.url ? `<a class="btn btn-ghost btn-sm" href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.action || 'Open')}</a>` : l.fig ? `<button class="btn btn-ghost btn-sm" data-lfig="${esc(l.fig)}">${esc(l.action || 'See')}</button>` : '<span></span>'}</div>`).join('') : '<p class="muted">Nothing to suggest yet — levers appear once there is spend and lead data to compare.</p>'}
  </div>

  ${isAdmin() ? `  <div class="card"><h2>Connections</h2><div class="sub">Both read-only: the tool never changes a campaign, bid or budget.</div><div class="rule"></div>
    <div class="conn">${plat('meta')}<span class="st ${c.meta && c.meta.status === 'connected' ? 'ok' : 'no'}">${c.meta && c.meta.status === 'connected' ? 'Connected' : c.meta && c.meta.status === 'error' ? 'Error' : 'Not connected'}</span>
      <span class="muted" style="flex:1 1 240px;">${c.meta && c.meta.status === 'connected' ? `${esc(c.meta.accountName || '')} · ${esc(c.meta.accountId || '')} · last pull ${c.meta.lastPullAt ? esc(sydTime(c.meta.lastPullAt)) : 'never'}` : c.meta && c.meta.lastError ? esc(c.meta.lastError) : 'Paste a system-user token (guide below).'}</span>
      ${c.meta && c.meta.status !== 'disconnected' ? `<button class="btn btn-ghost btn-sm" id="metaPull">Pull now</button><button class="btn btn-ghost btn-sm" id="metaOff">Disconnect</button>` : `<input id="metaToken" placeholder="paste the Meta system-user token" style="flex:1 1 260px;"><button class="btn btn-blue btn-sm" id="metaGo">Connect</button>`}</div>
    <div id="metaAccounts"></div>
    <div class="conn">${plat('google')}<span class="st ${c.google && c.google.status === 'connected' ? 'ok' : 'no'}">${c.google && c.google.status === 'connected' ? 'Connected' : 'Not connected'}</span>
      <span class="muted" style="flex:1 1 240px;">${c.google && c.google.status === 'connected' ? `${esc(c.google.accountName || '')} · ${esc(c.google.accountId || '')} · last push ${c.google.lastPullAt ? esc(sydTime(c.google.lastPullAt)) : 'never'}` : 'Paste the key into a Google Ads script (guide below). No Google API approval needed.'}</span>
      <input id="gKey" value="${esc(conn.googleKey || '')}" readonly style="flex:1 1 200px;font-family:ui-monospace,Menlo,monospace;font-size:11px;"><button class="btn btn-ghost btn-sm" id="gCopy">Copy key</button><a class="btn btn-ghost btn-sm" href="/api/marketing/google/script" target="_blank">Show script</a></div>
    ${!conn.toolUrlSet ? `<div class="warnbox" style="margin-bottom:8px;font-size:11.5px;"><b>Set the tool's address first.</b> Editor → Online estimator → "This tool's public URL". The Google script and the Meta lead-ads callback are built from it.</div>` : ''}
    <div class="conn">${plat('meta')}<span class="st ${conn.leadAds && conn.leadAds.setUp ? 'ok' : 'no'}">Lead ads ${conn.leadAds && conn.leadAds.setUp ? 'on' : 'not set up'}</span>
      <span class="muted" style="flex:1 1 240px;">${conn.leadAds && conn.leadAds.setUp ? `${esc((conn.leadAds.pages || []).map(p => p.name).join(', '))} → this tool · ${conn.leadAds.lastLeadAt ? 'last lead ' + esc(sydTime(conn.leadAds.lastLeadAt)) : 'no lead received yet'}` : 'Each Meta lead-form submission becomes an enquiry here within a minute. Paste the app secret and press the button — the tool registers itself with Meta and subscribes your Page.'}</span>
      ${conn.leadAds && conn.leadAds.hasSecret ? '' : `<input id="laSecret" type="password" placeholder="Meta app secret" style="flex:1 1 200px;">`}
      <button class="btn ${conn.leadAds && conn.leadAds.setUp ? 'btn-ghost' : 'btn-blue'} btn-sm" id="laGo">${conn.leadAds && conn.leadAds.setUp ? 'Run setup again' : 'Set up lead ads'}</button></div>
    <div id="laOut"></div>
    <div class="conn">${plat('google')}<span class="st ${conn.googleLastLeadAt ? 'ok' : 'no'}">Lead forms ${conn.googleLastLeadAt ? 'on' : 'not set up'}</span>
      <span class="muted" style="flex:1 1 240px;">${conn.googleLastLeadAt ? 'last lead ' + esc(sydTime(conn.googleLastLeadAt)) + ' · ' : ''}Only if your Google ads use a lead form. In the form's "Lead delivery option" choose Webhook and paste this URL, with the key above as the Key:</span>
      <input id="glUrl" value="${esc(conn.googleLeadWebhook || '')}" readonly style="flex:1 1 260px;font-family:ui-monospace,Menlo,monospace;font-size:11px;"><button class="btn btn-ghost btn-sm" id="glCopy">Copy URL</button></div>
  </div>

  <div class="card"><h2>How to connect — step by step</h2><div class="rule"></div>
    <div class="grid2">
      <div><div style="font-size:12px;font-weight:800;margin-bottom:6px;">${plat('meta')} Facebook &amp; Instagram ads — about 10 minutes, once</div><div class="steps">
        <div class="step"><div><b>Open Meta Business Suite → Settings → Business settings</b><p>Sign in as an admin of the Estate Landscapers business portfolio (business.facebook.com/settings).</p></div></div>
        <div class="step"><div><b>Users → System users → Add</b><p>Name it <code>quote-tool</code>, role <b>Admin</b>. A system user is a login for software — its key does not expire when you change your password.</p></div></div>
        <div class="step"><div><b>Assign assets</b><p>Add assets → <b>Ad accounts</b> → tick the Estate Landscapers ad account → <b>View performance</b>. For lead ads, also add the <b>Page</b> with <b>Leads access</b>.</p></div></div>
        <div class="step"><div><b>Generate token</b><p>Pick your app (create one at developers.facebook.com → My apps → Create app → "Other" → "Business" if there is none), expiry <b>Never</b>, permissions <code>ads_read</code>, <code>leads_retrieval</code>, <code>pages_read_engagement</code>. Copy the token.</p></div></div>
        <div class="step"><div><b>Paste it above and press Connect</b><p>The tool lists the ad accounts the token can see; pick one. It pulls the last 90 days straight away, then daily at 6 am.</p></div></div>
        <div class="step"><div><b>Tag your ad URLs</b><p>In each ad's URL parameters add <code>utm_source=facebook&amp;utm_medium=paid&amp;utm_campaign={{campaign.id}}</code>. Website enquiries then land here matched to the campaign.</p></div></div>
        <div class="step"><div><b>Lead ads (only if you run lead forms)</b><p>Give the system user your <b>Page</b> (Assign assets → Pages, full control) and include <code>pages_show_list</code>, <code>pages_manage_metadata</code>, <code>pages_read_engagement</code>, <code>leads_retrieval</code> in the token. Then under Connections paste the <b>app secret</b> (your app → App settings → Basic) and press <b>Set up lead ads</b>. Last, in Meta: switch the app to <b>Live</b>, and Business settings → Integrations → Leads access → your Page → assign the app.</p></div></div>
      </div></div>
      <div><div style="font-size:12px;font-weight:800;margin-bottom:6px;">${plat('google')} Google Ads — about 5 minutes, once</div><div class="steps">
        <div class="step"><div><b>Copy your key above</b><p>The key lets the script into this tool and nothing else. "Show script" opens the script with the key already filled in.</p></div></div>
        <div class="step"><div><b>Google Ads → Tools → Bulk actions → Scripts → +</b><p>Name it <code>Estate quote tool sync</code>, paste the script.</p></div></div>
        <div class="step"><div><b>Authorise, then Preview</b><p>Accept Google's prompt, press <b>Preview</b>. The Google row above turns green within a minute.</p></div></div>
        <div class="step"><div><b>Schedule it daily, 5:30 am</b><p>That is the whole setup — the script runs inside your own Google Ads account, so there is no developer token or approval wait.</p></div></div>
        <div class="step"><div><b>Make leads traceable</b><p>Turn on auto-tagging and add <code>?utm_source=google&amp;utm_medium=cpc&amp;utm_campaign={campaignid}</code> to ad URLs. The website form already passes UTM tags into the enquiry.</p></div></div>
      </div></div>
    </div></div>` : `<div class="card"><h2>Connections</h2><div class="rule"></div>${m.connections.map(x => `<div class="conn">${plat(x.platform)}<span class="st ${x.status === 'connected' ? 'ok' : 'no'}">${x.status === 'connected' ? 'Connected' : 'Not connected'}</span><span class="muted">${x.status === 'connected' ? esc(x.accountName || '') + ' · last update ' + (x.lastPullAt ? esc(sydTime(x.lastPullAt)) : 'never') : 'Set up by the admin.'}</span></div>`).join('')}</div>`}`;
  $('#mktDays').querySelectorAll('button').forEach(b => b.addEventListener('click', () => { state.mktDays = parseInt(b.dataset.d, 10); marketingTab(v); }));
  // Refresh: fetch the latest from Meta now and repaint. Google cannot be asked — its Ads
  // script sends figures on its own schedule — so the message says so.
  const rf = $('#mktRefresh');
  if (rf) rf.addEventListener('click', async () => {
    rf.disabled = true; rf.classList.add('busy');
    const r = await api('/marketing/refresh', { method: 'POST' }).catch(() => null);
    const msg = !r || r.error ? 'Could not refresh' + (r && r.error ? ': ' + r.error : '') : !r.meta ? 'Meta is not connected' : r.meta.ok === false ? 'Meta: ' + (r.meta.error || 'could not refresh') : 'Meta updated just now';
    toast(msg + ' · Google updates when its script runs');
    marketingTab(v);
  });
  $$('[data-mfig]').forEach(el => { const go = () => openFigure(el.dataset.mfig, `/marketing/figure/${el.dataset.mfig}?days=${days}`);
    el.addEventListener('click', go); el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } }); });
  $$('[data-lfig]').forEach(b => b.addEventListener('click', () => openFigure(b.dataset.lfig, `/marketing/figure/${b.dataset.lfig}?days=${days}`)));
  const glc = $('#glCopy'); if (glc) glc.addEventListener('click', async () => { try { await navigator.clipboard.writeText($('#glUrl').value); toast('URL copied'); } catch (e) { $('#glUrl').select(); } });
  const la = $('#laGo'); if (la) la.addEventListener('click', async () => {
    const sec = $('#laSecret'); la.disabled = true; la.textContent = 'Talking to Meta…';
    const r = await api('/marketing/meta/leadads/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ appSecret: sec ? sec.value.trim() : '' }) });
    la.disabled = false; la.textContent = r.ok ? 'Run setup again' : 'Set up lead ads';
    $('#laOut').innerHTML = `<div class="conn" style="flex-direction:column;align-items:stretch;gap:6px;">${(r.steps || []).map(st => `<div style="display:grid;grid-template-columns:18px 1fr;gap:8px;"><b style="color:${st.ok ? 'var(--green)' : '#C8441C'};">${st.ok ? '✓' : '✕'}</b><div><b>${esc(st.title)}</b>${st.detail ? `<br><span class="muted">${esc(st.detail)}</span>` : ''}</div></div>`).join('')}
      ${r.ok ? '<div class="muted" style="font-size:11.5px;">Now send a test lead from Meta\'s Lead Ads Testing Tool (developers.facebook.com/tools/lead-ads-testing) — it should appear in Leads within a minute.</div>' : ''}</div>`;
    toast(r.ok ? 'Lead ads connected' : 'Setup stopped — see the steps');
  });
  const wc = $('#whCopy'); if (wc) wc.addEventListener('click', async () => { try { await navigator.clipboard.writeText($('#whUrl').value); toast('Callback URL copied'); } catch (e) { $('#whUrl').select(); } });
  const gc = $('#gCopy'); if (gc) gc.addEventListener('click', async () => { try { await navigator.clipboard.writeText($('#gKey').value); toast('Key copied'); } catch (e) { $('#gKey').select(); } });
  const mg = $('#metaGo'); if (mg) mg.addEventListener('click', async () => {
    const token = $('#metaToken').value.trim(); if (!token) return toast('Paste the token first');
    mg.disabled = true; const r = await api('/marketing/meta/accounts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) }); mg.disabled = false;
    if (r.error) return toast(r.error);
    $('#metaAccounts').innerHTML = `<div class="conn" style="flex-direction:column;align-items:stretch;"><b style="font-size:12px;">Which ad account?</b>${(r.accounts || []).map(a => `<button class="btn btn-ghost btn-sm" data-acct="${esc(a.id)}" data-name="${esc(a.name)}" data-cur="${esc(a.currency || '')}" style="text-align:left;">${esc(a.name)} · ${esc(a.accountId)} · ${esc(a.currency || '')}</button>`).join('') || '<span class="muted">The token can see no ad accounts — check the asset assignment (step 3).</span>'}</div>`;
    $$('#metaAccounts [data-acct]').forEach(b => b.addEventListener('click', async () => {
      b.disabled = true; const rr = await api('/marketing/meta/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, accountId: b.dataset.acct, accountName: b.dataset.name, currency: b.dataset.cur }) });
      toast(rr.ok ? 'Meta connected — pulled the last 90 days' : 'Connected, but the first pull failed: ' + ((rr.pull || {}).error || '')); marketingTab(v);
    }));
  });
  const mp = $('#metaPull'); if (mp) mp.addEventListener('click', async () => { mp.disabled = true; const r = await api('/marketing/meta/pull', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ days: 7 }) }); toast(r.ok ? `Pulled ${r.rows} day-rows` : 'Pull failed: ' + r.error); marketingTab(v); });
  const mo = $('#metaOff'); if (mo) mo.addEventListener('click', async () => { await api('/marketing/meta/disconnect', { method: 'POST' }); toast('Meta disconnected'); marketingTab(v); });
}

// ---------------- TIMELINE (works by month → forecast cashflow) ----------------
const MON3 = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ymLabel = (ym, long) => { const [y, m] = ym.split('-').map(Number); return long ? new Date(y, m - 1, 1).toLocaleString('en-AU', { month: 'long' }) + ' ' + y : MON3[m - 1] + '-' + String(y).slice(2); };
const kMoney = n => n == null ? '—' : Math.abs(n) >= 1000 ? (n < 0 ? '−' : '') + '$' + (Math.round(Math.abs(n) / 100) / 10).toLocaleString('en-AU') + 'k' : money(n);
async function paintCashflow() {
  const el = $('#cfBody'); if (!el) return;
  const cf = await api('/timeline/cashflow');
  if (!cf || cf.error) { el.textContent = 'Could not load the timeline.'; return; }
  const t = cf.tiles, max = Math.max(1, ...cf.months.filter(m => m.month >= cf.now).map(m => m.revenue));
  el.className = '';
  el.innerHTML = `<div class="grid4">
      <div class="stat hero tap" data-go="timeline"><div class="k">Works revenue, next 12 months</div><div class="v">${money(t.next12.revenue)}</div><div class="n">${t.peak && t.peak.revenue ? 'busiest ' + ymLabel(t.peak.month) + ' · ' + kMoney(t.peak.revenue) : 'nothing scheduled yet'}</div></div>
      <div class="stat profit tap" data-go="timeline"><div class="k">Profit, next 12 months</div><div class="v">${money(t.next12.profit)}</div><div class="n">${t.next12.revenue ? Math.round(t.next12.profit / t.next12.revenue * 100) + '% blended' : ''}${t.noMargin ? ` · ${t.noMargin} item${t.noMargin === 1 ? '' : 's'} without a margin not counted` : ''}</div></div>
      <div class="stat tap" data-go="timeline"><div class="k">${esc(t.fy.label)} works revenue</div><div class="v">${money(t.fy.revenue)}</div><div class="n">actuals to date + plan to 30 June${t.fy.target ? ` · ${Math.round(t.fy.revenue / t.fy.target * 100)}% of the ${kMoney(t.fy.target)} target` : ''}</div></div>
      <div class="stat tap ${t.unscheduled.count ? 'warnbox' : ''}" data-go="timeline"><div class="k">Signed, not scheduled</div><div class="v">${t.unscheduled.count} · ${money(t.unscheduled.value)}</div><div class="n">${t.unscheduled.count ? 'not in any month yet — give them months on the Timeline' : 'every signed job has months'}</div></div>
    </div>
    ${cf.pendingMonths.length ? `<div class="warnbox" style="margin-top:10px;font-size:12px;"><b>Actuals to confirm:</b> ${cf.pendingMonths.map(m => ymLabel(m, true)).join(', ')} — the figures for ${cf.pendingMonths.length === 1 ? 'that month use' : 'those months use'} the plan until confirmed. <a href="#" data-go="timeline">Open the Timeline</a></div>` : ''}
    <div class="cfstrip">${cf.months.map(m => `<div class="${m.month === cf.now ? 'now' : ''} ${m.month < cf.now ? 'past' : ''}"><div class="barv"><i style="height:${Math.round(m.revenue / max * 36)}px"></i></div><span class="ml">${ymLabel(m.month)}</span><b>${m.revenue ? kMoney(m.revenue) : '—'}</b><span class="pr">${m.profit ? kMoney(m.profit) : ''}</span></div>`).join('')}</div>`;
  el.querySelectorAll('[data-go]').forEach(x => x.addEventListener('click', e => { e.preventDefault(); state.tab = 'timeline'; route(); }));
}

async function timelineTab(v) {
  if (!state.tlMonths) state.tlMonths = 15;
  v.innerHTML = '<p class="muted">Loading…</p>';
  const T = await api('/timeline' + (state.tlArchived ? '?archived=1' : ''));
  if (!T || T.error) { v.innerHTML = `<div class="card"><h2>Timeline</h2><p class="muted">${esc((T && T.error) || 'Could not load.')}</p></div>`; return; }
  const t = T.tiles, now = T.now;
  const hideDone = !!state.tlHideDone;
  const items = T.items.filter(i => !(hideDone && i.finished && !i.parentId && !T.items.some(k => k.parentId === i.id && !k.finished)));
  const jobs = items.filter(i => !i.parentId);
  const share = b => b ? (b.actual != null ? b.actual : b.planned) : 0;
  const mcls = m => m < now ? 'past' : m === now ? 'now' : '';
  const srcPill = i => i.parentId ? '<span class="pill var">item</span>' : i.source === 'tool' ? `<span class="pill">signed in tool</span>${i.quoteStatus && i.quoteStatus !== 'accepted' ? ` <span class="pill uns">quote now ${esc(i.quoteStatus)}</span>` : ''}` : '<span class="pill man">added by hand</span>';
  const valTitle = i => i.valueSource === 'quote' ? 'From the signed quote — type to override' : i.valueSource === 'override' ? `Overrides the quote's ${money(i.quoteValue)} — clear to go back` : 'Entered by hand';
  const mgTitle = i => i.marginSource === 'costing' ? 'From the job\'s own costing — type to override' : i.marginSource === 'override' ? `Overrides the costing's ${i.quoteMargin}% — clear to go back` : i.marginSource === 'entered' ? 'Entered by hand' : 'No margin yet — profit is not counted until you enter one';
  const row = (i, n) => {
    const scheduled = Object.keys(i.blocks).length;
    const bad = scheduled && !i.finished && Math.abs(i.plan - 100) > 0.5;
    return `<tr class="${i.parentId ? 'kid' : 'job'} ${i.finished ? 'fin' : ''}" data-row="${i.id}">
      <td class="f f1 muted">${i.parentId ? '' : n}</td>
      <td class="f f2"><b>${i.parentId ? '↳ ' + esc(i.label) : esc(i.client || '—')}</b><small>${i.parentId ? '' : esc(i.quoteNumber || 'no quote no.') + ' · '}${srcPill(i)}${!scheduled && !i.finished ? ' <span class="pill uns">not scheduled</span>' : ''}</small>
        <span class="rowact">${!i.parentId ? `<button data-up="${i.id}" title="Move up">▲</button><button data-dn="${i.id}" title="Move down">▼</button><button data-additem="${i.id}" title="Add a variation or separate item under this job">+ item</button>` : ''}<button data-edit="${i.id}" title="Edit">Edit</button></span></td>
      <td class="f f3"><input data-val="${i.id}" value="${i.value != null ? '$' + Number(i.value).toLocaleString('en-AU') : ''}" placeholder="value" title="${esc(valTitle(i))}" class="${i.valueSource === 'quote' ? 'fromq' : ''}"></td>
      <td class="f f4 num" title="Sum of the actuals entered">${i.done}%</td>
      <td class="f f5"><input data-mg="${i.id}" value="${i.margin != null ? i.margin : ''}" placeholder="—" title="${esc(mgTitle(i))}" class="${i.marginSource === 'costing' ? 'fromq' : ''} ${i.margin == null && i.value ? 'need' : ''}">%</td>
      <td class="f f6 num ${bad ? 'bad' : ''}" title="Done + planned months still to come — should be 100%">${scheduled ? i.plan + '%' : '—'}</td>
      ${T.months.map(m => { const b = i.blocks[m];
        if (!b) return `<td class="m ${mcls(m)}" data-i="${i.id}" data-m="${m}"></td>`;
        const late = b.actual == null && m < now && b.planned > 0;
        const rev = i.value != null ? i.value * share(b) / 100 : null;
        return `<td class="m ${mcls(m)} has" data-i="${i.id}" data-m="${m}"><div class="blk ${b.actual != null ? 'act' : ''} ${late ? 'late' : ''} ${state.tlSel && state.tlSel.i === i.id && state.tlSel.m === m ? 'sel' : ''}" title="Planned ${b.planned}%${b.plannedLock ? ' (locked)' : ''}${b.actual != null ? ` · actual ${b.actual}%${b.actualLock ? ' (confirmed)' : ''}` : late ? ' · actual not entered' : ''}">
          <span class="pp">${b.actual != null ? `<s>${b.planned}</s> ${b.actual}%` : b.planned + '%'}${b.plannedLock ? '<i class="lk">P</i>' : ''}${b.actualLock ? '<i class="lk a">A</i>' : ''}</span><small>${rev != null ? kMoney(rev) : ''}</small></div></td>`; }).join('')}</tr>`;
  };
  let body = '', n = 0;
  jobs.forEach(j => { n++; body += row(j, n); items.filter(k => k.parentId === j.id).forEach(k => body += row(k, n)); });
  const per = T.perMonth; let cum = 0;
  const totRow = (cls, label, f) => `<tr class="tot ${cls}"><td class="f f1"></td><td class="f f2">${label}</td><td class="f f3"></td><td class="f f4"></td><td class="f f5"></td><td class="f f6"></td>${T.months.map(m => `<td class="m ${mcls(m)}">${f(m)}</td>`).join('')}</tr>`;
  const pend = T.pending;
  v.innerHTML = `
  ${pend.rows.length ? `<div class="card eom" id="eom"><h2>Month end — what was actually done</h2><div class="sub">For each job worked in ${pend.months.map(m => ymLabel(m, true)).join(' and ')}, enter the share of its works actually completed that month. It starts at the plan; change it where reality differed. Confirming locks each figure (unlock it on the grid if it needs correcting) and the unlocked months still to come re-share what is left.</div><div class="rule"></div>
    ${pend.months.map(m => `<div class="eomm"><b>${ymLabel(m, true)}</b><table class="feedtbl"><thead><tr><th>Job</th><th class="right">Planned</th><th class="right">Done before</th><th class="right">Actual this month</th></tr></thead><tbody>
      ${pend.rows.filter(r => r.month === m).map(r => `<tr><td>${esc(r.client)}${r.label ? ' · ' + esc(r.label) : ''} <span class="muted">${esc(r.quoteNumber || '')}</span></td><td class="right">${r.planned}%</td><td class="right">${r.done}%</td><td class="right"><input class="eomin" data-eom="${r.itemId}" data-month="${m}" value="${r.planned}" inputmode="decimal"> %</td></tr>`).join('')}
      </tbody></table><button class="btn btn-blue btn-sm" data-confirm="${m}">Confirm ${ymLabel(m, true)}</button></div>`).join('')}</div>` : ''}
  <div class="card"><h2>Timeline</h2><div class="sub">Every contracted job and when its works happen. Each month block holds a <b>planned</b> % and, once the month is done, an <b>actual</b> %. Revenue = value × actual (or planned, until the actual is in); profit = revenue × margin. Signed jobs arrive on their own; add older jobs and variations by hand. Admin only · ex GST.</div><div class="rule"></div>
    <div class="grid4 tl5">
      <div class="stat hero"><div class="k">Revenue, next 12 months</div><div class="v">${money(t.next12.revenue)}</div><div class="n">${t.peak && t.peak.revenue ? 'busiest ' + ymLabel(t.peak.month) + ' · ' + kMoney(t.peak.revenue) : 'nothing scheduled yet'}</div></div>
      <div class="stat profit"><div class="k">Profit, next 12 months</div><div class="v">${money(t.next12.profit)}</div><div class="n">${t.next12.revenue ? Math.round(t.next12.profit / t.next12.revenue * 100) + '% blended' : '—'}</div></div>
      <div class="stat"><div class="k">Works remaining</div><div class="v">${money(t.remaining)}</div><div class="n">value × (100% − done), all jobs</div></div>
      <div class="stat ${t.unscheduled.count ? 'warnbox' : ''}"><div class="k">Signed, not scheduled</div><div class="v">${t.unscheduled.count} · ${money(t.unscheduled.value)}</div><div class="n">give these months so they count</div></div>
      <div class="stat ${t.behind || t.noMargin || t.offPlan ? 'warnbox' : ''}"><div class="k">Needs attention</div><div class="v">${t.behind + t.noMargin + t.offPlan}</div><div class="n">${t.behind} awaiting actuals · ${t.noMargin} no margin · ${t.offPlan} plan ≠ 100%</div></div>
    </div>
    <div class="tlbar">
      <button class="btn btn-blue btn-sm" id="tlAdd">+ Add job</button>
      <button class="btn btn-ghost btn-sm" id="tlToday">Today</button>
      <div class="seg" id="tlRange">${[12, 15, 24].map(x => `<button data-n="${x}" class="${state.tlMonths === x ? 'on' : ''}">${x} months</button>`).join('')}</div>
      <label class="chk"><input type="checkbox" id="tlHide" ${hideDone ? 'checked' : ''}> Hide finished</label>
      <label class="chk"><input type="checkbox" id="tlArch" ${state.tlArchived ? 'checked' : ''}> Show archived</label>
      <span style="flex:1"></span>
      <span class="tlleg"><i class="b"></i>planned <i class="a"></i>actual <i class="l"></i>month passed, actual missing · <b>P</b>/<b>A</b> locked</span>
    </div>
    <div class="tledit" id="tlEdit"></div>
    <div class="tlwrap"><button class="tlnav l" id="tlPrev" aria-label="Earlier">‹</button><button class="tlnav r" id="tlNext" aria-label="Later">›</button>
      <div class="tlsc" id="tlSc"><table class="tl">
        <thead><tr><th class="f f1">#</th><th class="f f2">Client · quote</th><th class="f f3">Value</th><th class="f f4">Done</th><th class="f f5">Margin</th><th class="f f6">Plan</th>${T.months.map(m => `<th class="m ${mcls(m)}">${ymLabel(m)}</th>`).join('')}</tr></thead>
        <tbody>${body || `<tr><td class="f f2" colspan="6" style="padding:14px 8px;" class="muted">No jobs yet — signed quotes appear here on their own; add older jobs with "+ Add job".</td>${T.months.map(() => '<td class="m"></td>').join('')}</tr>`}
        ${totRow('rev', 'Works revenue', m => per[m] && per[m].revenue ? kMoney(per[m].revenue) : '<span class="muted">—</span>')}
        ${totRow('pro', 'Profit', m => per[m] && per[m].profit ? kMoney(per[m].profit) + (per[m].noMargin ? '<sup title="Some items this month have no margin">*</sup>' : '') : '<span class="muted">—</span>')}
        ${totRow('cum', 'Cumulative from now', m => { if (m < now) return ''; cum += per[m] ? per[m].revenue : 0; return cum ? kMoney(cum) : ''; })}
        </tbody></table></div></div>
    <div class="muted" style="font-size:11px;margin-top:6px;">Click an empty month to add a block (unlocked months share the job's remaining %). Click a block to set its planned and actual %. Value and margin from a signed quote are shown in grey — type to override, clear to go back. <b>Plan</b> = done + months still to come; red when it is not 100%.</div>
  </div>`;

  // --- column width: fit N months in the visible strip
  const sc = $('#tlSc');
  // Fixed table layout: every column's width is set, so nothing can soak up spare width.
  const fit = () => { const frozen = window.innerWidth <= 820 ? 414 : 464; const w = Math.max(54, Math.floor((sc.clientWidth - frozen) / state.tlMonths)); v.style.setProperty('--tlw', w + 'px'); const tb = sc.querySelector('table.tl'); if (tb) tb.style.width = (frozen + T.months.length * w) + 'px'; return w; };
  let colW = fit();
  const goNow = () => { const i = T.months.indexOf(now); sc.scrollLeft = Math.max(0, (i - 2) * colW); };
  if (state.tlScroll != null) sc.scrollLeft = state.tlScroll; else goNow();
  sc.addEventListener('scroll', () => { state.tlScroll = sc.scrollLeft; });
  $('#tlPrev').addEventListener('click', () => { sc.scrollBy({ left: -colW * 3, behavior: 'smooth' }); });
  $('#tlNext').addEventListener('click', () => { sc.scrollBy({ left: colW * 3, behavior: 'smooth' }); });
  $('#tlToday').addEventListener('click', () => { colW = fit(); goNow(); });
  $('#tlRange').querySelectorAll('button').forEach(b => b.addEventListener('click', () => { state.tlMonths = +b.dataset.n; $('#tlRange').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b)); colW = fit(); goNow(); }));
  $('#tlHide').addEventListener('change', e => { state.tlHideDone = e.target.checked; timelineTab(v); });
  $('#tlArch').addEventListener('change', e => { state.tlArchived = e.target.checked; timelineTab(v); });
  const reload = () => { state.pendingCheckedAt = 0; timelineTab(v); };
  const J = (url, method, body) => api(url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });

  // --- block editor
  const paintEdit = () => {
    const e = $('#tlEdit'); const sel = state.tlSel;
    const it = sel && T.items.find(x => x.id === sel.i); const b = it && it.blocks[sel.m];
    if (!b) { e.classList.remove('on'); e.innerHTML = ''; return; }
    const rev = x => it.value != null ? money(it.value * x / 100) : '—';
    e.classList.add('on');
    e.innerHTML = `<b>${esc(it.parentId ? it.label : it.client)} · ${ymLabel(sel.m, true)}</b>
      <span class="grp">Planned <input id="tePl" value="${b.planned}" inputmode="decimal">% <button id="tePlLk" class="${b.plannedLock ? 'on' : ''}" title="Locked: keeps this %. Unlocked: shares what is left evenly.">${b.plannedLock ? '🔒 locked' : 'unlocked'}</button><span class="muted">${rev(b.planned)}</span></span>
      <span class="grp">Actual <input id="teAc" value="${b.actual != null ? b.actual : ''}" placeholder="—" inputmode="decimal" ${b.actualLock ? 'disabled' : ''}>% <button id="teAcLk" class="${b.actualLock ? 'on' : ''}" title="Locked = confirmed for the month.">${b.actualLock ? '🔒 confirmed' : 'unlocked'}</button><span class="muted">${b.actual != null ? rev(b.actual) : sel.m < now ? 'not entered' : ''}</span></span>
      <span class="muted">${it.margin != null && it.value != null ? 'profit ' + money(it.value * share(b) / 100 * it.margin / 100) : it.margin == null ? 'no margin — profit not counted' : ''}</span>
      <span style="flex:1"></span><button id="teDel">Remove block</button><button id="teX">Close</button>`;
    const put = body => J(`/timeline/items/${it.id}/blocks/${sel.m}`, 'PUT', body).then(r => { if (r.error) toast(r.error); reload(); });
    $('#tePl').addEventListener('change', ev => put({ planned: ev.target.value }));
    $('#tePlLk').addEventListener('click', () => put({ plannedLock: !b.plannedLock }));
    $('#teAc').addEventListener('change', ev => put({ actual: ev.target.value }));
    $('#teAcLk').addEventListener('click', () => put({ actualLock: !b.actualLock }));
    $('#teDel').addEventListener('click', () => { state.tlSel = null; put({ remove: true }); });
    $('#teX').addEventListener('click', () => { state.tlSel = null; paintEdit(); v.querySelectorAll('.blk.sel').forEach(x => x.classList.remove('sel')); });
  };
  paintEdit();
  v.querySelectorAll('td.m[data-i]').forEach(td => td.addEventListener('click', async () => {
    const it = T.items.find(x => x.id === td.dataset.i), m = td.dataset.m;
    state.tlSel = { i: it.id, m };
    if (!it.blocks[m]) { const r = await J(`/timeline/items/${it.id}/blocks/${m}`, 'PUT', {}); if (r.error) return toast(r.error); return reload(); }
    v.querySelectorAll('.blk.sel').forEach(x => x.classList.remove('sel')); const bk = td.querySelector('.blk'); if (bk) bk.classList.add('sel');
    paintEdit();
  }));

  // --- row edits
  v.querySelectorAll('[data-val]').forEach(i => i.addEventListener('change', async () => { await J('/timeline/items/' + i.dataset.val, 'PUT', { value: i.value.replace(/[^0-9.]/g, '') }); reload(); }));
  v.querySelectorAll('[data-mg]').forEach(i => i.addEventListener('change', async () => { await J('/timeline/items/' + i.dataset.mg, 'PUT', { margin: i.value.replace(/[^0-9.\-]/g, '') }); reload(); }));
  const order = jobs.map(j => j.id);
  const move = async (id, d) => { const k = order.indexOf(id), to = k + d; if (to < 0 || to >= order.length) return; [order[k], order[to]] = [order[to], order[k]]; await J('/timeline/order', 'PUT', { ids: order }); reload(); };
  v.querySelectorAll('[data-up]').forEach(b => b.addEventListener('click', () => move(b.dataset.up, -1)));
  v.querySelectorAll('[data-dn]').forEach(b => b.addEventListener('click', () => move(b.dataset.dn, 1)));

  // --- dialogs
  const dialog = (title, fields, okLabel, onOk, extra) => {
    const bg = document.createElement('div'); bg.className = 'modal-bg';
    bg.innerHTML = `<div class="modal"><h2 style="margin:0 0 10px;">${esc(title)}</h2>
      <div class="grid2">${fields.map(f => `<div class="field" ${f.wide ? 'style="grid-column:1/-1"' : ''}><label>${esc(f.label)}</label>${f.type === 'textarea' ? `<textarea id="dl_${f.k}" rows="2">${esc(f.v || '')}</textarea>` : `<input id="dl_${f.k}" value="${esc(f.v != null ? f.v : '')}" placeholder="${esc(f.ph || '')}" ${f.ro ? 'readonly' : ''}>`}${f.help ? `<span class="muted" style="font-size:10px;">${esc(f.help)}</span>` : ''}</div>`).join('')}</div>
      <div style="display:flex;gap:8px;justify-content:space-between;margin-top:10px;">${extra || '<span></span>'}<div style="display:flex;gap:8px;"><button class="btn btn-ghost" id="dl_x">Cancel</button><button class="btn btn-blue" id="dl_ok">${esc(okLabel)}</button></div></div></div>`;
    document.body.appendChild(bg);
    $('#dl_x').addEventListener('click', () => bg.remove());
    $('#dl_ok').addEventListener('click', async () => { const o = {}; fields.forEach(f => o[f.k] = $('#dl_' + f.k).value); const r = await onOk(o); if (r && r.error) return toast(r.error); bg.remove(); reload(); });
    return bg;
  };
  $('#tlAdd').addEventListener('click', () => dialog('Add a job', [
    { k: 'client', label: 'Client', ph: 'e.g. Kaushik Ajmera' }, { k: 'quoteNumber', label: 'Quote number', ph: 'e.g. 1387' },
    { k: 'address', label: 'Site address', wide: true },
    { k: 'value', label: 'Contract value, ex GST ($)', ph: 'e.g. 66074' }, { k: 'margin', label: 'Gross margin (%)', ph: 'leave blank if unknown', help: 'Blank = no profit counted for this job until you enter it.' },
    { k: 'notes', label: 'Notes', type: 'textarea', wide: true }], 'Add job', o => J('/timeline/jobs', 'POST', { ...o, value: o.value.replace(/[^0-9.]/g, ''), margin: o.margin.replace(/[^0-9.\-]/g, '') })));
  v.querySelectorAll('[data-additem]').forEach(b => b.addEventListener('click', () => { const j = T.items.find(x => x.id === b.dataset.additem);
    dialog('Add an item under ' + (j.client || j.quoteNumber), [
      { k: 'label', label: 'Item', ph: 'e.g. Variation 1 — extra retaining wall', wide: true },
      { k: 'value', label: 'Value, ex GST ($)' }, { k: 'margin', label: 'Gross margin (%)', ph: 'leave blank if unknown' },
      { k: 'notes', label: 'Notes', type: 'textarea', wide: true }], 'Add item', o => J(`/timeline/jobs/${j.id}/items`, 'POST', { ...o, value: o.value.replace(/[^0-9.]/g, ''), margin: o.margin.replace(/[^0-9.\-]/g, '') })); }));
  v.querySelectorAll('[data-edit]').forEach(b => b.addEventListener('click', () => { const it = T.items.find(x => x.id === b.dataset.edit);
    const canDelete = it.parentId || it.source === 'manual';
    const fields = it.parentId
      ? [{ k: 'label', label: 'Item', v: it.label, wide: true }, { k: 'notes', label: 'Notes', type: 'textarea', v: it.notes, wide: true }]
      : [{ k: 'client', label: 'Client', v: it.client }, { k: 'quoteNumber', label: 'Quote number', v: it.quoteNumber, ro: it.source === 'tool' }, { k: 'address', label: 'Site address', v: it.address, wide: true }, { k: 'notes', label: 'Notes', type: 'textarea', v: it.notes, wide: true }];
    const bg = dialog('Edit ' + (it.parentId ? 'item' : 'job'), fields, 'Save', o => J('/timeline/items/' + it.id, 'PUT', o),
      `<div style="display:flex;gap:8px;">${canDelete ? '<button class="btn btn-danger" id="dl_del">Delete</button>' : ''}<button class="btn btn-ghost" id="dl_arch">${it.archived ? 'Unarchive' : 'Archive'}</button>${it.quoteId ? `<button class="btn btn-ghost" id="dl_q">Open quote</button>` : ''}</div>`);
    const del = bg.querySelector('#dl_del'); if (del) del.addEventListener('click', async () => {
      if (del.dataset.armed !== '1') { del.dataset.armed = '1'; del.textContent = 'Click again to delete'; return; }
      const r = await api('/timeline/items/' + it.id, { method: 'DELETE' }); if (r && r.error) return toast(r.error); bg.remove(); toast('Deleted'); reload(); });
    bg.querySelector('#dl_arch').addEventListener('click', async () => { await J('/timeline/items/' + it.id, 'PUT', { archived: !it.archived }); bg.remove(); toast(it.archived ? 'Back on the timeline' : 'Archived — tick "Show archived" to see it'); reload(); });
    const oq = bg.querySelector('#dl_q'); if (oq) oq.addEventListener('click', () => { bg.remove(); state.tab = 'quotes'; state.quoteId = it.quoteId; shell(); });
  }));

  // --- month end
  v.querySelectorAll('[data-confirm]').forEach(b => b.addEventListener('click', async () => {
    const m = b.dataset.confirm;
    const entries = [...v.querySelectorAll(`[data-eom][data-month="${m}"]`)].map(i => ({ itemId: i.dataset.eom, actual: i.value }));
    const r = await J('/timeline/confirm', 'POST', { month: m, entries });
    if (r.error) return toast(r.error);
    toast(`${ymLabel(m, true)} confirmed — ${r.confirmed} job${r.confirmed === 1 ? '' : 's'}`); reload();
  }));
  window.addEventListener('resize', () => { if ($('#tlSc')) colW = fit(); }, { once: true });
}

// ---------------- COSTING (Current + Forecast — moved here from Leads) ----------------
async function costingTab(v) {
  v.innerHTML = '<p class="muted">Loading…</p>';
  const [d, fc] = await Promise.all([api('/dashboard'), api('/dashboard/forecast')]);
  const tile = (key, label, value, note, hero) => `<div class="stat ${hero ? 'hero' : ''} tap" data-fig="${key}" role="button" tabindex="0"><div class="k">${label}</div><div class="v">${value}</div>${note ? `<div class="n">${note}</div>` : ''}</div>`;
  // Open enquiries tile needs the board's phase counts
  const board = await api('/leads/board');
  const open = (board.cards || []).length;
  const byPhase = {}; (board.cards || []).forEach(c => byPhase[c.phase] = (byPhase[c.phase] || 0) + 1);
  v.innerHTML = `<div id="costBody">
    <div class="card"><h2>Current</h2><div class="sub">All values exclude GST. Only the current revision of each quote is counted. Tap a tile to see exactly which quotes are in it.</div><div class="rule"></div>
      ${(() => {
        const isAdmin = USER && USER.role === 'admin';
        const m = (fc && !fc.error && fc.margin) || null;
        // Secured tiles: value left, margin on those jobs right (admin only).
        const secured = (key, label, value, count, margin, pct) => `<div class="stat hero tap" data-fig="${key}" role="button" tabindex="0"><div class="k">${label}</div><div class="pair"><div><div class="v">${money(value)}</div><div class="n">${count || 0} job${count === 1 ? '' : 's'}</div></div>${isAdmin ? `<div class="r"><div class="v">${money(margin || 0)}</div><div class="n">margin${pct != null ? ' · ' + Math.round(pct) + '%' : ''}</div></div>` : ''}</div></div>`;
        const trio = (a, b, c) => `<div class="trio">${[a, b, c].map(x => `<div><div class="v" style="${x.color ? 'color:' + x.color + ';' : ''}">${x.v}</div><div class="n">${x.n}</div></div>`).join('')}</div>`;
        const pc = x => x != null ? x + '%' : '—';
        const w = (fc && fc.window) || {};
        return `<div class="grid4">
        ${secured('wk', 'Secured — week', d.securedWeek, d.securedWeekCount, d.marginWeek, d.marginWeekPct)}
        ${secured('mo', 'Secured — month', d.securedMonth, d.securedMonthCount, d.marginMonth, d.marginMonthPct)}
        ${secured('fy', 'Secured — FY', d.securedFY, d.securedCountFY, d.marginFY, d.marginFYPct)}
        ${tile('open', 'Open enquiries', open, [1, 2, 3, 4].filter(p => byPhase[p]).map(p => `${byPhase[p]} step ${p}`).join(' · ') || 'none')}
      </div>
      <div class="grid4" style="margin-top:10px;">
        ${tile('built', 'Quotes built (30d)', d.builtMonth || 0, d.revisionsMonth > d.builtMonth ? `${d.revisionsMonth} revisions → ${d.builtMonth} jobs` : 'current revisions')}
        ${tile('quoted', 'Value quoted (30d)', money(d.quotedValueMonth), 'excl. GST · current revisions')}
        <div class="stat tap" data-fig="${fc && !fc.error ? 'fc_win' : 'win'}" role="button" tabindex="0"><div class="k">Win rate (FY) · decided jobs</div><div class="pair"><div><div class="v">${fc && fc.winValue != null ? fc.winValue : (d.winRateValue || 0)}%</div><div class="n">by value · ${money((fc && fc.wonValue) || 0)} of ${money((fc && fc.decidedValue) || 0)}</div></div><div class="r"><div class="v">${fc && fc.winCount != null ? fc.winCount : 0}%</div><div class="n">by count · ${fc && fc.wonCount != null ? fc.wonCount : 0} of ${fc && fc.decidedCount != null ? fc.decidedCount : 0}</div></div></div><div class="n" style="margin-top:4px;">won ÷ (won + lost) · open quotes are not counted as losses</div></div>
        ${tile('lost', 'Lost this FY', money(d.lostValueFY || 0), `${d.lostFY || 0} job${d.lostFY === 1 ? '' : 's'} · counted once each`)}
      </div>
      ${fc && !fc.error ? `<div class="grid4" style="margin-top:10px;">
        ${isAdmin ? `<div class="stat tap" data-fig="fc_margin" role="button" tabindex="0"><div class="k">Average margin</div>${trio(
          { v: pc(m.won.pct), n: `won jobs this FY · ${money(m.won.perJob)} a job`, color: m.won.pct != null ? (m.won.pct >= m.target ? 'var(--green)' : 'var(--red)') : '' },
          { v: pc(m.open.pct), n: `open quotes (${m.open.n} priced)` },
          { v: pc(m.built30.pct), n: 'quotes built, last 30 days' })}<div class="n" style="margin-top:6px;">Target ${m.target}% (${esc(m.targetTier || '')})${m.won.flagged && m.won.flagged.length ? ` · <span style="color:var(--amber);">${m.won.flagged.map(esc).join(', ')} left out — check the costing</span>` : ''}${[...m.open.excluded, ...m.built30.excluded].filter((x, i, a) => a.indexOf(x) === i).length ? ` · ${[...m.open.excluded, ...m.built30.excluded].filter((x, i, a) => a.indexOf(x) === i).join(', ')} not counted (no costing yet)` : ''}</div></div>` : ''}
        <div class="stat tap" data-fig="fc_conv" role="button" tabindex="0"><div class="k">Lead conversion</div>${trio(
          { v: `${fc.leadToQuote.fy}%`, n: `lead → quote (${fc.leadToQuote.fyQ} of ${fc.leadToQuote.fyN})` },
          { v: `${fc.leadToQuote.d30}%`, n: `last 30 d so far (${fc.leadToQuote.d30Q} of ${fc.leadToQuote.d30N})` },
          { v: `${fc.leadToWin.pct}%`, n: `lead → win (${fc.leadToWin.won} of ${fc.leadToWin.n})` })}<div class="n" style="margin-top:6px;">Measured on ${esc(fc.leadToQuote.basis || 'leads this FY')}, so new leads do not drag it down. ${fc.leadToWin.leadsPerWin ? `1 win ≈ ${fc.leadToWin.leadsPerWin} leads` : 'No wins from these leads yet'}${fc.winCount ? ` ≈ ${Math.round(100 / fc.winCount)} quotes` : ''}</div></div>
        <div class="stat tap" data-fig="fc_avgwon" role="button" tabindex="0"><div class="k">Average job</div><div class="pair"><div><div class="v">${money(fc.avgWon)}</div><div class="n">won, FY · ${fc.wonCount} job${fc.wonCount === 1 ? '' : 's'}</div></div><div class="r"><div class="v">${money(fc.avgQuote)}</div><div class="n">quoted, FY · ${fc.quotedCount}</div></div></div><div class="n" style="margin-top:4px;">${fc.wonCount ? (fc.avgWon > fc.avgQuote ? 'bigger jobs are winning' : 'smaller jobs are winning') : ''}</div></div>
        ${tile('fc_window', 'Decision window', w.wonMedian != null ? `${w.wonMedian} d → ${w.lostMedian != null ? w.lostMedian + ' d' : '—'}` : '—', w.wonMedian != null ? `median days from sending: won ${w.wonMedian} (max ${w.wonMax}) · lost ${w.lostMedian != null ? w.lostMedian : '—'} · ${w.wonN} won, ${w.lostN} lost on record` : 'no signed quotes on record yet')}
      </div>` : ''}`;
      })()}
    </div>

    <div class="card"><h2>Forecast</h2><div class="sub">What is in play and what today's rates say about the months ahead. Every figure is worked from the quotes and leads in the tool — tap a tile for the list behind it.</div><div class="rule"></div>
      ${(() => {
        if (!fc || fc.error) return `<p class="muted">Could not load the forecast${fc && fc.error ? ': ' + esc(fc.error) : ''}.</p>`;
        const k = n => '$' + Math.round((n || 0) / 1000).toLocaleString('en-AU') + 'k';
        const needed = fc.needed != null;
        const reasons = (fc.reasons || []).slice(0, 3); const maxR = Math.max(1, ...reasons.map(r => r.count));
        const isAdmin = USER && USER.role === 'admin';
        const P = fc.profit || {}; const mw = (fc.margin && fc.margin.won) || {}; const mo = (fc.margin && fc.margin.open) || {};
        const tpct = fc.target > 0 ? Math.round(fc.securedFY / fc.target * 100) : null;
        return `<div class="grid4">
          <div class="stat hero tap" data-fig="fc_target" role="button" tabindex="0"><div class="k">FY target</div><div class="v">${tpct != null ? tpct + '%' : '—'}</div>
            <div class="n">${money(fc.securedFY)} of ${isAdmin ? `<input class="tgt" id="fyTarget" value="${fc.target ? fc.target.toLocaleString('en-AU') : ''}" placeholder="set target" title="FY target, ex GST — saved when you leave the box">` : (fc.target ? money(fc.target) : 'no target set')} · ${fc.monthsLeft} months left</div>
            <div class="bar pacebar"><i style="width:${tpct != null ? Math.min(100, tpct) : 0}%"></i>${fc.pace ? `<u style="left:${Math.min(100, fc.pace.elapsedPct)}%" title="Where an even pace would put you today"></u>` : ''}</div>
            ${fc.pace ? `<div class="n">${fc.pace.elapsedPct}% of the year gone · ${fc.pace.gap >= 0 ? `<b>${k(fc.pace.gap)} ahead</b> of pace` : `<b>${k(-fc.pace.gap)} behind</b> pace`}</div>` : ''}</div>
          ${tile('fc_runrate', 'Run rate · secured, 90 d', `${k(fc.runRate)} / month`, `${money(fc.secured90)} in 90 d · if that repeats, FY ends ≈ <b>${money(fc.projected)}</b>`)}
          ${isAdmin ? `<div class="stat profit tap" data-fig="fc_profit" role="button" tabindex="0"><div class="k">Forecast profit, FY · after overheads</div><div class="pair"><div><div class="v">${P.atTargetNet != null ? k(P.atTargetNet) : '—'}</div><div class="n">${P.atTarget != null ? `at the ${k(fc.target)} target · ${mw.pct != null ? mw.pct + '%' : '—'} margin` : 'set a target'}</div></div><div class="r"><div class="v">${k(P.atOutlookNet)}</div><div class="n">at the outlook (${k(fc.outlook.likely)})</div></div></div>
            <div class="bar"><i style="width:${P.atTarget ? Math.min(100, Math.round(P.banked / P.atTarget * 100)) : 0}%"></i></div><div class="n">${money(P.banked)} gross banked · overheads ${P.overheads ? money(P.overheads) : 'not entered'}${P.flagged && P.flagged.length ? ` · ${P.flagged.length} costing to check` : ''}</div></div>` : ''}
          ${tile('fc_open', 'Quotes out, awaiting decision', `${fc.open.count} · ${money(fc.open.value)}`, `${fc.open.fresh.count} fresh (≤${fc.staleDays} d) ${money(fc.open.fresh.value)} · ${fc.open.stale.count} stale ${money(fc.open.stale.value)}${fc.open.unsent.count ? ` · ${fc.open.unsent.count} not sent ${money(fc.open.unsent.value)}` : ''}${fc.hold.count ? ` · ${fc.hold.count} on hold not counted` : ''}`)}
        </div>
        <div class="grid4" style="margin-top:10px;">
          ${tile('fc_needed', 'Needed from here', needed ? `${k(fc.needed)} / month` : '—', needed ? `after ${k(fc.expected.value)} expected from open quotes · ≈ ${fc.needWins != null ? fc.needWins.toFixed(1) : '—'} wins · ${fc.needQuotes != null ? Math.round(fc.needQuotes) : '—'} quotes · ${fc.needLeads != null ? Math.round(fc.needLeads) : '—'} leads a month${isAdmin && P.needed != null ? ` · <b>${k(P.needed)} gross profit</b> a month` : ''}` : 'set an FY target to see this')}
          <div class="stat tap" data-fig="fc_expected" role="button" tabindex="0"><div class="k">Expected to land</div><div class="pair"><div><div class="v">≈ ${k(fc.expected.value)} · ${fc.expected.jobs} job${fc.expected.jobs === 1 ? '' : 's'}</div><div class="n">each open quote × its own win chance, by job size and days waited</div></div>${isAdmin ? `<div class="r"><div class="v" style="color:var(--green);">≈ ${k(P.expected)}</div><div class="n">profit · ${mo.pct != null ? mo.pct + '%' : (mw.pct != null ? mw.pct + '%' : '—')}</div></div>` : ''}</div></div>
          <div class="stat tap ${fc.stale.count ? 'warnbox' : ''}" data-fig="fc_stale" role="button" tabindex="0"><div class="k">Stale — chase or close</div><div class="v">${fc.stale.count} · ${money(fc.stale.value)}</div><div class="n">${fc.stale.rows.slice(0, 2).map(r => `${esc(r.quoteNumber)} ${esc((r.client || '').split(' ')[0])}`).join(' · ') || `nothing older than ${fc.staleDays} days`}</div></div>
          <div class="stat tap" data-fig="fc_lost" role="button" tabindex="0"><div class="k">Why we lose (FY, ${fc.lostCount})</div><div class="reasons">${reasons.map((r, i) => `<div><div><span>${esc(r.reason)}</span><div class="bar"><i class="${i === 0 ? 'hot' : ''}" style="width:${Math.round(r.count / maxR * 100)}%"></i></div></div><b>${r.count}</b></div>`).join('') || '<span class="muted">nothing lost this FY</span>'}</div></div>
        </div>
        <div class="grid4" style="margin-top:10px;">
          <div class="stat tap span2" data-fig="fc_outlook" role="button" tabindex="0"><div class="k">FY outlook · from the pipeline and lead flow</div>
            <div class="pair"><div><div class="v">≈ ${k(fc.outlook.likely)}</div><div class="n">likely · range ${k(fc.outlook.low)} to ${k(fc.outlook.high)}</div></div>
              <div class="r"><div class="v" style="font-size:13px;">${fc.target > 0 ? Math.round(fc.outlook.likely / fc.target * 100) + '% of target' : ''}</div><div class="n">run rate says ${k(fc.projected)}</div></div></div>
            <div class="oparts">${[['Secured', fc.outlook.part.secured, 'var(--blue)'], ['Open quotes', fc.outlook.part.open, 'var(--s4)'], ['Enquiries in hand', fc.outlook.part.inHand, 'var(--s3)'], ['Enquiries to come', fc.outlook.part.toCome, 'var(--grey)']].map(x => `<i style="flex:${Math.max(1, x[1])};background:${x[2]};" title="${x[0]}: ${money(x[1])}"></i>`).join('')}</div>
            <div class="n">secured ${k(fc.outlook.part.secured)} · open quotes ${k(fc.outlook.part.open)} · ${fc.outlook.warmLeads} enquiries in hand ${k(fc.outlook.part.inHand)} · ${fc.outlook.leadRate} new leads a month ${k(fc.outlook.part.toCome)}</div></div>
          <div class="stat tap" data-fig="fc_hold" role="button" tabindex="0"><div class="k">On hold · future pipeline</div><div class="v">${fc.hold.count} · ${money(fc.hold.value)}</div>
            <div class="n">${fc.hold.count ? `next back ${fc.hold.next ? holdDate(new Date(fc.hold.next + "T00:00:00")) : ""} · not in open quotes or expected` : 'nothing on hold'}</div></div>
          <div class="stat tap" data-fig="fc_win" role="button" tabindex="0"><div class="k">Win rate by job size · ${fc.decidedAll} decided</div>
            <div class="bandrows">${(fc.bands || []).map(b => `<div><span>${esc(b.label)}</span><b>${b.n ? b.won + ' of ' + b.n : '—'}</b><em>${b.rate}%</em></div>`).join('')}</div></div>
        </div>
        <div class="legend" style="margin-top:10px;">Win rate = won ÷ (won + lost), counted per job, so a job with a later variation is one win. Expected = each open quote × its own win chance: how often jobs of that size were won, lowered for the days it has waited, both from your own decided jobs. A quote the client has opened counts as sent even if it was shared by link. FY outlook = secured + expected from open quotes + enquiries in hand and still to come at each lead source's own conversion; the range is wide while few jobs have been decided. Run rate = secured in the last 90 days ÷ 3. Needed = (target − secured − expected from open quotes) ÷ months left. Profit = gross margin less this FY's overheads from Projects. Jobs on hold are left out of open quotes, expected, stale and win rate.</div>`;
      })()}
    </div>
    ${USER && USER.role === 'admin' ? '<div class="card" id="cfCard"><h2>Forecast cashflow</h2><div class="sub">Works revenue and profit by month, straight from the Timeline: actuals where they have been entered, the plan everywhere else. Ex GST.</div><div class="rule"></div><div id="cfBody" class="muted">Loading…</div></div>' : ''}
  </div>`;
  if (USER && USER.role === 'admin') paintCashflow();
  $$('#costBody [data-fig]').forEach(el => { const go = () => openFigure(el.dataset.fig); el.addEventListener('click', go); el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } }); });
  // FY target: typed straight on the tile (admin), saved on blur.
  const tgt = $('#fyTarget'); if (tgt) {
    tgt.addEventListener('click', e => e.stopPropagation()); tgt.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Enter') tgt.blur(); });
    tgt.addEventListener('change', async () => { const v = String(tgt.value).replace(/[^0-9.]/g, ''); await api('/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fy_target: v }) }); toast(v ? 'FY target saved' : 'FY target cleared'); costingTab(v); });
  }

}

async function leadsSummary(v) {
  if (LEAD_DRAWER.body && v === LEAD_DRAWER.body) { closeLeadDrawer(); return leadsSummary($('#view')); }
  const [board, stageData, act, hotFeed] = await Promise.all([api('/leads/board'), api('/leads/stages'), api('/leads/link-activity?limit=40'), api('/leads/hot')]);
  if (!STAGE_PHASE) { STAGE_PHASE = {}; (stageData.stages || []).forEach(s => STAGE_PHASE[s.id] = s.phase); }
  const today = localYmd();
  const tile = (key, label, value, note, hero) => `<div class="stat ${hero ? 'hero' : ''} tap" data-fig="${key}" role="button" tabindex="0"><div class="k">${label}</div><div class="v">${value}</div>${note ? `<div class="n">${note}</div>` : ''}</div>`;
  setTimeout(() => { const ra = $('#relAlert'); if (ra) ra.addEventListener('click', () => { state.tab = 'jobs'; state.scrollY = 0; shell(); }); }, 0);
  setTimeout(() => { const la = $('#lockAlert'); if (la) la.addEventListener('click', () => { state.leadsSub = 'calendar'; state.leadPhase = null; leadsTab(v); }); }, 0);
  const open = board.cards.length;
  const byPhase = {}; board.cards.forEach(c => byPhase[c.phase] = (byPhase[c.phase] || 0) + 1);
  $('#leadBody').innerHTML = `
    <div class="card"><h2>Lead pipeline</h2><div class="sub">Drag a card to move it a step — it holds there until new evidence (a quote, drawings, a discovery call) moves it on. Each column scrolls, searches and sorts on its own. Won needs a signed quote or a PO, from the quote page.</div><div class="rule"></div>
      ${board.release && board.release.count ? `<button type="button" class="lockalert" id="relAlert"><b>Critical: ${board.release.count} job${board.release.count === 1 ? '' : 's'} not ready for site</b><span>${board.release.unreleased.length ? `Signed but not released: ${esc(board.release.unreleased.join(', '))}. ` : ''}${board.release.startRisk.length ? `Starting with no live site: ${esc(board.release.startRisk.join(', '))}.` : ''}</span><em>Open Projects ›</em></button>` : ''}
      ${board.lockin && board.lockin.due ? `<button type="button" class="lockalert" id="lockAlert"><b>Critical: lock in ${esc(board.lockin.label.split(' ')[0])}'s site visit times</b><span>${board.lockin.open} of ${board.lockin.total} client${board.lockin.total === 1 ? '' : 's'} still waiting on an arrival window for ${esc(board.lockin.label)}${board.lockin.isToday ? ', which is today' : ''}. Set the route and send them.</span><em>Open →</em></button>` : ''}
      ${(board.toClose || []).map(p => `<div class="closebar"><div><b>${esc(p.by ? p.by.quoteNumber : '')} is signed — close ${esc(p.quoteNumber)} as its predecessor?</b>
        <span>${esc(p.client || '')} · ${esc(p.quoteNumber)} (${p.value != null ? money(p.value) : '—'}) was replaced by ${esc(p.by ? p.by.quoteNumber : '')} (${p.by && p.by.value != null ? money(p.by.value) : '—'}, ${p.by ? methodWord(p.by.method) : ''} ${esc(p.by ? sydTime(p.by.signedAt) : '')}). Only ${esc(p.by ? p.by.quoteNumber : '')} counts as won. ${p.carry && (p.carry.po || p.carry.selections) ? 'Closing moves ' + [p.carry.po ? 'PO ' + esc(p.carry.po.number) : '', p.carry.selections ? p.carry.selections + ' selection' + (p.carry.selections === 1 ? '' : 's') : ''].filter(Boolean).join(' and ') + ' across.' : ''}</span></div>
        <div class="btns"><button class="btn btn-ghost btn-sm" data-cl-open="${p.id}">Open ${esc(p.quoteNumber)}</button>${isAdmin() ? `<button class="btn btn-blue btn-sm" data-cl-close="${p.id}">Close ${esc(p.quoteNumber)}</button>` : '<span class="muted" style="font-size:11px;">An admin closes it</span>'}</div></div>`).join('')}
      <div class="hstrip" id="hotStrip"></div>
      <div class="tstrip" id="todayStrip"></div>
      <div class="boardtools">
        <input type="search" id="boardSearch" placeholder="Search all columns — name, suburb, quote number" value="${esc(state.boardSearch || '')}">
        <label class="chk"><input type="checkbox" id="smallOnly" ${state.smallOnly ? 'checked' : ''}> Small projects only</label>
        <span class="muted" style="font-size:11px;margin-left:auto;">Drag a card to Future projects to put it on hold · onto the bar at the bottom for Lost or Not a fit</span>
      </div>
      <div class="board" id="board">${[1, 2, 3, 4, 5].map(p => `<div class="col" style="--sc:var(--s${p})" data-stage="${p}">
        <div class="h"><span class="t">${p} · ${esc((board.phases.find(x => x.id === p) || {}).label || '')}</span><span class="c"></span><span class="sum"></span>
          <button class="ic" data-csearch="${p}" title="Search this column">⌕</button><button class="ic" data-csort="${p}" title="Sort: next action · newest · oldest · value · A–Z">≡</button></div>
        <div class="csearch" hidden><input type="search" placeholder="Search step ${p}" data-cq="${p}"></div><div class="list"></div></div>`).join('')}
        <div class="col fut" style="--sc:var(--hold)" data-stage="hold">
          <div class="h"><span class="t">Future projects</span><span class="c"></span><span class="sum"></span></div><div class="list"></div></div></div>
    </div>

    <div class="card" id="estFunnelCard"><h2>Estimator emails, last 30 days</h2><div class="sub">Is the code email working? Sent → opened → code used → ballpark seen → Friday booked. Opens are indicative (Gmail and Apple Mail can hide or fake them); code used is the hard number.</div><div class="rule"></div><div id="estFunnel" class="muted">Loading…</div></div>
    <div class="card"><h2>Client link activity</h2><div class="sub">Every time a client opens their quote link, newest first. Reading time is time with the page in front of them. Tap a row for the full behaviour record.</div><div class="rule"></div>
      <div style="overflow-x:auto;"><table class="feedtbl"><thead><tr><th>When (Sydney)</th><th>Quote</th><th>Client</th><th>Device · place</th><th class="right">Reading</th><th>What they did</th><th>Signal</th></tr></thead><tbody>
      ${(act.rows || []).map(r => `<tr class="row" data-q="${esc(r.quoteId)}"><td class="muted" style="white-space:nowrap;">${esc(sydTime(r.when))}</td><td><b>${esc(r.quoteNumber)}</b></td><td>${esc(r.client || '')}</td><td class="muted">${esc(r.device)}${r.city ? ' · ' + esc(r.city) : ''}</td><td class="right" style="white-space:nowrap;">${esc(r.activeLabel)}</td><td style="font-size:11.5px;">${esc(r.summary)}</td><td><span class="signal sig-${r.signal}">${SIG_LABEL[r.signal] || r.signal}</span></td></tr>`).join('') || '<tr><td colspan="7" class="muted">No client opens recorded yet.</td></tr>'}
      </tbody></table></div></div>
    <div class="dropbar" id="dropbar"><div data-drop="lost">Not proceeding — lost</div><div data-drop="nofit">Not a fit</div><div data-drop="park">On hold until a date</div></div>`;
  api('/leads/estimator-funnel?days=30').then(f => {
    const el = document.getElementById('estFunnel'); if (!el) return;
    const pct = (a, b) => b ? Math.round(100 * a / b) + '%' : '–';
    const step = (label, n, of) => `<div class="stat"><div class="k">${label}</div><div class="v">${n}</div><div class="muted" style="font-size:10.5px;">${of != null ? pct(n, of) + ' of ' + (of === f.invited ? 'sent' : 'previous') : ''}</div></div>`;
    el.className = '';
    el.innerHTML = `<div class="grid4">${step('Code emails sent', f.invited)}${step('Opened', f.opened, f.invited)}${step('Code used', f.used, f.invited)}${step('Ballpark seen', f.ballpark, f.invited)}</div>
      <div class="grid4" style="margin-top:8px;">${step('Friday booked', f.booked, f.invited)}${step('Not a fit (their answer)', f.notFit, f.invited)}<div class="stat"><div class="k">Waiting to send</div><div class="v">${f.pending}</div><div class="muted" style="font-size:10.5px;">${f.cancelled} cancelled (contacted first)</div></div></div>
      ${f.invited && !f.opened ? '<div class="warnbox" style="margin-top:10px;"><b>No opens recorded.</b> Either nobody is opening the code email, or the pixel is not reaching the tool. Send yourself a test enquiry and open it on your phone: it should show as opened within a minute.</div>' : ''}`;
  }).catch(() => { const el = document.getElementById('estFunnel'); if (el) el.textContent = 'Could not load.'; });

  // ---- figures ----
  $$('[data-fig]').forEach(el => { const go = () => openFigure(el.dataset.fig); el.addEventListener('click', go); el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } }); });
  $$('#leadBody .feedtbl tr.row').forEach(r => r.addEventListener('click', () => openBehaviour(r.dataset.q)));

  // ---- Hot right now: hot first, then warm, latest activity first ----
  const paintHot = () => {
    const el = $('#hotStrip'); if (!el) return;
    if (!hotFeed || hotFeed.error) { el.hidden = true; return; }
    const hot = hotFeed.hot || [], warm = hotFeed.warm || [];
    const showWarm = state.hotWarm !== false;
    const agoOf = v => { if (!v) return ''; const ms = Date.now() - new Date(String(v).replace(' ', 'T') + 'Z').getTime(); const m = Math.round(ms / 6e4);
      if (m < 60) return `${Math.max(1, m)} min ago`; const h = Math.round(m / 60); if (h < 24) return `${h} h ago`; const d = Math.round(h / 24); return d === 1 ? 'yesterday' : `${d} d ago`; };
    const row = l => `<div class="hrow ${l.signal}" style="--sc:var(--s${l.phase || 1})">
      <div class="who" data-open="${l.id}">${esc(l.name || '—')}<small>${esc(l.suburb || '')}</small></div>
      <div class="q">${l.quoteNumber ? `<b>${esc(l.quoteNumber)}</b><small>${l.value != null && USER.role === 'admin' ? money(l.value) : ''}${l.revisionOf ? (l.value != null && USER.role === 'admin' ? ' · ' : '') + 'rev of ' + esc(l.revisionOf) : ''}</small>` : `<b>No quote yet</b><small>${l.estRange ? esc(l.estRange) : ''}</small>`}</div>
      <div class="st"><span class="pill">${l.phase || ''} · ${esc(l.stageLabel || '')}</span><small>${l.via === 'estimate' ? 'Estimator' : 'Quote link'}</small></div>
      <div class="why" title="${esc(l.why || '')}">${l.called ? `<em>✓ Called ${agoOf(l.called.at)}${l.called.by ? ' (' + esc(l.called.by) + ')' : ''}</em> · ` : ''}${l.visit && !/Site visit/.test(l.why || '') ? `<em>${esc(l.visit.text)}</em> · ` : ''}${esc(l.why || '')}</div>
      <div class="when">${l.lastAt ? `${agoOf(l.lastAt)}<small>${l.via === 'link' ? 'last opened' : 'last activity'}</small>` : `<span class="none">${l.via === 'link' ? 'not opened yet' : 'not started yet'}</span>`}</div>
      <div class="btns">${l.phone ? `<a class="btn-call ${l.called ? 'called' : ''}" href="tel:${esc(String(l.phone).replace(/\s+/g, ''))}" data-call="${l.id}" title="${esc(l.phone)} — dials and logs the call">${l.called ? '✓ Called' : '📞 Call'}</a>` : '<span class="muted" style="font-size:11px;">no number</span>'}${l.quoteId ? `<button data-q="${l.quoteId}">Quote</button><button data-bh="${l.quoteId}">Record</button>` : `<button data-open="${l.id}">Lead</button>`}</div></div>`;
    if (!hot.length && !warm.length) {
      el.innerHTML = `<div class="head"><span class="lbl">Hot right now</span><span class="cnt">nothing hot — ${board.cards.filter(c => c.quoteNumber).length} quote${board.cards.filter(c => c.quoteNumber).length === 1 ? '' : 's'} out, none opened in the last 48 h</span></div>`;
      el.classList.add('empty'); return;
    }
    el.classList.remove('empty');
    el.innerHTML = `<div class="head"><span class="lbl">Hot right now</span><span class="cnt"><b>${hot.length} hot</b> · ${warm.length} warm · latest activity first</span></div>
      <div class="rows">${hot.map(row).join('') || '<div class="muted" style="font-size:11.5px;">No hot leads at the moment.</div>'}</div>
      ${warm.length ? `<div class="sect">Warm <a id="hotWarmToggle">${showWarm ? 'hide' : 'show ' + warm.length}</a></div>${showWarm ? `<div class="rows">${warm.map(row).join('')}</div>` : ''}` : ''}
      <div class="more"><span>Call dials the number and logs "Called" on the lead. A lead drops off when its signal fades or once it is won, lost or parked.</span></div>`;
    const wt = $('#hotWarmToggle'); if (wt) wt.addEventListener('click', () => { state.hotWarm = state.hotWarm === false; paintHot(); });
    $$('#hotStrip [data-open]').forEach(x => x.addEventListener('click', () => openLeadDrawer(x.dataset.open)));
    $$('#hotStrip [data-q]').forEach(b => b.addEventListener('click', () => { state.tab = 'quotes'; state.quoteId = b.dataset.q; state.leadId = null; state.scrollY = 0; shell(); }));
    $$('#hotStrip [data-bh]').forEach(b => b.addEventListener('click', () => openBehaviour(b.dataset.bh)));
    $$('#hotStrip [data-call]').forEach(a => a.addEventListener('click', async () => {
      // Let the phone dial, then record it. The row repaints from the server so the
      // "Called 1 min ago (name)" stamp is the stored one, not a guess.
      const r = await api('/leads/' + a.dataset.call + '/message', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'call', note: 'Called from Hot leads' }) });
      if (r && !r.error) { toast('Call logged'); const fresh = await api('/leads/hot'); if (fresh && !fresh.error) { hotFeed.hot = fresh.hot; hotFeed.warm = fresh.warm; paintHot(); } }
    }));
  };
  paintHot();

  // ---- Today strip: overdue first, then due today ----
  const dueList = [...board.overdue, ...board.dueToday];
  const paintToday = () => {
    const showAll = !!state.todayAll;
    const rows = showAll ? dueList : dueList.slice(0, 6);
    const lateOf = l => { if (!l.due) return ''; const d = Math.round((new Date(today) - new Date(l.due)) / 864e5); return d > 0 ? `${d}d overdue` : 'Due today'; };
    $('#todayStrip').innerHTML = `<div class="head"><span class="lbl">Today</span><span class="cnt">${board.overdue.length ? `<b>${board.overdue.length} overdue</b>` : 'nothing overdue'} · ${board.dueToday.length} due today${board.thisWeek.length ? ` · ${board.thisWeek.length} more this week` : ''}</span></div>
      <div class="rows">${rows.map(l => `<div class="trow ${l.due && l.due < today ? 'over' : 'due'}"><div class="who" data-open="${l.id}">${esc(l.name || '—')}${l.suburb ? ` <span>· ${esc(l.suburb)}</span>` : ''}</div><div class="act">${esc(l.nextAction)}</div><div class="late">${lateOf(l)}</div><div class="btns"><button class="done" data-done="${l.id}" title="Mark this action done and move to the next">✓ Done</button><button data-snooze="${l.id}">+1 day</button></div></div>`).join('') || '<div class="muted" style="font-size:11.5px;">Nothing due today.</div>'}</div>
      ${dueList.length > 6 ? `<div class="more"><span>Showing ${rows.length} of ${dueList.length} due · <a id="todayMore">${showAll ? 'show fewer' : 'show all ' + dueList.length}</a></span><span>Sorted: most overdue first</span></div>` : ''}`;
    const tm = $('#todayMore'); if (tm) tm.addEventListener('click', () => { state.todayAll = !state.todayAll; paintToday(); });
    $$('[data-done]').forEach(b => b.addEventListener('click', async () => { const r = await api('/leads/' + b.dataset.done + '/done', { method: 'POST' }); toast(r.error || ('Done — next: ' + (r.nextAction || 'review'))); leadsSummary(v); }));
    $$('[data-snooze]').forEach(b => b.addEventListener('click', async () => { await api('/leads/' + b.dataset.snooze + '/snooze', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ days: 1 }) }); toast('Moved to tomorrow'); leadsSummary(v); }));
    $$('#todayStrip [data-open]').forEach(s => s.addEventListener('click', () => openLeadDrawer(s.dataset.open)));
  };
  paintToday();

  // ---- the board ----
  const SORTS = ['next', 'newest', 'oldest', 'value', 'az'];
  state.colSort = state.colSort || {}; state.colQ = state.colQ || {};
  const cards = board.cards.map(c => ({ ...c, kind: 'lead' })).concat(board.won.map(w => ({ ...w, kind: 'won' })));
  const dueLabel = c => { if (c.phase === 5) return ''; if (!c.due) return '<span class="d">no date</span>'; const diff = Math.round((new Date(c.due) - new Date(today)) / 864e5);
    return diff < 0 ? `<span class="d over">${-diff}d overdue</span>` : diff === 0 ? '<span class="d today">today</span>' : `<span class="d">in ${diff}d</span>`; };
  const cardHtml = c => `<div class="lead ${c.toClose ? 'toclose' : ''}" draggable="${c.kind === 'lead' ? 'true' : 'false'}" data-id="${esc(c.id || '')}" data-q="${esc(c.quoteId || '')}" data-kind="${c.kind}">
      <div class="nm"><span>${esc(c.name || '—')}${c.small ? ' <span class="chip" style="background:var(--warn-soft);color:var(--warn-ink);">small</span>' : ''}${c.overridden ? ' <span class="chip" title="Moved here by hand — holds until new evidence">pinned</span>' : ''}</span>${c.value != null ? `<span class="val">${money(c.value)}</span>` : c.toClose && c.wasValue != null ? `<span class="val was" title="Counts for nothing — ${esc(c.replacedBy || 'a later revision')} is the won job">${money(c.wasValue)}</span>` : ''}</div>
      <div class="where">${esc(c.suburb || '')}${c.quoteNumber ? ' · quote ' + esc(c.quoteNumber) : ''}${c.ref ? ` · <span class="cref">${esc(c.ref)}</span>` : ''}</div>
      ${c.repeats ? `<div class="crep" title="This client has sent ${c.repeats + 1} enquiries. The later ones were added to this card instead of making a second one. See the notes and history.">↻ Enquired again${c.lastRepeat ? ' ' + new Date(String(c.lastRepeat).replace(' ', 'T') + 'Z').toLocaleDateString('en-AU', { timeZone: 'Australia/Sydney', day: 'numeric', month: 'short' }) : ''}${c.repeats > 1 ? ' · ' + (c.repeats + 1) + ' in total' : ''}</div>` : ''}
      <div class="next">${dueLabel(c)}<span>${esc(c.nextAction || '')}</span></div>
      <div class="chips">${c.source ? `<span class="chip src">${esc(c.source)}</span>` : ''}${c.link ? sigChip(c.link.signal, c.link.why, `data-bh="${esc(c.quoteId)}"`) : ''}${c.est ? estChip(c.est) : ''}${c.files ? `<span class="chip filechip" title="${c.files} photo${c.files === 1 ? '' : 's'} or file${c.files === 1 ? '' : 's'} on this lead">📎 ${c.files}</span>` : ''}${c.revOfWon ? `<span class="chip revchip" title="${esc(c.revOfWon)} is signed and stays the won job. This revision counts for nothing until the client signs it.">revision of won ${esc(c.revOfWon)} · not signed</span>` : ''}${c.toClose ? `<span class="chip closechip">superseded · to close</span>` : c.kind === 'won' ? `<span class="chip won">won · ${c.wonMethod === 'manual' ? (c.wonHow === 'po' ? 'PO' : c.wonHow === 'contract' ? 'contract' : 'email') : 'e-signed'}</span>` : ''}${c.pendingRev ? `<span class="chip revchip" title="Revision ${esc(c.pendingRev)} is with the client. This signed quote stays the job until they sign it.">rev ${esc(c.pendingRev)} out · not signed</span>` : ''}</div></div>`;
  const paint = () => {
    const term = (state.boardSearch || '').toLowerCase(), small = !!state.smallOnly;
    [1, 2, 3, 4, 5].forEach(p => {
      const col = $(`.col[data-stage="${p}"]`); const cq = (state.colQ[p] || '').toLowerCase();
      let rows = cards.filter(c => c.phase === p && (!small || c.small || c.kind === 'won') && (!term || `${c.name} ${c.suburb} ${c.quoteNumber || ''}`.toLowerCase().includes(term)) && (!cq || `${c.name} ${c.suburb} ${c.quoteNumber || ''}`.toLowerCase().includes(cq)));
      const srt = state.colSort[p] || 'next';
      rows.sort((a, b) => srt === 'newest' ? String(b.createdAt || b.acceptedAt || '').localeCompare(String(a.createdAt || a.acceptedAt || '')) : srt === 'oldest' ? String(a.createdAt || a.acceptedAt || '').localeCompare(String(b.createdAt || b.acceptedAt || ''))
        : srt === 'value' ? (b.value || 0) - (a.value || 0) : srt === 'az' ? String(a.name || '').localeCompare(String(b.name || '')) : String(a.due || '9999').localeCompare(String(b.due || '9999')));
      $('.list', col).innerHTML = rows.map(cardHtml).join('') || '<div class="muted" style="font-size:11.5px;padding:8px;">Nothing here</div>';
      const total = cards.filter(c => c.phase === p).length;
      $('.c', col).textContent = rows.length === total ? total : `${rows.length}/${total}`;
      const sum = rows.reduce((a, c) => a + (c.value || 0), 0); $('.sum', col).textContent = sum ? money(sum) : '';
      $(`[data-csort="${p}"]`).classList.toggle('on', srt !== 'next'); $(`[data-csort="${p}"]`).title = 'Sort: ' + { next: 'next action soonest', newest: 'newest first', oldest: 'oldest first', value: 'highest value', az: 'A–Z' }[srt];
    });
    // Future projects: jobs on hold, soonest back first.
    const held = board.held || [], fut = $('.col.fut');
    const hrows = held.filter(h => !term || `${h.name} ${h.suburb} ${h.quoteNumber || ''}`.toLowerCase().includes(term));
    $('.list', fut).innerHTML = hrows.map(h => `<div class="lead heldcard ${h.soon ? 'soon' : ''}" draggable="${h.id ? 'true' : 'false'}" data-kind="held" data-hold="${esc(h.id || '')}" data-id="${esc(h.leadId || '')}" data-q="${esc(h.quoteId || '')}">
        <div class="nm"><span>${esc(h.name || '—')}</span>${h.value != null ? `<span class="val">${money(h.value)}</span>` : ''}</div>
        <div class="where">${esc(h.suburb || '')}${h.quoteNumber ? ' · quote ' + esc(h.quoteNumber) : ''}${h.stageLabel ? ' · was at ' + esc(h.stageLabel) : ''}</div>
        ${h.reason ? `<div class="where">${esc(h.reason)}</div>` : ''}
        <div class="chips">${h.noDate ? '<span class="chip" style="background:var(--warn-soft);color:var(--warn-ink);">no date — set one</span>' : `<span class="chip ${h.soon ? 'soonchip' : ''}">${h.soon ? 'back in ' + h.daysLeft + ' day' + (h.daysLeft === 1 ? '' : 's') : 'back ' + esc(h.untilLabel)}</span>`}${h.checkin ? '<span class="chip">check-ins on</span>' : ''}</div></div>`).join('')
      || '<div class="muted" style="font-size:11.5px;padding:8px;">Nothing on hold. Drag a card here to put it away until a date.</div>';
    $('.c', fut).textContent = held.length; const hsum = held.reduce((a, h) => a + (h.value || 0), 0); $('.sum', fut).textContent = hsum ? money(hsum) : '';
    $$('#board .heldcard').forEach(el => {
      const h = held.find(x => (x.id || '') === el.dataset.hold && (x.leadId || '') === el.dataset.id);
      el.addEventListener('click', () => { if (h.leadId) openLeadDrawer(h.leadId); else { state.tab = 'quotes'; state.quoteId = h.quoteId; state.scrollY = 0; shell(); } });
      el.addEventListener('dragstart', e => { dragHold = h; el.classList.add('drag'); e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', h.id); } catch (x) {} });
      el.addEventListener('dragend', () => { el.classList.remove('drag'); dragHold = null; $$('.col.over').forEach(x => x.classList.remove('over')); });
    });
    $$('#board .lead:not(.heldcard)').forEach(el => {
      el.addEventListener('click', e => { if (e.target.closest('[data-bh]')) return; if (el.dataset.kind === 'won') { state.tab = 'quotes'; state.quoteId = el.dataset.q; state.leadId = null; state.scrollY = 0; shell(); } else { openLeadDrawer(el.dataset.id); } });
      if (el.dataset.kind !== 'lead') return;
      el.addEventListener('dragstart', e => { dragId = el.dataset.id; el.classList.add('drag'); $('#dropbar').classList.add('on'); e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', dragId); } catch (x) {} });
      el.addEventListener('dragend', () => { el.classList.remove('drag'); $('#dropbar').classList.remove('on'); $$('.col.over, .dropbar div.over').forEach(x => x.classList.remove('over')); });
    });
    $$('#board [data-bh]').forEach(ch => ch.addEventListener('click', e => { e.stopPropagation(); openBehaviour(ch.dataset.bh); }));
  };
  let dragId = null, dragHold = null;
  const holdCard = c => holdDialog({ leadId: c.id, name: c.name, sub: [c.suburb, c.quoteNumber ? 'quote ' + c.quoteNumber : ''].filter(Boolean).join(' · ') }, () => leadsSummary(v));
  $$('.col').forEach(col => {
    col.addEventListener('dragover', e => { e.preventDefault(); col.classList.add('over'); });
    col.addEventListener('dragleave', () => col.classList.remove('over'));
    col.addEventListener('drop', async e => { e.preventDefault(); col.classList.remove('over');
      // Into Future projects: ask for the date. Out of it: the job comes back to its step.
      if (col.dataset.stage === 'hold') { const c0 = cards.find(x => x.id === dragId && x.kind === 'lead'); if (c0 && !dragHold) holdCard(c0); return; }
      if (dragHold) { const h = dragHold; dragHold = null; return holdWake(h.id, h.name, () => leadsSummary(v)); }
      const to = +col.dataset.stage; const c = cards.find(x => x.id === dragId && x.kind === 'lead'); if (!c || c.phase === to) return;
      const r = await api('/leads/' + c.id + '/step', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ step: to }) });
      toast(r.error || `${c.name} moved to step ${to}`); if (!r.error) leadsSummary(v); });
  });
  $$('.dropbar div').forEach(z => {
    z.addEventListener('dragover', e => { e.preventDefault(); z.classList.add('over'); }); z.addEventListener('dragleave', () => z.classList.remove('over'));
    z.addEventListener('drop', async e => { e.preventDefault(); const c = cards.find(x => x.id === dragId && x.kind === 'lead'); if (!c) return;
      const o = z.dataset.drop;
      if (o === 'park') return holdCard(c);
      const r = o === 'park' ? await api('/leads/' + c.id + '/park', { method: 'POST' }) : await api('/leads/' + c.id + '/outcome', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ outcome: o }) });
      toast(r.error || r.message || (o === 'park' ? `${c.name} parked` : o === 'nofit' ? `${c.name} marked not a fit — open the lead to send the email` : `${c.name} marked lost`)); leadsSummary(v); });
  });
  $$('[data-cl-open]').forEach(b => b.addEventListener('click', () => { state.tab = 'quotes'; state.quoteId = b.dataset.clOpen; state.leadId = null; state.scrollY = 0; shell(); }));
  $$('[data-cl-close]').forEach(b => b.addEventListener('click', () => { const p = (board.toClose || []).find(x => x.id === b.dataset.clClose); if (p) closePredecessor(p, () => leadsSummary(v)); }));
  $('#boardSearch').addEventListener('input', e => { state.boardSearch = e.target.value; paint(); });
  $('#smallOnly').addEventListener('change', e => { state.smallOnly = e.target.checked; paint(); });
  $$('[data-csearch]').forEach(b => b.addEventListener('click', () => { const box = $(`.col[data-stage="${b.dataset.csearch}"] .csearch`); box.hidden = !box.hidden; if (!box.hidden) $('input', box).focus(); }));
  $$('[data-cq]').forEach(i => i.addEventListener('input', () => { state.colQ[i.dataset.cq] = i.value; paint(); }));
  $$('[data-csort]').forEach(b => b.addEventListener('click', () => { const p = b.dataset.csort; const cur = state.colSort[p] || 'next'; state.colSort[p] = SORTS[(SORTS.indexOf(cur) + 1) % SORTS.length]; paint(); toast('Sorted by ' + { next: 'next action', newest: 'newest', oldest: 'oldest', value: 'value', az: 'name' }[state.colSort[p]]); }));
  paint();
}

// ---------- TAB 2 · ENQUIRIES: what needs doing, then everything ----------
async function leadsEnquiries(v) {
  const [board, data, stageData] = await Promise.all([api('/leads/board'), api('/leads'), api('/leads/stages')]);
  if (!STAGE_PHASE) { STAGE_PHASE = {}; (stageData.stages || []).forEach(s => STAGE_PHASE[s.id] = s.phase); }
  const rows = data.leads || [];
  const today = localYmd();
  const line = (l, cls) => `<div class="today ${cls} ${l.phase === 4 ? 'q' : ''}">
      <div><b>${esc(l.name || '—')}</b>${l.smallProject ? ' <span class="tag" style="background:var(--warn-soft);color:var(--warn-ink);">SMALL PROJECT</span>' : ''}${l.suburb ? ' — ' + esc(l.suburb) : ''}${l.jobType ? ' · ' + esc(l.jobType) : ''}
        <br><span class="muted" style="font-size:11px;">Step ${l.phase} · ${esc(l.stageLabel)} · <b>${esc(l.nextAction)}</b>${l.due ? ' · due ' + esc(l.due) : ''}${l.quoteNumber ? ' · quote ' + esc(l.quoteNumber) : ''}</span></div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        <button class="btn btn-ghost btn-sm" data-snooze="${l.id}">😴 Snooze 3 days</button>
        <button class="btn btn-blue btn-sm" data-lopen="${l.id}">Open</button></div></div>`;
  $('#leadBody').innerHTML = `
    <div class="card"><h2>What needs doing</h2>
      <div class="sub">Clear this list and every enquiry has been chased properly today — including quotes waiting on an answer.</div>
      <div class="rule"></div>
      <div class="grid3" style="margin-bottom:12px;">
        <div class="stat" style="border-left:4px solid var(--red);"><div class="k">Overdue</div><div class="v" style="color:var(--red);">${board.overdue.length}</div></div>
        <div class="stat" style="border-left:4px solid #B5761E;"><div class="k">Due today</div><div class="v" style="color:var(--warn-ink);">${board.dueToday.length}</div></div>
        <div class="stat" style="border-left:4px solid var(--green);"><div class="k">This week</div><div class="v" style="color:var(--green);">${board.thisWeek.length}</div></div>
      </div>
      ${board.overdue.length ? `<div class="wl">Overdue</div>${board.overdue.map(l => line(l, '')).join('')}` : ''}
      ${board.dueToday.length ? `<div class="wl" style="color:var(--warn-ink);">Due today</div>${board.dueToday.map(l => line(l, 'soon')).join('')}` : ''}
      ${board.thisWeek.length ? `<div class="wl" style="color:var(--green);">Coming up this week</div>${board.thisWeek.map(l => line(l, 'ok')).join('')}` : ''}
      ${board.undated.length ? `<div class="wl" style="color:var(--grey);">No follow-up set</div>${board.undated.map(l => line(l, 'ok')).join('')}` : ''}
      ${!board.overdue.length && !board.dueToday.length && !board.thisWeek.length && !board.undated.length ? '<p class="muted">Nothing due. Every enquiry is up to date.</p>' : ''}
    </div>

    <div class="card"><h2>All enquiries</h2><div class="rule"></div>
      <label style="font-size:11.5px;display:flex;align-items:center;gap:7px;margin-bottom:9px;">
        <input type="checkbox" id="hideClosed" ${state.hideClosed !== false ? 'checked' : ''} style="width:auto;">
        Hide closed and lost enquiries <span class="muted" id="hiddenCount"></span></label>
      <label style="font-size:11.5px;display:flex;align-items:center;gap:7px;margin-bottom:9px;">Small projects
        <select id="smallFilter" style="width:auto;min-height:0;padding:4px 8px;font-size:11.5px;">
          <option value="all" ${(state.smallFilter || 'all') === 'all' ? 'selected' : ''}>Show all</option>
          <option value="only" ${state.smallFilter === 'only' ? 'selected' : ''}>Small projects only</option>
          <option value="hide" ${state.smallFilter === 'hide' ? 'selected' : ''}>Hide small projects</option></select></label>
      <div id="allTable"></div></div>`;

  const paint = () => {
    const hide = state.hideClosed !== false;
    const closed = rows.filter(r => ['Won', 'Lost'].includes(r.status));
    const sf = state.smallFilter || 'all';
    const shown = (hide ? rows.filter(r => !['Won', 'Lost'].includes(r.status)) : rows)
      .filter(r => sf === 'all' || (sf === 'only' ? r.smallProject : !r.smallProject));
    $('#hiddenCount').textContent = hide && closed.length ? `(${closed.length} hidden)` : '';
    $('#allTable').innerHTML = shown.length ? `<div id="bulkBar" style="display:none;margin-bottom:8px;">
        <button class="btn btn-danger btn-sm" id="bulkDel">Delete selected (<span id="bulkN">0</span>)</button>
        <span class="muted" style="font-size:11px;margin-left:8px;">Enquiries with a quote attached are protected and will be skipped.</span>
      </div><table class="resp"><thead><tr><th style="width:26px;"><input type="checkbox" id="selAll" style="width:auto;" title="Select all shown"></th><th>Name</th><th>Contact</th><th>Site</th><th>Step</th><th>Next</th><th>Quote</th><th></th></tr></thead><tbody>
      ${shown.map(l => { const ph = STAGE_PHASE[l.stage] || 1; return `<tr${['Won', 'Lost'].includes(l.status) ? ' style="opacity:.55;"' : ''}>
        <td><input type="checkbox" class="selLead" data-sel="${l.id}" style="width:auto;"></td>
        <td data-l="Name"><b>${esc(l.name || '—')}</b>${l.smallProject ? ` <span class="tag" style="background:var(--warn-soft);color:var(--warn-ink);">SMALL PROJECT</span>` : ''}${l.jobType ? `<br><span class="muted" style="font-size:10.5px;">${esc(l.jobType)}</span>` : ''}</td>
        <td data-l="Contact">${l.phone ? `<a href="${telHref(l.phone)}" style="color:inherit;">${esc(l.phone)}</a>` : ''}${l.email ? '<br><span class="muted" style="font-size:10.5px;">' + esc(l.email) + '</span>' : ''}</td>
        <td data-l="Site">${esc(l.suburb || l.address || '')}</td>
        <td data-l="Step"><span class="tag stepTag s${ph}">STEP ${ph}</span>${['Won', 'Lost'].includes(l.status) ? `<br><span class="muted" style="font-size:10px;">${esc(l.status)}</span>` : ''}</td>
        <td data-l="Next">${l.followupOverdue ? '<span class="tag age-flag">overdue</span> ' : ''}${esc(l.nextFollowup || '—')}${l.msgCount ? `<br><span class="muted" style="font-size:10px;">${l.msgCount} msg</span>` : ''}</td>
        <td data-l="Quote">${l.quoteNumber ? esc(l.quoteNumber) : (l.quoteMissing ? '<span class="tag age-flag" title="The quote linked to this enquiry no longer exists">quote missing</span>' : '<span class="muted">—</span>')}</td>
        <td class="right"><button class="btn btn-ghost btn-sm" data-lopen2="${l.id}">Open</button>${l.status === 'Lost' ? ` <button class="btn btn-ghost btn-sm" data-lreopen="${l.id}" title="Back to the step it had reached, follow-up due today">Reopen</button>` : ''} <button class="btn btn-danger btn-sm" data-ld="${l.id}">✕</button></td></tr>`; }).join('')}
      </tbody></table>` : '<p class="muted">No open enquiries.</p>';
    // Multi-select. The bar only appears once something is ticked, so the table stays
    // clean for everyday use.
    const syncBulk = () => {
      const picked = v.querySelectorAll('.selLead:checked').length;
      const bar = $('#bulkBar'); if (!bar) return;
      bar.style.display = picked ? 'block' : 'none';
      const n = $('#bulkN'); if (n) n.textContent = picked;
    };
    v.querySelectorAll('[data-lreopen]').forEach(b => b.addEventListener('click', async () => {
      b.disabled = true;
      const r = await api(`/leads/${b.dataset.lreopen}/reopen`, { method: 'POST' });
      if (r.error) { b.disabled = false; return toast(r.error); }
      toast(`Reopened — back at "${r.label}"`); leadsTab($('#view'));
    }));
    v.querySelectorAll('.selLead').forEach(c => c.addEventListener('change', syncBulk));
    const selAll = $('#selAll');
    if (selAll) selAll.addEventListener('change', () => {
      v.querySelectorAll('.selLead').forEach(c => { c.checked = selAll.checked; }); syncBulk();
    });
    const bulkBtn = $('#bulkDel');
    if (bulkBtn) bulkBtn.addEventListener('click', async () => {
      const ids = [...v.querySelectorAll('.selLead:checked')].map(c => c.dataset.sel);
      if (!ids.length) return;
      if (!confirm(`Delete ${ids.length} enquir${ids.length === 1 ? 'y' : 'ies'}? Enquiries with a quote are skipped automatically. This cannot be undone.`)) return;
      const r = await api('/leads/bulk-delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) });
      toast(`Deleted ${r.deleted}` + (r.skipped && r.skipped.length ? ` — kept ${r.skipped.length} with quotes` : ''));
      leadsEnquiries(v);
    });
    v.querySelectorAll('[data-lopen2]').forEach(b => b.addEventListener('click', () => openLeadDrawer(b.dataset.lopen2)));
    v.querySelectorAll('[data-ld]').forEach(b => b.addEventListener('click', async () => {
      if (confirm('Delete this enquiry?')) { await api('/leads/' + b.dataset.ld, { method: 'DELETE' }); leadsEnquiries(v); } }));
  };
  $('#hideClosed').addEventListener('change', e => { state.hideClosed = e.target.checked; paint(); });
  $('#smallFilter').addEventListener('change', e => { state.smallFilter = e.target.value; paint(); });
  paint();
  v.querySelectorAll('[data-lopen]').forEach(b => b.addEventListener('click', () => openLeadDrawer(b.dataset.lopen)));
  v.querySelectorAll('[data-snooze]').forEach(b => b.addEventListener('click', async () => {
    const r = await api(`/leads/${b.dataset.snooze}/snooze`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ days: 3 }) });
    toast('Snoozed until ' + r.until); leadsEnquiries(v);
  }));
}

// ---------- TAB 3 · CALENDAR ----------
async function leadsCalendar(v) {
  const base = state.calMonth ? new Date(state.calMonth + '-01T00:00:00') : new Date();
  const y = base.getFullYear(), m = base.getMonth();
  const from = localYmd(new Date(y, m, 1));
  const to = localYmd(new Date(y, m + 1, 1));
  const [cal, bookable] = await Promise.all([api(`/leads/calendar?from=${from}&to=${to}`), api('/leads/calendar/bookable')]);
  const byDay = {}; (cal.visits || []).forEach(x => { (byDay[x.date] = byDay[x.date] || []).push(x); });
  const monthName = new Date(y, m, 1).toLocaleDateString('en-AU', { month: 'long', year: 'numeric' });
  const firstDow = (new Date(y, m, 1).getDay() + 6) % 7;          // Monday first
  const daysIn = new Date(y, m + 1, 0).getDate();
  const todayIso = localYmd();

  let cells = '';
  for (let i = 0; i < firstDow; i++) cells += '<div class="calday out"></div>';
  for (let d = 1; d <= daysIn; d++) {
    const iso = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const dow = new Date(y, m, d).getDay();
    const evs = byDay[iso] || [];
    cells += `<div class="calday ${dow === 5 ? 'fri' : ''} ${iso === todayIso ? 'today' : ''}" data-day="${iso}">
      <div class="caldn">${d}</div>
      ${evs.map(e => `<div class="ev ${e.status === 'done' ? 'done' : ''}" data-visit="${e.id}" title="${esc(e.name || '')}">
        <b>${esc((e.name || '').split(' ')[0])}</b> <span class="evw ${e.locked ? (e.sentAt ? 'sent' : 'set') : ''}">${e.locked ? esc(e.from) : e.pref ? esc(e.pref) + ' pref' : 'any time'}</span><br><span class="muted">${esc(e.suburb || '')}</span></div>`).join('')}
      ${dow === 5 && evs.length < 3 ? `<div class="slot" data-book="${iso}">+ book</div>` : ''}
    </div>`;
  }
  $('#leadBody').innerHTML = `<div id="lockinBox"></div><div class="card">
    <div class="calhd" style="padding:0 0 11px;">
      <div style="display:flex;gap:7px;align-items:center;">
        <button class="btn btn-ghost btn-sm" id="calPrev">‹</button>
        <b style="font-size:15px;">${esc(monthName)}</b>
        <button class="btn btn-ghost btn-sm" id="calNext">›</button>
        <button class="btn btn-ghost btn-sm" id="calToday">Today</button>
      </div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
        <span class="muted" style="font-size:10.5px;">Fridays shaded · ${(cal.visits || []).length} visit(s) this month · clients are given the date only; times are set the day before</span>
        <button class="btn btn-blue btn-sm" id="calBook">+ Book a site visit</button></div>
    </div>
    <div class="cal"><div class="calgrid">
      ${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(x => `<div class="caldow">${x}</div>`).join('')}
      ${cells}</div></div></div>`;

  const shift = n => { const d = new Date(y, m + n, 1); state.calMonth = localYmd(d).slice(0, 7); leadsCalendar(v); };
  $('#calPrev').addEventListener('click', () => shift(-1));
  $('#calNext').addEventListener('click', () => shift(1));
  $('#calToday').addEventListener('click', () => { state.calMonth = null; leadsCalendar(v); });
  lockinPanel($('#lockinBox'), cal.lockin, () => leadsCalendar(v));
  $('#calBook').addEventListener('click', () => bookDialog(v, cal, bookable, null));
  v.querySelectorAll('[data-book]').forEach(b => b.addEventListener('click', e => { e.stopPropagation(); bookDialog(v, cal, bookable, b.dataset.book); }));
  v.querySelectorAll('[data-visit]').forEach(b => b.addEventListener('click', e => {
    e.stopPropagation();
    const visit = (cal.visits || []).find(x => x.id === b.dataset.visit);
    visitDialog(v, visit);
  }));
}

function bookDialog(v, cal, bookable, date) {
  const bg = document.createElement('div'); bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal" style="max-width:460px;">
    <h2 style="margin:0 0 3px;">Book a site visit</h2>
    <div class="sub">Visits are normally Fridays, but any date can be booked. The client is given the date only. You set the arrival time the day before, when the route is planned.</div><div class="rule"></div>
    <div class="field"><label>Client</label><select id="bk_lead">
      ${bookable.map(l => `<option value="${l.id}">${esc(l.name)}${l.suburb ? ' — ' + esc(l.suburb) : ''}</option>`).join('') || '<option value="">No leads available</option>'}</select></div>
    <div class="grid2">
      <div class="field"><label>Date</label><input id="bk_date" type="date" value="${esc(date || '')}"></div>
      <div class="field"><label>Client prefers</label><select id="bk_pref">${(cal.prefs || []).map(s => `<option value="${esc(s.id)}">${esc(s.label)}</option>`).join('')}</select></div>
    </div>
    <div class="field"><label>Note</label><input id="bk_note" placeholder="e.g. meet at the front, dog in the yard"></div>
    <div id="bk_err"></div>
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px;">
      <button class="btn btn-ghost" id="bk_cancel">Cancel</button>
      <button class="btn btn-blue" id="bk_ok">Book it</button></div></div>`;
  document.body.appendChild(bg);
  $('#bk_cancel').addEventListener('click', () => bg.remove());
  $('#bk_ok').addEventListener('click', async () => {
    const r = await api('/leads/calendar/book', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leadId: $('#bk_lead').value, date: $('#bk_date').value, pref: $('#bk_pref').value, note: $('#bk_note').value }) });
    if (r.error) { $('#bk_err').innerHTML = `<div class="emailbar failed">${esc(r.error)}</div>`; return; }
    bg.remove(); toast('Site visit booked'); leadsCalendar(v);
  });
}

function visitDialog(v, visit) {
  if (!visit) return;
  const bg = document.createElement('div'); bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal" style="max-width:420px;">
    <h2 style="margin:0 0 3px;">${esc(visit.name || 'Site visit')}</h2>
    <div class="sub">${esc(new Date(visit.date + 'T00:00:00').toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long' }))} · ${esc(visit.when || '')}${visit.locked ? (visit.sentAt ? ' · client told' : ' · client not told yet') : ''}${visit.suburb ? ' · ' + esc(visit.suburb) : ''}${visit.phone ? ' · ' + esc(visit.phone) : ''}</div>
    <div class="rule"></div>
    ${visit.note ? `<p style="font-size:12.5px;">${esc(visit.note)}</p>` : ''}
    <div class="grid2">
      <div class="field"><label>Move to</label><input id="vd_date" type="date" value="${esc(visit.date)}"></div>
      <div class="field"><label>Client prefers</label><select id="vd_pref">${[['AM', 'Morning'], ['PM', 'Afternoon'], ['', 'No preference']].map(o => `<option value="${o[0]}" ${visit.pref === o[0] ? 'selected' : ''}>${o[1]}</option>`).join('')}</select></div>
    </div>
    <div class="muted" style="font-size:11px;">The arrival time is set in "Lock in times" above the calendar, the day before the visit.</div>
    <div style="display:flex;gap:7px;flex-wrap:wrap;margin-top:10px;">
      <button class="btn btn-blue btn-sm" id="vd_done">✓ Visit done</button>
      <button class="btn btn-ghost btn-sm" id="vd_move">Save changes</button>
      <button class="btn btn-ghost btn-sm" id="vd_open">Open the lead</button>
      <button class="btn btn-danger btn-sm" id="vd_cancel">Cancel visit</button>
      <button class="btn btn-ghost btn-sm" id="vd_close" style="margin-left:auto;">Close</button></div></div>`;
  document.body.appendChild(bg);
  const put = async body => { await api('/leads/calendar/' + visit.id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); bg.remove(); leadsCalendar(v); };
  $('#vd_done').addEventListener('click', () => { toast('Visit done — quote due within 48 hours'); put({ status: 'done' }); });
  $('#vd_move').addEventListener('click', () => put({ date: $('#vd_date').value, pref: $('#vd_pref').value }));
  $('#vd_cancel').addEventListener('click', () => { if (confirm('Cancel this visit?')) put({ status: 'cancelled' }); });
  $('#vd_open').addEventListener('click', () => { bg.remove(); openLeadDrawer(visit.leadId); });
  $('#vd_close').addEventListener('click', () => bg.remove());
}

let STAGE_PHASE = null;
function phaseOfStage(id) {
  if (!STAGE_PHASE) return 1;
  return STAGE_PHASE[id] || 1;
}

// Pick a quote to copy from: recent first, filtered as you type by number, client or address.
function quotePicker({ title, intro, onPick, allowBlank }) {
  const bg = document.createElement('div'); bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal"><h2 style="margin:0 0 6px;">${esc(title)}</h2><div class="sub">${intro}</div>
    ${allowBlank ? `<button class="btn btn-blue" id="qp_blank" style="margin-bottom:12px;">Start with a blank quote</button><div class="alab">— or copy an existing quote —</div>` : ''}
    <input type="search" id="qp_q" placeholder="Search by quote number, client or address" style="margin:6px 0 8px;" autofocus>
    <div id="qp_list" class="muted" style="max-height:50vh;overflow:auto;">Loading…</div>
    <div style="display:flex;justify-content:flex-end;margin-top:12px;"><button class="btn btn-ghost" id="qp_cancel">Cancel</button></div></div>`;
  document.body.appendChild(bg);
  $('#qp_cancel').addEventListener('click', () => bg.remove());
  if (allowBlank) $('#qp_blank').addEventListener('click', () => { bg.remove(); onPick(null); });
  // Superseded and lost quotes included: an old job is often exactly the one to copy.
  api('/quotes?lost=1&superseded=1').then(res => {
    const all = (Array.isArray(res) ? res : (res && res.quotes) || []).filter(r => !r.isSample).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    const paint = () => {
      const t = $('#qp_q').value.trim().toLowerCase();
      const hit = all.filter(r => !t || [r.quoteNumber, r.client, r.address, r.projectTitle].some(x => String(x || '').toLowerCase().includes(t))).slice(0, 40);
      $('#qp_list').innerHTML = hit.map(r => `<div class="pc known" data-pick="${r.id}" style="cursor:pointer;display:flex;justify-content:space-between;gap:10px;align-items:center;color:var(--ink);">
        <div><b>${esc(r.quoteNumber)}</b> · ${esc(r.client || '—')}<br><span class="muted" style="font-size:11px;">${esc(r.address || '')}${r.copiedFrom ? ' · itself a copy' : ''}</span></div>
        <div style="text-align:right;white-space:nowrap;"><b>${money(r.value)}</b><br><span class="tag tag-${r.status === 'accepted' ? 'accepted' : 'draft'}">${esc(r.status)}</span></div></div>`).join('') || '<div class="muted">No quotes match.</div>';
      $('#qp_list').querySelectorAll('[data-pick]').forEach(el => el.addEventListener('click', () => { bg.remove(); onPick(el.dataset.pick, all.find(r => r.id === el.dataset.pick)); }));
    };
    $('#qp_q').addEventListener('input', paint); paint();
  });
}
function convertDialog(l, done) {
  quotePicker({ title: 'Convert to quote — ' + (l.name || 'this enquiry'), allowBlank: true,
    intro: 'Copying brings across the deliverables, surcharges, site notes and settings of another job. Client name, email and address come from this enquiry; drawings are never copied, and the copy cannot be sent until every carried-over detail is confirmed.',
    onPick: id => done(id) });
}
// Duplicate from the quote page: asks who the new quote is for, then copies.
function duplicateDialog(q) {
  const bg = document.createElement('div'); bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal"><h2 style="margin:0 0 6px;">Duplicate quote ${esc(q.quoteNumber)}</h2>
    <div class="sub">A new job built from this one: deliverables, surcharges, site notes and settings copy across. Drawings, signatures and the sent status do not. The copy cannot be sent until its review list is ticked off.</div>
    <div class="grid2"><div class="field"><label>Client name</label><input id="dq_client" placeholder="who the new quote is for"></div><div class="field"><label>Client email</label><input id="dq_email"></div></div>
    <div class="field"><label>Site address</label><input id="dq_address"></div>
    <div style="display:flex;gap:8px;justify-content:flex-end;"><button class="btn btn-ghost" id="dq_cancel">Cancel</button><button class="btn btn-blue" id="dq_ok">Create copy</button></div></div>`;
  document.body.appendChild(bg);
  $('#dq_cancel').addEventListener('click', () => bg.remove());
  $('#dq_ok').addEventListener('click', async () => {
    const r = await api('/quotes/' + q.id + '/duplicate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client: $('#dq_client').value, clientEmail: $('#dq_email').value, address: $('#dq_address').value }) });
    if (r.error) return toast(r.error);
    bg.remove(); state.quoteId = r.id; state.scrollY = 0; toast('Quote ' + r.quoteNumber + ' created as a copy of ' + q.quoteNumber); route();
  });
}
function editLead(l, v) {
  const bg = document.createElement('div'); bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal"><h2 style="margin:0 0 12px;">${l ? 'Edit' : 'New'} enquiry</h2>
    <div class="grid2">
      <div class="field"><label>Name</label><input id="l_name" value="${esc(l?.name || '')}"></div>
      <div class="field"><label>Phone</label><input id="l_phone" value="${esc(l?.phone || '')}"></div>
      <div class="field"><label>Email</label><input id="l_email" value="${esc(l?.email || '')}"></div>
      <div class="field"><label>Site address</label><input id="l_address" value="${esc(l?.address || '')}"></div>
      <div class="field"><label>How did they find us?</label><div id="l_srcbox" class="muted" style="font-size:11px;">loading…</div>
        <input id="l_source" type="hidden" value="${esc(l?.source || '')}">
        <input id="l_srcother" placeholder="Other — type it" style="margin-top:7px;display:none;">
        <input id="l_refby" placeholder="Who referred them?" style="margin-top:7px;display:none;" value="${esc(l?.referredBy || '')}"></div>
      <div class="field"><label>Status</label><select id="l_status">${LEAD_STATUS.map(s => `<option ${l?.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select></div>
    </div>
    <div class="field"><label>Notes — what they asked for</label><textarea id="l_notes" rows="3">${esc(l?.notes || '')}</textarea></div>
    <div style="display:flex;gap:8px;justify-content:flex-end;"><button class="btn btn-ghost" id="l_cancel">Cancel</button><button class="btn btn-blue" id="l_save">Save</button></div></div>`;
  document.body.appendChild(bg);
  $('#l_cancel').addEventListener('click', () => bg.remove());
  // Source picker — grouped buttons, learns anything typed into Other.
  api('/leads/sources').then(sd => {
    const cur = $('#l_source').value;
    $('#l_srcbox').innerHTML = (sd.groups || []).map(g => `<div style="margin-bottom:6px;">
      <div class="alab">${esc(g.g)}</div><div class="chips">${g.o.map(o => `<button class="cchip ${cur === o ? 'on' : ''}" data-src="${esc(o)}">${esc(o)}</button>`).join('')}</div></div>`).join('')
      + `<div class="chips"><button class="cchip ${cur && !(sd.groups || []).some(g => g.o.includes(cur)) ? 'on' : ''}" data-src="__other">Other — type it</button></div>`;
    const sync = () => {
      const val = $('#l_source').value;
      $('#l_refby').style.display = (sd.referral || []).includes(val) ? '' : 'none';
      $('#l_srcother').style.display = val === '__other' ? '' : 'none';
    };
    $('#l_srcbox').querySelectorAll('[data-src]').forEach(b => b.addEventListener('click', () => {
      $('#l_source').value = b.dataset.src;
      $('#l_srcbox').querySelectorAll('[data-src]').forEach(x => x.classList.remove('on'));
      b.classList.add('on'); sync();
    }));
    sync();
  });
  $('#l_save').addEventListener('click', async () => {
    const body = { name: $('#l_name').value, phone: $('#l_phone').value, email: $('#l_email').value,
      address: $('#l_address').value, source: $('#l_source').value, status: $('#l_status').value, notes: $('#l_notes').value };
    if (l) await api('/leads/' + l.id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    else await api('/leads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    bg.remove(); toast('Saved'); leadsTab(v);
  });
}

// ---------------- EDITOR (surcharges + checklist + settings merged) ----------------
async function editorTab(v) {
  const sub = state.editorSub || 'surcharges';
  v.innerHTML = `<div class="card" style="padding:10px 12px;">
      <div class="seg" id="edSeg">
        <button data-v="surcharges" class="${sub === 'surcharges' ? 'on' : ''}">Surcharges</button>
        <button data-v="checklist" class="${sub === 'checklist' ? 'on' : ''}">Checklist</button>
        <button data-v="settings" class="${sub === 'settings' ? 'on' : ''}">Settings</button>
      </div></div><div id="edBody"></div>`;
  $('#edSeg').querySelectorAll('button').forEach(b => b.addEventListener('click', () => { state.editorSub = b.dataset.v; editorTab(v); }));
  const body = $('#edBody');
  if (sub === 'surcharges') return surchargesTab(body);
  if (sub === 'checklist') return checklistTab(body);
  return settingsTab(body);
}



// ---------------- CUSTOM DELIVERABLE (create + edit) ----------------
// Sell is driven by qty x unit rate, and stays overridable. Our cost is the TOTAL for
// the line, not a unit rate — that's how a supplier quote actually arrives.
async function customDialog(q, existing, done) {
  const nc = existing ? { code: existing.code } : await api('/quotes/next-custom-code');
  const tiered = existing ? !!existing.customTiered : false;
  const bg = document.createElement('div'); bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal" style="max-width:900px;">
    <h2 style="margin:0 0 3px;">${existing ? 'Edit' : 'New'} custom deliverable</h2>
    <div class="sub">${existing ? 'Changes apply to this quote.' : 'Effectively a new price item drafted on this job — fill it in once and you can add it to Pricing afterwards.'}</div>
    <div class="rule"></div>
    <div class="grid4">
      <div class="field"><label>Code</label><input id="cu_code" value="${esc(existing ? existing.code : (nc.code || 'C1'))}" style="font-weight:800;"><span class="muted" style="font-size:10px;">auto — editable</span></div>
      <div class="field"><label>Deliverable name</label><input id="cu_name" value="${esc(existing ? existing.name : '')}" placeholder="e.g. Feature sandstone boulder set"></div>
      <div class="field"><label>Unit</label><input id="cu_unit" value="${esc(existing ? existing.unit : 'ea')}"></div>
      <div class="field"><label>Behaviour</label><select id="cu_behav">
        ${[['none', 'Standard — qty × rate'], ['remeasurable', 'Remeasurable — measured on site'], ['rate_only', 'Rate only — no value in total'], ['allowance', 'Allowance — provisional sum'], ['optional', 'Optional — shown, not counted']]
          .map(([v, l]) => `<option value="${v}" ${existing && existing.customBehaviour === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
    </div>
    <div class="field"><label>Scope description — shown on the client link, contract and site PO</label>
      <textarea id="cu_desc" rows="2" placeholder="What this covers, in plain English for the client.">${esc(existing ? existing.customDesc || existing.description || '' : '')}</textarea></div>
    <div class="grid4">
      <div class="field"><label>Qty</label><input id="cu_qty" type="number" step="0.01" value="${existing ? existing.qty : 1}"></div>
    </div>
    <div style="display:flex;gap:16px;align-items:center;margin:6px 0 8px;flex-wrap:wrap;">
      <b style="font-size:11px;text-transform:uppercase;letter-spacing:.5px;">Pricing</b>
      <label style="font-size:11.5px;display:flex;align-items:center;gap:6px;"><input type="radio" name="cutier" value="flat" ${tiered ? '' : 'checked'} style="width:auto;"> Same across all packages</label>
      <label style="font-size:11.5px;display:flex;align-items:center;gap:6px;"><input type="radio" name="cutier" value="tiered" ${tiered ? 'checked' : ''} style="width:auto;"> Different per package</label>
    </div>
    <table><thead><tr><th style="width:96px;">Package</th><th>Specification shown to client</th>
      <th class="right" style="width:100px;">Sell / unit $</th><th class="right" style="width:110px;">Sell total $</th>
      <th class="right" style="width:100px;">Cost / unit $</th><th class="right" style="width:110px;">Cost total $</th><th class="right" style="width:70px;">Margin</th></tr></thead><tbody>
      ${TIERS.map(t => { const q0 = existing ? (parseFloat(existing.qty) || 0) : 1;
        const v0 = existing && existing.value && existing.value[t] != null ? existing.value[t] : '';
        const c0 = existing && existing.lineCost && existing.lineCost[t] != null ? existing.lineCost[t] : '';
        const tot = x => x === '' ? '' : Math.round(x * q0 * 100) / 100;
        return `<tr data-trow="${t}"><td><b class="tname">${tl(t)}</b></td>
        <td><input data-cs="${t}" value="${esc(existing && existing.customSpec ? (existing.customSpec[t] || '') : '')}"></td>
        <td class="right"><input data-cr="${t}" type="number" step="0.01" style="text-align:right;" placeholder="per unit" value="${v0}"></td>
        <td class="right"><input data-cv="${t}" type="number" step="0.01" style="text-align:right;" placeholder="qty × rate" value="${tot(v0)}"></td>
        <td class="right"><input data-cu="${t}" type="number" step="0.01" style="text-align:right;" placeholder="per unit" value="${c0}"></td>
        <td class="right"><input data-cc="${t}" type="number" step="0.01" style="text-align:right;" placeholder="qty × cost" value="${tot(c0)}"></td>
        <td class="right" data-cm="${t}"><span class="muted">—</span></td></tr>`; }).join('')}
    </tbody></table>
    <div class="legend"><b>Sell and cost are both per unit</b> (per m, m², each…) — the totals beside them fill in as qty × rate, and typing a total works the other way round. Margin is worked out on the totals, so it scales correctly when the quantity changes later.</div>
    <div style="display:flex;gap:8px;justify-content:flex-end;align-items:center;margin-top:12px;">
      ${existing ? '' : `<label style="font-size:11.5px;margin-right:auto;display:flex;align-items:center;gap:7px;"><input type="checkbox" id="cu_save2p" checked style="width:auto;"> Also offer it for the Pricing list afterwards</label>`}
      <button class="btn btn-ghost" id="cu_cancel">Cancel</button>
      <button class="btn btn-blue" id="cu_ok">${existing ? 'Save changes' : 'Add line'}</button></div></div>`;
  document.body.appendChild(bg);
  const qtyEl = $('#cu_qty');
  const applyTierMode = () => {
    const t = bg.querySelector('input[name=cutier]:checked').value === 'tiered';
    bg.querySelectorAll('[data-trow]').forEach(r => { if (r.dataset.trow !== 'Standard') r.style.display = t ? '' : 'none'; });
    bg.querySelector('[data-trow="Standard"] .tname').textContent = t ? tl('Standard') : 'All packages';
  };
  const recalcMargin = () => TIERS.forEach(t => {
    const s = parseFloat(bg.querySelector(`[data-cv="${t}"]`).value) || 0;
    const c = parseFloat(bg.querySelector(`[data-cc="${t}"]`).value) || 0;
    const cell = bg.querySelector(`[data-cm="${t}"]`);
    cell.innerHTML = s > 0 ? `<b style="color:${(s - c) / s >= 0.25 ? 'var(--green)' : 'var(--red)'};">${Math.round((s - c) / s * 1000) / 10}%</b>` : '<span class="muted">—</span>';
  });
  // Per-unit and total are two views of one figure: typing either fills the other from
  // the quantity. Unit is what gets saved (the engine multiplies by qty), so a later
  // quantity change on the quote reprices sell AND cost together.
  const r2 = x => Math.round(x * 100) / 100;
  const link = (unitSel, totSel) => {
    const fromUnit = t => { const u = parseFloat(bg.querySelector(`[${unitSel}="${t}"]`).value); const qty = parseFloat(qtyEl.value) || 0;
      bg.querySelector(`[${totSel}="${t}"]`).value = isNaN(u) ? '' : r2(u * qty); recalcMargin(); };
    const fromTotal = t => { const tot = parseFloat(bg.querySelector(`[${totSel}="${t}"]`).value); const qty = parseFloat(qtyEl.value) || 0;
      bg.querySelector(`[${unitSel}="${t}"]`).value = isNaN(tot) ? '' : (qty > 0 ? r2(tot / qty) : ''); recalcMargin(); };
    TIERS.forEach(t => {
      bg.querySelector(`[${unitSel}="${t}"]`).addEventListener('input', () => fromUnit(t));
      bg.querySelector(`[${totSel}="${t}"]`).addEventListener('input', () => fromTotal(t));
    });
    return fromUnit;
  };
  const sellFromRate = link('data-cr', 'data-cv');
  const costFromRate = link('data-cu', 'data-cc');
  qtyEl.addEventListener('input', () => TIERS.forEach(t => { sellFromRate(t); costFromRate(t); }));
  bg.querySelectorAll('input[name=cutier]').forEach(r => r.addEventListener('change', applyTierMode));
  applyTierMode(); recalcMargin();
  $('#cu_cancel').addEventListener('click', () => bg.remove());
  $('#cu_ok').addEventListener('click', async () => {
    const isTiered = bg.querySelector('input[name=cutier]:checked').value === 'tiered';
    const grab = sel => { const o = {}; TIERS.forEach(t => { const val = bg.querySelector(`[${sel}="${t}"]`).value; o[t] = val === '' ? null : (sel === 'data-cs' ? val : Number(val)); }); return o; };
    const spec = grab('data-cs'), value = grab('data-cr'), cost = grab('data-cu');
    if (!isTiered) TIERS.forEach(t => { spec[t] = spec.Standard; value[t] = value.Standard; cost[t] = cost.Standard; });
    if (!$('#cu_name').value.trim()) return toast('Give it a name first');
    const body = { customCode: $('#cu_code').value, customName: $('#cu_name').value, customUnit: $('#cu_unit').value,
      customDesc: $('#cu_desc').value, customBehaviour: $('#cu_behav').value, customTiered: isTiered,
      customSpec: spec, value, cost, qty: parseFloat(qtyEl.value) || 1 };
    if (existing) await api(`/quotes/${q.id}/items/${existing.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    else await api('/quotes/' + q.id + '/items', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 1, ...body, saveToPricing: $('#cu_save2p').checked }) });
    bg.remove(); state.pendingCheckedAt = 0; toast(existing ? 'Custom line updated' : 'Custom line added'); done();
  });
}

// ---------------- SEND QUOTE ----------------
async function openSendDialog(q) {
  const pv = await api('/quotes/' + q.id + '/send-preview');
  const bg = document.createElement('div'); bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal" style="max-width:640px;">
    <h2 style="margin:0 0 3px;">${pv.alreadySent ? 'Resend' : 'Send'} quote ${esc(q.quoteNumber)}</h2>
    <div class="sub">${pv.alreadySent ? `Last sent ${esc(sydTime(pv.sentAt))} to ${esc(pv.to)} · ${pv.sendCount}×. Resending does not reset the view count.` : 'The link and your signature are added automatically — you don\'t need to paste them in.'}</div>
    <div class="rule"></div>
    <div class="grid2">
      <div class="field"><label>To</label><input id="sd_to" value="${esc(pv.to)}" placeholder="client@example.com"></div>
      <div class="field"><label>Copy to</label><input id="sd_cc" value="${esc(pv.cc)}"></div>
    </div>
    <div class="field"><label>Subject</label><input id="sd_subj" value="${esc(pv.subject)}"></div>
    <div class="field"><label>Message</label><textarea id="sd_msg" rows="8">${esc(pv.message)}</textarea></div>
    <div class="legend">Quote <b>${esc(pv.quoteNumber)}</b> · valid until ${esc(pv.validUntil)} · link ${esc(pv.link)}</div>
    ${(pv.belowCost || []).length || pv.quoteBelowCost ? `<div class="emailbar failed" id="sd_below"><b>${pv.quoteBelowCost ? 'With its discounts this whole quote sells below cost' : `${pv.belowCost.length} deliverable${pv.belowCost.length === 1 ? ' is' : 's are'} discounted below our cost`}</b><br>${(pv.belowCost || []).map(b => `${esc(b.code)} ${esc(b.name)}: client pays ${money(b.sell)}, costs us ${money(b.cost)}`).join('<br>')}${pv.quoteBelowCost ? `<br>Quote sells for ${money(pv.sell)}, costs ${money(pv.cost)}.` : ''}
      <label style="display:flex;gap:8px;align-items:center;margin-top:8px;font-weight:700;cursor:pointer;"><input type="checkbox" id="sd_belowOk" style="width:auto;"> I have checked this. Send it below cost.</label></div>` : ''}
    <div id="sd_result"></div>
    <div style="display:flex;gap:8px;justify-content:flex-end;align-items:center;margin-top:12px;">
      <span class="muted" style="margin-right:auto;font-size:11px;">Sends from ${esc(pv.cc || 'the office address')}</span>
      <button class="btn btn-ghost" id="sd_cancel">Cancel</button>
      <button class="btn btn-blue" id="sd_send">${pv.alreadySent ? 'Resend now' : 'Send now'}</button></div></div>`;
  document.body.appendChild(bg);
  $('#sd_cancel').addEventListener('click', () => bg.remove());
  const looksLikeEmail = a => /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(String(a || '').trim());
  const flag = (id, bad) => { const el = $(id); el.style.borderColor = bad ? 'var(--red)' : ''; };
  ['#sd_to', '#sd_cc'].forEach(id => $(id).addEventListener('blur', () => {
    const val = $(id).value.trim();
    flag(id, val && !looksLikeEmail(val));
  }));
  $('#sd_send').addEventListener('click', async () => {
    const btn = $('#sd_send'); const out = $('#sd_result');
    const toVal = $('#sd_to').value.trim(), ccVal = $('#sd_cc').value.trim();
    // Catch the typo here rather than round-tripping to the provider for a 401.
    if (!toVal || !looksLikeEmail(toVal)) {
      flag('#sd_to', true);
      out.innerHTML = `<div class="emailbar failed"><b>Check the email address</b><br>${toVal ? `"${esc(toVal)}" doesn't look right — a missing dot in the domain is the usual cause.` : 'Enter the client\'s email address.'}</div>`;
      $('#sd_to').focus(); return;
    }
    if (ccVal && !looksLikeEmail(ccVal)) { flag('#sd_cc', true); out.innerHTML = `<div class="emailbar failed"><b>Check the copy-to address</b><br>"${esc(ccVal)}" doesn't look right.</div>`; $('#sd_cc').focus(); return; }
    flag('#sd_to', false); flag('#sd_cc', false);
    if ($('#sd_belowOk') && !$('#sd_belowOk').checked) { out.innerHTML = `<div class="emailbar failed"><b>Tick the box above to send below cost</b>, or go back and change the discount.</div>`; return; }
    btn.disabled = true; btn.textContent = 'Sending…';
    const r = await api('/quotes/' + q.id + '/send', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: $('#sd_to').value.trim(), cc: $('#sd_cc').value.trim(), subject: $('#sd_subj').value, message: $('#sd_msg').value, validUntil: pv.validUntil, confirmBelowCost: !!($('#sd_belowOk') && $('#sd_belowOk').checked) }) });
    if (r.alreadySent) {
      out.innerHTML = `<div class="emailbar partial"><b>Already sent just now</b><br>${esc(r.error)}${r.sentTo ? ' — to ' + esc(r.sentTo) : ''}<br><span style="font-size:11px;">${esc(r.hint || '')}</span></div>`;
      btn.disabled = false; btn.textContent = 'Send anyway';
      btn.onclick = async () => {
        const r2 = await api('/quotes/' + q.id + '/send', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: $('#sd_to').value.trim(), cc: $('#sd_cc').value.trim(), subject: $('#sd_subj').value, message: $('#sd_msg').value, validUntil: pv.validUntil, force: true, confirmBelowCost: !!($('#sd_belowOk') && $('#sd_belowOk').checked) }) });
        if (r2.error) { out.innerHTML = `<div class="emailbar failed">${esc(r2.error)}</div>`; return; }
        bg.remove(); toast('Quote sent'); state.tab = 'quotes'; shell();
      };
      return;
    }
    if (r.error) {
      if (r.field) { flag('#sd_' + r.field, true); $('#sd_' + r.field).focus(); }
      out.innerHTML = `<div class="emailbar failed"><b>Not sent</b><br>${esc(r.error)}${r.hint ? `<br><span style="font-size:11px;">${esc(r.hint)}</span>` : ''}</div>`;
      btn.disabled = false; btn.textContent = 'Try again'; return;
    }
    bg.remove(); toast('Quote sent to ' + $('#sd_to').value.trim());
    state.tab = 'quotes'; shell();
  });
}



// ---------------- CALL SCRIPT ----------------
// Pre-call checklist. Anything already known — from the enquiry, a previous job, or what
// the client said when they rang — is confirmed here so the script skips asking it.
function precallScreen(v, sc, saved, leadsData) {
  const lead = (leadsData.leads || []).find(x => x.id === state.leadId) || {};
  const a = saved.answers || {};
  const pf = a._prefill || {};
  const known = [
    { k: 'name', label: 'Name', val: lead.name },
    { k: 'phone', label: 'Mobile', val: lead.phone },
    { k: 'email', label: 'Email', val: lead.email },
    { k: 'suburb', label: 'Site', val: lead.address || lead.suburb },
    { k: 'description', label: 'What they want', val: pf.description || lead.jobType },
    { k: 'timing', label: 'Timeframe', val: pf.timing },
    { k: 'budget', label: 'Budget', val: pf.budget },
    { k: 'propertyType', label: 'Property type', val: pf.propertyType },
  ];
  const got = known.filter(x => x.val), missing = known.filter(x => !x.val);
  v.innerHTML = `<div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
      <div><h2>Before you dial — ${esc(lead.name || 'this lead')}</h2>
        <div class="sub">Check what we already know. The script will confirm these rather than ask them.</div></div>
      <button class="btn btn-ghost btn-sm" id="pcExit">← Back to the lead</button></div>
    <div class="rule"></div>
    <div class="grid2">
      <div>
        <div class="alab">We already know — ${got.length}</div>
        ${got.map(x => `<div class="pc known"><div class="pck">${esc(x.label)}</div>
          <div><input data-pf="${x.k}" value="${esc(x.val)}" style="font-size:14px;font-weight:700;border:none;padding:2px 0;background:transparent;"></div>
          ${pf.platform ? `<div style="font-size:10px;color:var(--blue);">from the ${esc(pf.platform)} enquiry</div>` : ''}</div>`).join('')}
        ${!got.length ? '<p class="muted">Nothing known yet — the script will ask everything.</p>' : ''}
      </div>
      <div>
        <div class="alab">The script will ask — ${missing.length}</div>
        ${missing.map(x => `<div class="pc ask"><div class="pck">${esc(x.label)}</div>
          <div><input data-pf="${x.k}" placeholder="fill it in if you know it" style="font-size:13px;"></div></div>`).join('')}
        <div class="alab" style="margin-top:12px;">Anything else you know</div>
        <textarea id="pc_notes" rows="3" placeholder="Previous job, who referred them, what they said when they rang…">${esc(a.notes || '')}</textarea>
      </div>
    </div>
    <div class="callnav">
      <button class="btn btn-ghost btn-big" id="pcSkip">Skip — just start the call</button>
      <button class="btn btn-blue btn-big" id="pcGo" style="flex:1;">Start the Discovery Call →</button>
    </div></div>`;
  $('#pcExit').addEventListener('click', () => { state.precallDone = false; leadConsole(v); });
  const collect = () => {
    const out = { ...(a._prefill || {}) };
    v.querySelectorAll('[data-pf]').forEach(i => { if (i.value.trim()) out[i.dataset.pf] = i.value.trim(); });
    return out;
  };
  const go = async () => {
    const pfNew = collect();
    const body = { ...a, _prefill: pfNew, notes: $('#pc_notes').value };
    if (pfNew.propertyType && /new/i.test(pfNew.propertyType)) body.propertyType = 'new';
    else if (pfNew.propertyType && /exist/i.test(pfNew.propertyType)) body.propertyType = 'existing';
    await api(`/leads/${state.leadId}/call`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ answers: body }) });
    // Save any corrections back onto the lead itself.
    await api('/leads/' + state.leadId, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: pfNew.name, phone: pfNew.phone, email: pfNew.email, suburb: pfNew.suburb }) });
    state.precallDone = true; state.callStep = 0; callScreen(v);
  };
  $('#pcGo').addEventListener('click', go);
  $('#pcSkip').addEventListener('click', () => { state.precallDone = true; state.callStep = 0; callScreen(v); });
}

// The rep reads the blue box and taps what they hear. Everything else follows from that.
let CALL = null;
async function callScreen(v) {
  const [sc, saved, leadsData] = await Promise.all([
    api('/leads/call/script'), api(`/leads/${state.leadId}/call`), api('/leads')]);
  // Step 0 — what we already know. Confirmed here, not asked again on the call.
  if (state.callStep === 0 && !state.precallDone) return precallScreen(v, sc, saved, leadsData);
  const lead = (leadsData.leads || []).find(x => x.id === state.leadId) || {};
  CALL = { sc, a: saved.answers || {}, lead, i: state.callStep || 0, outcome: null, fridays: sc.fridays, slots: sc.slots || [] };
  paintCall(v);
}

function visibleSteps() {
  return CALL.sc.steps.filter(s => {
    if (!s.showIf) return true;
    return Object.entries(s.showIf).every(([k, vals]) => vals.includes(CALL.a[k]));
  });
}

async function saveCall() {
  const r = await api(`/leads/${CALL.lead.id}/call`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ answers: CALL.a }) });
  CALL.bp = r.ballpark; CALL.script = r.script;
}

function paintCall(v) {
  const steps = visibleSteps();
  if (CALL.i >= steps.length) CALL.i = steps.length - 1;
  const s = steps[CALL.i];
  const first = String(CALL.lead.name || 'there').trim().split(/\s+/)[0];
  // Known answers are confirmed in the opening line, not asked again step by step.
  const pf = (CALL.a._prefill) || {};
  const knownBits = [];
  if (pf.description) knownBits.push(String(pf.description).toLowerCase().slice(0, 70));
  if (pf.suburb) knownBits.push('at ' + pf.suburb);
  if (pf.timing) knownBits.push('looking to start ' + String(pf.timing).toLowerCase());
  const confirmLine = knownBits.length
    ? `\n\nI've got most of it here already — ${knownBits.join(', ')}. Is that still right?`
    : '';
  // A full address (one with a street number) is confirmed, not re-asked.
  const onFile = String(CALL.a.siteAddress || CALL.lead.address || '').trim();
  const hasFull = /\d/.test(onFile);
  const sayRaw = (s.sayConfirm && hasFull) ? s.sayConfirm.replace('{address}', onFile) : (s.say || '');
  const say = String(sayRaw)
    .replace(/\{\{confirm\}\}/g, confirmLine)
    .replace(/\{\{first\}\}/g, first)
    .replace(/\{\{me\}\}/g, (state.user && state.user.name) || 'Smit')
    .replace(/\{\{via\}\}/g, CALL.lead.source ? ' through ' + CALL.lead.source : '')
    .replace(/\{\{friday1\}\}/g, CALL.fridays[0] ? CALL.fridays[0].label : '')
    .replace(/\{\{friday2\}\}/g, CALL.fridays[1] ? CALL.fridays[1].label : '');

  v.innerHTML = `<div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
      <div><h2>Call — ${esc(CALL.lead.name || 'lead')}</h2>
        <div class="sub">${esc(CALL.lead.phone || '')}${CALL.lead.suburb ? ' · ' + esc(CALL.lead.suburb) : ''}</div></div>
      <button class="btn btn-ghost btn-sm" id="exitCall">Exit call</button></div>
    <div class="rule"></div>
    <div class="callpips">${steps.map((x, i) => `<span class="cpip ${i === CALL.i ? 'on' : i < CALL.i ? 'done' : ''}" data-goto="${i}" title="${esc(x.title)}"></span>`).join('')}</div>
    <div class="callhead">${esc(s.section)} · ${esc(s.title)} <span class="muted">step ${CALL.i + 1} of ${steps.length}</span></div>
    ${say ? `<div class="saybox"><div class="saycue">Say this</div><div class="saytext">${esc(say)}</div></div>` : ''}
    <div id="ans"></div>
    <div class="field" style="margin-top:12px;"><label>Notes — anything they mention</label>
      <textarea id="cNotes" rows="2" placeholder="Anything that doesn't fit a question">${esc(CALL.a.notes || '')}</textarea></div>
    <div class="callnav">
      <button class="btn btn-ghost btn-big" id="cBack" ${CALL.i === 0 ? 'disabled style="opacity:.4;"' : ''}>← Back</button>
      <button class="btn btn-blue btn-big" id="cNext" style="flex:1;">${CALL.i === steps.length - 1 ? 'Finish the call →' : 'Next →'}</button>
    </div>
  </div>
  <div id="bpPanel"></div>`;

  $('#exitCall').addEventListener('click', () => { state.callStep = 0; leadConsole(v); });
  v.querySelectorAll('[data-goto]').forEach(p => p.addEventListener('click', () => { CALL.i = +p.dataset.goto; paintCall(v); }));
  $('#cBack').addEventListener('click', () => { if (CALL.i > 0) { CALL.i--; state.callStep = CALL.i; paintCall(v); } });
  $('#cNext').addEventListener('click', async () => {
    await saveCall();
    if (CALL.i === steps.length - 1) return finishCall(v);
    CALL.i++; state.callStep = CALL.i; paintCall(v);
  });

  const nb = $('#cNotes'); if (nb) nb.addEventListener('change', () => { CALL.a.notes = nb.value; saveCall(); });
  renderAnswer(v, s);
  refreshBp(v);
}

function renderAnswer(v, s) {
  const box = $('#ans'); const a = CALL.a;
  const chip = (val, label, on) => `<button class="cchip ${on ? 'on' : ''}" data-opt="${esc(val)}">${esc(label || val)}</button>`;

  if (s.type === 'text') {
    // Pre-filled from the record so a complete address only needs a nod.
    const cur = a[s.key] != null ? a[s.key] : (s.key === 'siteAddress' ? (CALL.lead.address || CALL.lead.suburb || '') : '');
    box.innerHTML = `<input id="txtAns" value="${esc(cur)}" placeholder="${esc(s.placeholder || '')}" style="width:100%;max-width:520px;">
      ${s.hint ? `<div class="muted" style="font-size:10.5px;margin-top:5px;">${esc(s.hint)}</div>` : ''}`;
    const inp = $('#txtAns');
    inp.addEventListener('input', () => { a[s.key] = inp.value; });
    inp.addEventListener('change', () => { a[s.key] = inp.value.trim(); saveCall(); });
    if (a[s.key] == null && cur) a[s.key] = cur;
    return;
  }

  if (s.type === 'outcome') {
    box.innerHTML = `<div class="chips">${s.options.map(o => chip(o.v, o.label, CALL.outcome === o.v)).join('')}</div>
      <div id="cbWhen" style="margin-top:10px;${CALL.outcome === 'callback' ? '' : 'display:none;'}">
        <div class="field" style="max-width:340px;"><label>When to call back</label><input id="cb_when" placeholder="e.g. Thursday about 4pm" value="${esc(CALL.callbackWhen || '')}"></div></div>`;
    box.querySelectorAll('[data-opt]').forEach(b => b.addEventListener('click', () => {
      CALL.outcome = b.dataset.opt;
      const o = s.options.find(x => x.v === CALL.outcome);
      CALL.endsCall = !!(o && o.ends);
      renderAnswer(v, s);
      if (CALL.endsCall) $('#cNext').textContent = 'Finish the call →';
    }));
    const cw = $('#cb_when'); if (cw) cw.addEventListener('input', () => { CALL.callbackWhen = cw.value; });
    return;
  }

  if (s.type === 'single' || s.type === 'multi') {
    const cur = a[s.key];
    const isOn = val => s.type === 'multi' ? (cur || []).includes(val) : cur === val;
    let html = '';
    if (s.groups) {
      html = s.groups.map(g => `<div class="agroup"><div class="alab">${esc(g.g)}</div>
        <div class="chips">${g.o.map(o => chip(o, o, isOn(o))).join('')}</div></div>`).join('');
    } else {
      html = `<div class="chips">${s.options.map(o => chip(o.v, o.label || o.v, isOn(o.v))).join('')}</div>`;
    }
    if (s.other) html += `<div class="field" style="max-width:360px;margin-top:9px;"><label>Other — type it</label>
      <input id="a_other" value="${esc(a[s.key + 'Other'] || '')}" placeholder="anything not listed"></div>`;
    if (s.referrerFor) html += `<div class="field" id="refBox" style="max-width:360px;margin-top:9px;${s.referrerFor.includes(cur) ? '' : 'display:none;'}">
      <label>Who referred them?</label><input id="a_ref" value="${esc(CALL.referredBy || '')}" placeholder="name"></div>`;
    if (s.weeks) html += `<div class="field" style="max-width:220px;margin-top:9px;"><label>Or — approx weeks away</label>
      <input id="a_weeks" type="number" min="0" max="200" value="${esc(a.startWeeks || '')}"></div>`;
    if (s.month) html += `<div class="field" style="max-width:260px;margin-top:9px;"><label>Or — pick a month</label>
      <input id="a_month" type="month" value="${esc(a.startMonth || '')}"></div>`;
    box.innerHTML = html;
    box.querySelectorAll('[data-opt]').forEach(b => b.addEventListener('click', () => {
      const val = b.dataset.opt;
      if (s.type === 'multi') {
        const list = new Set(a[s.key] || []);
        list.has(val) ? list.delete(val) : list.add(val);
        a[s.key] = [...list];
      } else a[s.key] = a[s.key] === val ? null : val;
      renderAnswer(v, s); saveCall().then(() => refreshBp(v));
    }));
    const oth = $('#a_other'); if (oth) oth.addEventListener('change', () => { a[s.key + 'Other'] = oth.value; if (oth.value) a[s.key] = oth.value; saveCall(); });
    const rf = $('#a_ref'); if (rf) rf.addEventListener('change', () => { CALL.referredBy = rf.value; });
    const wk = $('#a_weeks'); if (wk) wk.addEventListener('change', () => { a.startWeeks = wk.value; saveCall(); });
    const mo = $('#a_month'); if (mo) mo.addEventListener('change', () => { a.startMonth = mo.value; saveCall(); });
    return;
  }

  if (s.type === 'slider') {
    const unk = a[s.key] === 'unknown';
    const val = unk || a[s.key] == null ? s.def : a[s.key];
    box.innerHTML = `<div class="srow ${unk ? 'unk' : ''}">
      <div class="shd"><span class="qty" id="sl_q">${unk ? 'not known' : sliderLabel(s, val)}</span>
        ${s.unknown ? `<button class="unkbtn ${unk ? 'on' : ''}" id="sl_unk">${unk ? '✓ Not sure' : 'Not sure'}</button>` : ''}</div>
      <input type="range" min="${s.min}" max="${s.max}" step="${s.step}" value="${val}" id="sl_r" ${unk ? 'disabled' : ''}>
      <div class="scale"><span>${s.min}</span><span>${s.max} ${esc(s.unit)}</span></div>
      <div class="verdict" id="sl_v"></div></div>`;
    const r = $('#sl_r');
    const upd = () => {
      a[s.key] = +r.value; $('#sl_q').textContent = sliderLabel(s, +r.value);
      $('#sl_v').innerHTML = sliderVerdict(s, +r.value, CALL.sc.thresholds);
      fillRange(r);
    };
    r.addEventListener('input', upd);
    r.addEventListener('change', () => saveCall().then(() => refreshBp(v)));
    const ub = $('#sl_unk'); if (ub) ub.addEventListener('click', () => {
      a[s.key] = (a[s.key] === 'unknown') ? s.def : 'unknown';
      renderAnswer(v, s); saveCall().then(() => refreshBp(v));
    });
    if (!unk) upd();
    return;
  }

  if (s.type === 'sizes') {
    const picked = (a.scope || []).map(id => CALL.sc.sizes.find(x => x.id === id)).filter(Boolean);
    if (!picked.length) { box.innerHTML = '<p class="muted">Nothing measurable selected at the scope question.</p>'; return; }
    a.sizes = a.sizes || {};
    box.innerHTML = picked.map(p => {
      const unk = a.sizes[p.id] === 'unknown';
      const val = unk || a.sizes[p.id] == null ? 0 : a.sizes[p.id];
      return `<div class="srow ${unk ? 'unk' : ''}">
        <div class="shd"><span class="sname">${esc(p.label)} — <span class="muted" style="font-weight:500;">${esc(p.ask)}</span></span>
          <button class="unkbtn ${unk ? 'on' : ''}" data-sunk="${p.id}">${unk ? '✓ Not sure' : 'Not sure'}</button></div>
        <div class="shd"><span class="qty" data-sq="${p.id}">${unk ? 'not known' : val + ' ' + p.unit}</span></div>
        <input type="range" min="0" max="${p.max}" step="${p.step}" value="${val}" data-sr="${p.id}" ${unk ? 'disabled' : ''}>
        <div class="scale"><span>0</span><span>${p.max} ${esc(p.unit)}</span></div></div>`;
    }).join('');
    box.querySelectorAll('[data-sr]').forEach(r => {
      fillRange(r);
      r.addEventListener('input', () => { a.sizes[r.dataset.sr] = +r.value;
        box.querySelector(`[data-sq="${r.dataset.sr}"]`).textContent = r.value + ' ' + (picked.find(p => p.id === r.dataset.sr).unit);
        fillRange(r); });
      r.addEventListener('change', () => saveCall().then(() => refreshBp(v)));
    });
    box.querySelectorAll('[data-sunk]').forEach(b => b.addEventListener('click', () => {
      const id = b.dataset.sunk;
      a.sizes[id] = a.sizes[id] === 'unknown' ? 0 : 'unknown';
      renderAnswer(v, s); saveCall().then(() => refreshBp(v));
    }));
    return;
  }

  if (s.type === 'ballpark') {
    box.innerHTML = '<div id="bpBig">Working it out…</div>'
      + `<div class="alab" style="margin-top:12px;">How did they react?</div><div class="chips">
        ${(s.reactions || []).map(o => chip(o.v, o.label, a.priceReaction === o.v)).join('')}</div>`;
    box.querySelectorAll('[data-opt]').forEach(b => b.addEventListener('click', () => {
      a.priceReaction = a.priceReaction === b.dataset.opt ? null : b.dataset.opt;
      renderAnswer(v, s);
      if (a.priceReaction === 'definite-no') toast('Close it out at the end — a definite no ends the enquiry');
      saveCall();
    }));
    refreshBp(v); return;
  }

  if (s.type === 'booking') {
    box.innerHTML = `<div class="chips">${s.options.map(o => chip(o.v, o.label, CALL.visitOutcome === o.v)).join('')}</div>
      <div id="friBox" style="margin-top:10px;${CALL.visitOutcome === 'booked' ? '' : 'display:none;'}">
        <div class="chips">${CALL.fridays.map(f => `<button class="cchip ${CALL.visitDate === f.iso ? 'on' : ''}" data-fri="${f.iso}">${esc(f.label)}</button>`).join('')}
          <input type="date" id="friOther" value="${esc(CALL.visitDate || '')}" style="max-width:190px;"></div>
        <div class="muted" style="font-size:10.5px;margin:10px 0 4px;">Morning or afternoon? Only their preference. Do not promise a time: the route is set the day before and they get an arrival window then.</div>
        <div class="chips">${[['AM', 'Morning'], ['PM', 'Afternoon'], ['', 'No preference']].map(sl => `<button class="cchip ${(CALL.visitPref || '') === sl[0] && CALL.visitPref !== undefined ? 'on' : ''}" data-slot="${sl[0]}">${sl[1]}</button>`).join('')}</div></div>`;
    box.querySelectorAll('[data-opt]').forEach(b => b.addEventListener('click', () => {
      CALL.visitOutcome = b.dataset.opt; renderAnswer(v, s);
    }));
    box.querySelectorAll('[data-fri]').forEach(b => b.addEventListener('click', () => {
      CALL.visitDate = b.dataset.fri; renderAnswer(v, s);
    }));
    box.querySelectorAll('[data-slot]').forEach(b => b.addEventListener('click', () => {
      CALL.visitPref = b.dataset.slot; renderAnswer(v, s);
    }));
    const fo = $('#friOther'); if (fo) fo.addEventListener('change', () => { CALL.visitDate = fo.value; });
    return;
  }
  box.innerHTML = '';
}

function sliderLabel(s, val) {
  if (s.key === 'accessMm') return val >= 1000 ? (val / 1000).toFixed(2) + ' m' : val + ' mm';
  if (s.key === 'steps') return val + ' step' + (val === 1 ? '' : 's');
  if (s.bodyScale) return val === 0 ? 'Level' : (val <= 500 ? 'About knee height' : val <= 1000 ? 'About waist height'
    : val <= 1500 ? 'About chest height' : val <= 1800 ? 'About head height' : 'Over head height') + ' · ' + (val / 1000).toFixed(1) + ' m';
  return val + ' ' + s.unit;
}
function sliderVerdict(s, val, t) {
  if (s.key === 'accessMm') {
    if (val < t.minAccess) return `<div class="v-bad">⛔ <b>Below ${t.minAccess}mm — we don't take these on.</b><br>Ask first: can a fence panel come out, or can you come through the neighbour for a day?</div>`;
    if (val < t.difficultTo) return `<div class="v-warn"><b>Excavator fits</b> (needs ${t.minAccess}mm). Mini loader will not. → Difficult access +10%</div>`;
    if (val < t.narrowTo) return `<div class="v-warn"><b>Both machines fit</b>, handling still constrained. → Narrow side access +$750</div>`;
    return `<div class="v-ok"><b>Good access</b> — no surcharge.</div>`;
  }
  if (s.key === 'steps') {
    if (!val) return `<div class="v-ok">Level access — material barrows straight in.</div>`;
    if (val <= 4) return `<div class="v-warn"><b>${val} steps</b> — everything lifted. ≈ ${val * t.stepRise}mm of fall.</div>`;
    return `<div class="v-bad"><b>${val} steps</b> — significant hand-carting. → Difficult access +10%</div>`;
  }
  if (s.key === 'fallMm') {
    if (val < 300) return `<div class="v-ok">Effectively flat.</div>`;
    if (val < t.steepFall) return `<div class="v-warn">Noticeable fall — retaining likely.</div>`;
    if (val <= t.maxWallHeight) return `<div class="v-bad"><b>Steep</b> → Steep slope +15%. Retaining within your standard rate.</div>`;
    return `<div class="v-bad"><b>Over ${t.maxWallHeight}mm</b> → Steep slope +15%. Retaining above ${t.maxWallHeight}mm needs engineering — excluded from the ballpark.</div>`;
  }
  return '';
}
function fillRange(r) {
  const p = (r.value - r.min) / (r.max - r.min) * 100;
  r.style.background = `linear-gradient(90deg,var(--blue) 0%,var(--blue) ${p}%,#E4E4E4 ${p}%,#E4E4E4 100%)`;
}

function refreshBp(v) {
  const bp = CALL.bp; if (!bp) return;
  const big = document.getElementById('bpBig');
  const panel = document.getElementById('bpPanel');
  const body = bp.decline
    ? `<div class="bpstop"><div class="bplab" style="color:#f0a79c;">⛔ Below our minimum access</div>
        <div style="font-size:17px;font-weight:800;margin:5px 0;">Don't quote this job</div>
        <div style="font-size:12px;color:#ddd;line-height:1.6;">${esc(bp.reason)}</div></div>
       <div class="saybox" style="margin-top:10px;"><div class="saycue" style="color:var(--red);">Say this — declining</div>
        <div class="saytext">${esc(CALL.script)}</div></div>`
    : bp.tooUnknown
    ? `<div class="warnbox"><b>Not enough to price on the phone.</b><br>${esc(CALL.script)}</div>`
    : `<div class="bpbox"><div class="bplab">Ballpark — say this range</div>
        <div class="bpnum">$${bp.incLo.toLocaleString()} – $${bp.incHi.toLocaleString()}</div>
        <div style="font-size:11.5px;color:var(--grey);">including GST · ${bp.inc.length} item${bp.inc.length === 1 ? '' : 's'} priced${bp.exc.length ? ` · <span style="color:#e8c98a;">${bp.exc.length} excluded</span>` : ''}</div>
        ${bp.sur.length ? `<div style="margin-top:9px;border-top:1px solid #333;padding-top:7px;">${bp.sur.map(s => `<div class="surl"><span>${esc(s.name)}<br><span class="w">${esc(s.why)}</span></span><b>${s.pct ? '+' + s.pct + '%' : '+$' + s.amount}</b></div>`).join('')}</div>` : ''}
       </div>
       ${bp.exc.length ? `<div class="warnbox" style="margin-top:10px;"><b>Not included — needs the site visit</b><br>${bp.exc.map(e => '• ' + esc(e)).join('<br>')}</div>` : ''}
       <div class="saybox" style="margin-top:10px;"><div class="saycue">Say this</div><div class="saytext">${esc(CALL.script)}</div></div>`;
  if (big) big.innerHTML = body;
  else if (panel) panel.innerHTML = bp.decline || !bp.tooUnknown ? `<div class="card">${body}</div>` : '';
}

async function finishCall(v) {
  const r = await api(`/leads/${CALL.lead.id}/call/finish`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ answers: CALL.a, outcome: CALL.outcome, callbackWhen: CALL.callbackWhen,
      visitOutcome: CALL.visitOutcome, visitDate: CALL.visitDate, visitPref: CALL.visitPref || '', referredBy: CALL.referredBy }) });
  if (r.error) return toast(r.error);
  state.callStep = 0;
  v.innerHTML = `<div class="card">
    <h2>Call finished${r.declined ? ' — job declined' : ''}</h2>
    <div class="sub">Lead moved to <b>${esc(r.stage)}</b>${r.nextFollowup ? ` · next follow-up ${esc(r.nextFollowup)}` : ''}</div>
    <div class="rule"></div>
    ${r.message ? `<div class="field"><label>Subject (email only)</label><input id="fc_sub" value="${esc(r.subject || '')}"></div>
      <div class="field"><label>Message — edit if you like</label><textarea id="fc_msg" rows="13">${esc(r.message)}</textarea></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button class="btn btn-big" id="fc_wa" style="background:#25D366;color:#fff;">Send on WhatsApp</button>
        <button class="btn btn-blue btn-big" id="fc_em">Email it</button>
        <button class="btn btn-ghost btn-big" id="fc_skip">Don't send</button></div>`
      : '<p class="muted">No message for this outcome.</p><button class="btn btn-blue" id="fc_skip">Back to the lead</button>'}
  </div>`;
  const done = () => { state.leadId = CALL.lead.id; leadConsole(v); };
  const rec = async ch => api(`/leads/${CALL.lead.id}/message`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: ch, stage: r.stage, subject: $('#fc_sub') ? $('#fc_sub').value : '', body: $('#fc_msg').value, to: CALL.lead.email }) });
  const wa = $('#fc_wa'); if (wa) wa.addEventListener('click', async () => {
    const intl = String(CALL.lead.phone || '').replace(/[^\d+]/g, '').replace(/^\+/, '').replace(/^0/, '61');
    window.open(`https://wa.me/${intl}?text=${encodeURIComponent($('#fc_msg').value)}`, '_blank');
    await rec('whatsapp'); toast('Opened WhatsApp — logged'); done();
  });
  const em = $('#fc_em'); if (em) em.addEventListener('click', async () => {
    const res = await rec('email');
    if (res && res.error) return toast(res.error);
    toast('Email sent'); done();
  });
  $('#fc_skip').addEventListener('click', done);
}

// ---------------- LEAD FOLLOW-UP CONSOLE ----------------
const CHAN = { whatsapp: ['WhatsApp', '#25D366'], sms: ['SMS', '#888'], email: ['Email', '#143FB0'], call: ['Call', '#888'], note: ['Note', '#888'] };
async function leadConsole(v) {
  const [leadsData, stageData, history, st] = await Promise.all([
    api('/leads'), api('/leads/stages'), api(`/leads/${state.leadId}/history`), api(`/leads/${state.leadId}/state`)]);
  const stages = stageData.stages || stageData;
  if (!STAGE_PHASE) { STAGE_PHASE = {}; stages.forEach(s => STAGE_PHASE[s.id] = s.phase); }
  const l = (leadsData.leads || []).find(x => x.id === state.leadId);
  if (!l) { state.leadId = null; return leadsTab(v); }
  const stage = state.leadStage || l.stage || 'noanswer';
  const groups = [...new Set(stages.map(s => s.group))];
  v.innerHTML = `<div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
      <div><h2>${esc(l.name || 'Lead')}${l.enquiryRef ? ` <span class="tag enqtag" title="Enquiry reference. Its OneDrive folder carries the same number.">${esc(l.enquiryRef)}</span>` : ''}${l.smallProject ? ' <span class="tag" style="background:var(--warn-soft);color:var(--warn-ink);">SMALL PROJECT</span>' : ''}</h2><div class="sub">${esc(l.address || l.suburb || '')}${l.address && l.suburb && !String(l.address).toLowerCase().includes(String(l.suburb).split(',')[0].toLowerCase()) ? ' · ' + esc(l.suburb) : ''}${l.jobType ? ' · ' + esc(l.jobType) : ''}</div></div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        <button class="btn btn-ghost btn-sm" id="backLeads">← All leads</button>
        ${l.phone ? `<a class="btn btn-blue btn-sm" href="${telHref(l.phone)}" style="text-decoration:none;">📞 Call ${esc(l.phone)}</a>` : ''}
        ${l.quoteNumber ? `<button class="btn btn-ghost btn-sm" id="goQuote">Quote ${esc(l.quoteNumber)}</button><button class="btn btn-ghost btn-sm" id="leadBehaviour" title="How the client has used the link for quote ${esc(l.behaviourQuoteNumber || l.quoteNumber)}, the one they currently hold">Link behaviour</button>`
          : '<button class="btn btn-blue btn-sm" id="toQuote">→ Convert to quote</button>'}
      </div></div>
    <div class="rule"></div>
    <div class="pipe" style="margin-bottom:14px;">
      ${(stageData.phases || []).map(p => `<div class="ph ${p.id === st.phase ? 'on' : ''}" style="${p.id < st.phase ? 'background:var(--ok-soft);border-color:var(--ok-line);' : ''}">
        <div class="n">${p.id < st.phase ? '✓ DONE' : p.id === st.phase ? 'YOU ARE HERE' : 'PHASE ' + p.id}</div>
        <div class="t" style="font-size:11px;">${esc(p.label)}</div>
        ${p.id === st.phase ? `<div class="w">${esc(st.stageLabel)}</div>` : ''}</div>`).join('')}
    </div>
    <div class="grid2" style="margin-bottom:14px;">
      <div class="nextact">
        <div class="k">Next action${st.due ? (st.overdue ? ' — OVERDUE' : ' — due ' + esc(st.due)) : ''}</div>
        <div class="v">${esc(st.nextAction)}</div>
        ${st.gaps.length ? `<div style="font-size:11.5px;color:#f3c0b8;margin-top:7px;">Before ${esc(st.nextPhaseLabel)}: ${st.gaps.map(esc).join(', ')} still needed.</div>`
          : `<div style="font-size:11.5px;color:#9fd8a8;margin-top:7px;">Ready for ${esc(st.nextPhaseLabel || 'the next step')}.</div>`}
        ${st.suggestCloseout ? '<div style="font-size:11.5px;color:#f3d9a0;margin-top:7px;">Two follow-ups sent with no reply — worth closing this one out.</div>' : ''}
      </div>
      <div>
        <button class="btn btn-blue btn-big" id="ld_call" style="width:100%;margin-bottom:9px;">📞 Discovery Call Script</button>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button class="btn btn-ghost btn-sm" id="ld_snooze">😴 Snooze 3 days</button>
          ${!['Won', 'Lost'].includes(l.status) ? '<button class="btn btn-ghost btn-sm" id="ld_hold" title="Put this enquiry away until a date. It comes back by itself.">⏸ Put on hold</button>' : ''}
          ${l.status === 'Lost' ? '<button class="btn btn-blue btn-sm" id="ld_reopen" title="Puts this enquiry back at the step it had reached, with a follow-up due today">↺ Reopen this enquiry</button>' : '<button class="btn btn-ghost btn-sm" id="ld_close">✕ Close this enquiry</button>'}
          <button class="btn btn-ghost btn-big" id="ld_stepback">← Step back</button>
          ${st.phase < 4 ? '<button class="btn btn-ghost btn-big" id="ld_skip">⏭ Skip ahead</button>' : ''}
        </div>
        <div class="legend">Skipping, snoozing and closing are always available — the steps guide you, they don't trap you.</div>
      </div>
    </div>
    <div class="grid2">
      <div>
        <div class="grid2">
          <div class="field"><label>Name</label><input id="ld_name" value="${esc(l.name || '')}"></div>
          <div class="field"><label>Mobile</label><input id="ld_phone" value="${esc(l.phone || '')}"></div>
          <div class="field"><label>Email</label><input id="ld_email" value="${esc(l.email || '')}"></div>
          <div class="field"><label>Site address</label><input id="ld_address" value="${esc(l.address || '')}" placeholder="street, suburb, postcode"></div>
          <div class="field"><label>Suburb</label><input id="ld_suburb" value="${esc(l.suburb || '')}" placeholder="filled from the address if blank"></div>
          <div class="field"><label>Job type</label><input id="ld_job" value="${esc(l.jobType || '')}" placeholder="e.g. turf and driveway"></div>
          <div class="field"><label>Next follow-up</label><input id="ld_next" type="date" value="${esc(l.nextFollowup || '')}"></div>
        </div>
        <div class="field"><label>Notes</label><textarea id="ld_notes" rows="2">${esc(l.notes || '')}</textarea></div>
        <button class="btn btn-ghost btn-sm" id="ld_save">Save details</button>
      </div>
      <div>
        <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.5px;color:var(--grey);margin-bottom:6px;">Where you're up to</div>
        ${groups.map(g => `<div style="margin-bottom:7px;"><span class="muted" style="font-size:9.5px;text-transform:uppercase;letter-spacing:.4px;">${esc(g)}</span><br>
          ${stages.filter(s => s.group === g).map(s => `<span class="step ${s.id === stage ? 'on' : ''}" data-stage="${s.id}" title="${esc(s.when)}">${esc(s.label)}</span>`).join('')}</div>`).join('')}
      </div>
    </div>
    <div id="estPanel"></div>
    <div id="filesPanel"></div>
    <div id="answersPanel"></div>
    <div id="docsPanel"></div>
    <div class="rule" style="margin-top:14px;"></div>
    <div class="grid2">
      <div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
          <div class="field" style="margin:0;flex:1;min-width:130px;"><label>Date (if needed)</label><input id="ms_date" type="date"></div>
          <div class="field" style="margin:0;flex:1;min-width:110px;"><label>Time (call-backs only)</label><input id="ms_time" placeholder="9:00am"></div>
        </div>
        <div class="field"><label>Subject (email only)</label><input id="ms_subject"></div>
        <div class="field"><label>Message <span class="muted" style="text-transform:none;letter-spacing:0;font-weight:500;">— email and WhatsApp</span></label><textarea id="ms_body" rows="11"></textarea></div>
        <div class="field"><label>Short version <span class="muted" style="text-transform:none;letter-spacing:0;font-weight:500;">— SMS</span> <span class="muted" id="ms_smsn" style="text-transform:none;letter-spacing:0;font-weight:500;float:right;"></span></label><textarea id="ms_smsbody" rows="3" maxlength="600"></textarea></div>
        <div id="ms_warn" class="legend"></div>
      </div>
      <div>
        <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.5px;color:var(--grey);margin-bottom:6px;">Send it</div>
        <div style="display:flex;gap:7px;flex-wrap:wrap;margin-bottom:12px;">
          <button class="btn" id="ms_wa" style="background:#25D366;color:#fff;">WhatsApp</button>
          <button class="btn btn-blue" id="ms_email">Email</button>
          <button class="btn btn-ghost" id="ms_sms">SMS</button>
          <button class="btn btn-ghost" id="ms_call">📞 Log a call</button>
          <button class="btn btn-ghost" id="ms_sample" title="Loads the sample-quote message above — then send it with WhatsApp, Email or SMS">📱 Sample quote</button>
          <button class="btn btn-ghost" id="ms_notfit" title="Loads a polite decline. Sending it closes the enquiry as Not a fit">Not a fit</button>
        </div>
        <div class="legend" style="margin-bottom:12px;">The message above is written for the step this lead is on. Email is sent from here with your signature. WhatsApp opens on your phone with your name and number added. SMS sends the short version.</div>
        <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.5px;color:var(--grey);margin-bottom:6px;">History</div>
        ${(st.historyGaps || []).map(g => `<div class="emailbar failed" style="margin-bottom:8px;"><b>Quote ${esc(g.quoteNumber)} is marked sent (${esc(sydTime(g.sentAt))}) but its email is not in this History.</b> <button class="btn btn-ghost btn-sm" data-hfix="${esc(g.quoteId)}" style="margin-left:6px;">Add it from the quote's sent record</button></div>`).join('')}
        <div class="timeline" id="leadTimeline">
          ${history.length ? history.map(m => {
            // Short entries render as before. Long ones get "Read more", expanding to the
            // FULL text with line breaks kept — the whole email, not the first 90 chars.
            const clip = txt => {
              const t = String(txt || ''); if (!t) return '';
              if (t.length <= 90) return `<div class="muted" style="font-size:10.5px;margin-top:2px;white-space:pre-wrap;">${esc(t)}</div>`;
              return `<div class="muted tlBody" style="font-size:10.5px;margin-top:2px;">
                <span class="tlShort">${esc(t.slice(0, 90))}… <a href="#" class="tlMore" style="color:var(--blue);font-weight:700;">Read more</a></span>
                <span class="tlFull" style="display:none;white-space:pre-wrap;">${esc(t)}
                <br><a href="#" class="tlLess" style="color:var(--blue);font-weight:700;">Show less</a></span></div>`;
            };
            const opened = m.opens ? (m.opens.count ? `<span class="tag tag-accepted" title="first ${esc(sydTime(m.opens.first))}${m.opens.country ? ' · ' + esc(m.opens.country) : ''}">opened ${m.opens.count}×</span>` : '<span class="tag tag-superseded" title="No open recorded yet. Some mail apps block or pre-load images, so treat this as indicative.">not opened</span>') : '';
            return `<div class="tl" style="--c:${(CHAN[m.channel] || CHAN.note)[1]};">
            <b>${esc(sydTime(m.at))}</b> — ${esc((CHAN[m.channel] || CHAN.note)[0])}${m.outcome === 'sent' ? ' sent' : ''} ${m.outcome === 'failed' ? `<span class="tag tag-fail" title="${esc(m.failReason || '')}">${m.bounce ? 'BOUNCED' : 'FAILED · not sent'}</span>` : ''}${m.outcome === 'sent' && m.bounce ? `<span class="tag tag-rem" title="${esc(m.failReason || '')}">delayed</span>` : ''}${m.backfilled ? '<span class="tag tag-superseded" title="This email went out before quote emails carried a tracking image, so opens cannot be shown.">opens not tracked</span>' : ''} ${opened}
            ${m.sentBy ? `<span class="muted"> · ${esc(m.sentBy)}</span>` : ''}
            ${m.subject ? `<div class="muted" style="font-size:10.5px;margin-top:2px;"><b>${esc(m.subject)}</b></div>` : ''}
            ${m.failReason ? `<div style="font-size:10.5px;margin-top:2px;color:var(--red);font-weight:700;">${esc(m.failReason)}</div>` : ''}
            ${clip(m.body)}${clip(m.note)}</div>`; }).join('')
            : '<div class="muted" style="font-size:11.5px;">Nothing sent yet.</div>'}
        </div>
      </div>
    </div></div>`;

  $('#backLeads').addEventListener('click', () => { state.leadId = null; state.leadStage = null; leadsTab(v); });
  const tlEl = $('#leadTimeline');
  v.querySelectorAll('[data-hfix]').forEach(bt => bt.addEventListener('click', async () => {
    const r = await api(`/quotes/${bt.dataset.hfix}/history-fix`, { method: 'POST' });
    toast(r.ok ? 'Added to History' : (r.error || 'Could not add it')); leadConsole(v);
  }));
  if (tlEl) tlEl.addEventListener('click', e => {
    const more = e.target.closest('.tlMore'), less = e.target.closest('.tlLess');
    if (!more && !less) return;
    e.preventDefault();
    const body = e.target.closest('.tlBody');
    body.querySelector('.tlShort').style.display = more ? 'none' : '';
    body.querySelector('.tlFull').style.display = more ? '' : 'none';
  });
  const lb = $('#leadBehaviour'); if (lb) lb.addEventListener('click', () => openBehaviour(l.behaviourQuoteId || l.latestQuoteId || l.quoteId));
  const gq = $('#goQuote'); if (gq) gq.addEventListener('click', () => { state.tab = 'quotes'; state.quoteId = l.latestQuoteId || l.quoteId; state.leadId = null; shell(); });
  const tq = $('#toQuote'); if (tq) tq.addEventListener('click', () => convertDialog(l, async fromQuoteId => {
    const r = await api('/leads/' + l.id + '/convert', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fromQuoteId ? { fromQuoteId } : {}) });
    if (r.error) return toast(r.error);
    state.leadId = null; state.tab = 'quotes'; state.quoteId = r.quoteId; toast('Quote ' + r.quoteNumber + (fromQuoteId ? ' created as a copy — confirm the review list before sending' : ' created')); shell();
  }));
  $('#ld_save').addEventListener('click', async () => {
    await api('/leads/' + l.id, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: $('#ld_name').value, phone: $('#ld_phone').value, email: $('#ld_email').value,
        address: $('#ld_address').value, suburb: $('#ld_suburb').value, jobType: $('#ld_job').value, notes: $('#ld_notes').value,
        nextFollowup: $('#ld_next').value || null }) });
    toast('Saved'); leadConsole(v);
  });
  $('#ld_call').addEventListener('click', () => { state.callStep = 0; state.precallDone = false; callScreen(v); });
  $('#ld_snooze').addEventListener('click', async () => {
    const r = await api(`/leads/${l.id}/snooze`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ days: 3 }) });
    toast('Snoozed until ' + r.until); leadConsole(v);
  });
  const lh = $('#ld_hold');
  if (lh) {
    const who = { leadId: l.id, name: l.name, sub: [l.suburb || l.address, l.quoteNumber ? 'quote ' + l.quoteNumber : ''].filter(Boolean).join(' · ') };
    const again = () => { if (LEAD_DRAWER.body && v === LEAD_DRAWER.body) { closeLeadDrawer(); } else leadConsole(v); };
    lh.addEventListener('click', () => holdDialog(who, again));
    api('/holds').then(hd => {
      const h = ((hd && hd.holds) || []).find(x => x.leadId === l.id);
      if (!h || !$('#ld_hold')) return;
      const host = $('#ld_hold').parentElement;
      $('#ld_hold').remove();
      host.insertAdjacentHTML('afterend', h.id ? holdBanner(h) : `<div class="holdbar"><div><b>Parked with no date</b><br><span class="muted">Set a date so it comes back by itself.</span></div><div class="btns"><button class="btn btn-blue btn-sm" data-holdedit>Set a date</button></div></div>`);
      const bar = host.parentElement.querySelector('.holdbar');
      bar.querySelector('[data-holdedit]').addEventListener('click', () => holdDialog(h.id ? { ...who, hold: h } : who, () => leadConsole(v)));
      const w = bar.querySelector('[data-holdwake]'); if (w) w.addEventListener('click', () => holdWake(h.id, l.name, () => leadConsole(v)));
    }).catch(() => {});
  }
  const reo = $('#ld_reopen'); if (reo) reo.addEventListener('click', async () => {
    reo.disabled = true;
    const r = await api(`/leads/${l.id}/reopen`, { method: 'POST' });
    if (r.error) { reo.disabled = false; return toast(r.error); }
    toast(`Reopened — back at "${r.label}"`); state.leadStage = null; leadConsole(v);
  });
  if ($('#ld_close')) $('#ld_close').addEventListener('click', async () => {
    const co = await api(`/leads/${l.id}/closeout`);
    if (co.error) return toast(co.error);
    const bg = document.createElement('div'); bg.className = 'modal-bg';
    const pick = co.suggested || (co.canEmail ? 'fit' : 'nocontact');
    const bpLine = co.ballpark ? `Ballpark on record: <b>$${co.ballpark.lo.toLocaleString()} – $${co.ballpark.hi.toLocaleString()}</b>${co.suggested ? ` → suggested <b>${esc((co.reasons.find(r => r.id === co.suggested) || {}).label || '')}</b> (under $${co.thresholds.small.toLocaleString()} / over $${co.thresholds.large.toLocaleString()}, set in Settings)` : ''}.` : 'No ballpark on record.';
    bg.innerHTML = `<div class="modal" style="max-width:640px;">
      <h2 style="margin:0 0 3px;">Close this enquiry</h2>
      <div class="sub">${bpLine} It stays on record and can be stepped back.</div><div class="rule"></div>
      <div class="field"><label>Reason</label><div class="chips" id="co_reasons">${co.reasons.map(r => `<span class="chip ${r.id === pick ? 'on' : ''}" data-r="${r.id}">${esc(r.label)}</span>`).join('')}</div></div>
      <div class="field" id="co_noteWrap" style="display:none;"><label>Note (goes on the record, not to the client)</label><input id="co_note" placeholder="e.g. wants a pool first"></div>
      <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:700;margin:6px 0 8px;cursor:pointer;"><input type="checkbox" id="co_send" ${co.canEmail ? 'checked' : 'disabled'} style="width:auto;"> Send a close-out email${co.canEmail ? ` to ${esc(co.email)}` : ' (no email on this lead)'}</label>
      <div id="co_mail">
        <div class="field"><label>Subject</label><input id="co_subject"></div>
        <div class="field"><label>Message (edit freely; your signature is added underneath)</label><textarea id="co_body" rows="12"></textarea></div>
      </div>
      <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:700;margin:10px 0 8px;cursor:pointer;"><input type="checkbox" id="co_sms" ${co.canSms ? 'checked' : 'disabled'} style="width:auto;"> <span>Send a close-out text${co.canSms ? ` to ${esc(co.phone)}` : ` (${esc(co.smsWhy || 'not available')})`}${co.canSms && co.smsWhy ? ` <span class="muted" style="font-weight:500;">· ${esc(co.smsWhy)}</span>` : ''}</span></label>
      <div id="co_smsBox">
        <div class="field"><label>Text (edit freely; the wording for each reason is in Editor → Settings → Text messages)</label><textarea id="co_smsBody" rows="7"></textarea><div class="muted" id="co_smsN" style="font-size:11px;margin-top:3px;"></div></div>
      </div>
      <div id="co_err" style="color:var(--red);font-size:12px;"></div>
      <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px;">
        <button class="btn btn-ghost" id="co_cancel">Cancel</button>
        <button class="btn btn-danger" id="co_go">Close enquiry</button></div></div>`;
    document.body.appendChild(bg);
    let reason = pick;
    const smsCb = bg.querySelector('#co_sms'), smsBox = bg.querySelector('#co_smsBox'), smsBody = bg.querySelector('#co_smsBody');
    const smsN = () => { const n = smsBody.value.length; const el = bg.querySelector('#co_smsN'); el.textContent = `${n} characters · ${n <= 160 ? 1 : Math.ceil(n / 153)} text${n <= 160 ? '' : 's'}`; };
    const fill = () => { const t = co.templates[reason] || co.templates.other; bg.querySelector('#co_subject').value = t.subject; bg.querySelector('#co_body').value = t.body; bg.querySelector('#co_noteWrap').style.display = reason === 'other' ? '' : 'none';
      smsBody.value = (co.texts || {})[reason] || (co.texts || {}).other || ''; smsN(); };
    fill();
    smsBody.addEventListener('input', smsN);
    const syncSms = () => { smsBox.style.display = smsCb.checked ? '' : 'none'; }; smsCb.addEventListener('change', syncSms); syncSms();
    bg.querySelectorAll('#co_reasons .chip').forEach(c => c.addEventListener('click', () => { bg.querySelectorAll('#co_reasons .chip').forEach(x => x.classList.remove('on')); c.classList.add('on'); reason = c.dataset.r; fill(); }));
    const sendCb = bg.querySelector('#co_send'); const mailBox = bg.querySelector('#co_mail');
    const syncMail = () => { mailBox.style.display = sendCb.checked ? '' : 'none'; }; sendCb.addEventListener('change', syncMail); syncMail();
    bg.querySelector('#co_cancel').addEventListener('click', () => bg.remove());
    bg.querySelector('#co_go').addEventListener('click', async () => {
      const go = bg.querySelector('#co_go'); go.disabled = true; go.textContent = sendCb.checked || smsCb.checked ? 'Sending…' : 'Closing…';
      const r = await api(`/leads/${l.id}/close`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason, note: bg.querySelector('#co_note').value, sendEmail: sendCb.checked, subject: bg.querySelector('#co_subject').value, body: bg.querySelector('#co_body').value, sendSms: smsCb.checked, sms: smsBody.value }) });
      if (r.error) { go.disabled = false; go.textContent = 'Close enquiry'; bg.querySelector('#co_err').textContent = r.error + (r.hint ? ' ' + r.hint : ''); return; }
      bg.remove(); toast('Enquiry closed' + (r.emailed || r.texted ? ', ' + [r.emailed && 'email', r.texted && 'text'].filter(Boolean).join(' and ') + ' sent' : '') + (r.textError ? '. The text was NOT sent: ' + r.textError : '')); state.leadId = null; leadsTab(v);
    });
  });
  const sb = $('#ld_stepback'); if (sb) sb.addEventListener('click', async () => {
    const r = await api(`/leads/${l.id}/stepback`, { method: 'POST' });
    if (r.error) return toast(r.error);
    toast('Moved back to ' + r.label); leadConsole(v);
  });
  const skip = $('#ld_skip'); if (skip) skip.addEventListener('click', async () => {
    const target = st.phase === 1 ? 'details' : st.phase === 2 ? 'propose' : 'aftervisit';
    await api(`/leads/${l.id}/stage`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stage: target }) });
    toast('Moved ahead'); leadConsole(v);
  });
  v.querySelectorAll('[data-stage]').forEach(b => b.addEventListener('click', () => { state.leadStage = b.dataset.stage; loadMsg(); paintStage(b.dataset.stage); }));
  function paintStage(id) { v.querySelectorAll('[data-stage]').forEach(x => x.classList.toggle('on', x.dataset.stage === id)); }

  // The online estimator: code, what the client did with it, and the signal.
  // v63: the 48-hour estimate reminder for this lead: what it says, and a way to send it now.
  const nudgeDialog = async () => {
    const N = await api(`/leads/${l.id}/estimate/nudge`); if (N.error) return toast(N.error);
    const bg = document.createElement('div'); bg.className = 'modal-bg';
    bg.innerHTML = `<div class="modal" style="max-width:620px;"><h2 style="margin:0 0 3px;">Estimate reminder: barely started</h2>
      <div class="sub">Sent by itself, once, 48 hours after the client opened the estimate (or after the enquiry if they never opened it), when 25% or less is filled in. This client: ${N.pct}% filled in, ${esc(N.why)}${N.dueAt && N.state === 'waiting' ? ', goes ' + esc(sydTime(N.dueAt)) : ''}.</div><div class="rule"></div>
      <div class="alab">Email${N.canEmail ? '' : ' (no email on this lead: not sent)'}</div><div style="font-weight:700;font-size:12.5px;margin-bottom:4px;">${esc(N.message.subject)}</div><pre class="nudgepre">${esc(N.message.body)}</pre>
      <div class="alab" style="margin-top:10px;">Text${N.canText ? '' : ' (no mobile on this lead: not sent)'}</div><pre class="nudgepre">${esc(N.message.sms)}</pre>
      <div class="muted" style="font-size:11.5px;margin-top:6px;">The text wording is in Editor → Settings → Text messages, where this reminder can also be switched off.</div>
      <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px;"><button class="btn btn-ghost" id="ng_x">Close</button>${N.state !== 'sent' && (N.canEmail || N.canText) ? '<button class="btn btn-blue" id="ng_go">Send it now</button>' : ''}</div></div>`;
    document.body.appendChild(bg);
    bg.addEventListener('click', e => { if (e.target === bg) bg.remove(); });
    bg.querySelector('#ng_x').addEventListener('click', () => bg.remove());
    const go = bg.querySelector('#ng_go'); if (go) go.addEventListener('click', async () => {
      go.disabled = true; go.textContent = 'Sending…';
      const r = await api(`/leads/${l.id}/estimate/nudge`, { method: 'POST' });
      if (r.error) { go.disabled = false; go.textContent = 'Send it now'; return toast(r.error); }
      bg.remove(); toast('Reminder sent by ' + r.sent.filter(x => x.ok).map(x => x.channel).join(' and ')); leadConsole(v);
    });
  };
  api(`/leads/${l.id}/estimate`).then(E => {
    const box = document.getElementById('estPanel'); if (!box) return;
    const when = t => t ? sydTime(t) : '';
    const codeLine = E.code
      ? `<b style="font-size:20px;letter-spacing:6px;">${esc(E.code)}</b> <span class="muted">${E.live ? 'valid to ' + esc(String(E.expires).slice(0, 10)) : 'expired ' + esc(String(E.expires).slice(0, 10))}</span>`
      : `<span class="muted">${E.canInvite ? 'No code sent yet.' : 'No email on the lead, so no code could be sent.'}</span>`;
    const bp = E.ballpark ? (E.ballpark.decline ? 'declined on access' : E.ballpark.tooUnknown ? 'too little known for a number' : `$${(E.ballpark.lo || 0).toLocaleString()} – $${(E.ballpark.hi || 0).toLocaleString()} inc GST`) : '';
    box.innerHTML = `<div class="card" style="margin:12px 0 0;">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
        <div><h2>Online estimator <span class="signal sig-${E.signal}" title="${esc(E.why || '')}">${SIG_LABEL[E.signal] || E.signal}</span></h2>
          <div class="sub">${esc(E.why || '')}${E.invited ? ' · invited ' + esc(when(E.invitedAt)) : ''}</div></div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          ${E.enabled === false ? '<span class="tag tag-superseded" title="Turn it on in Editor → Settings → Online estimator">ESTIMATOR OFF</span>' : ''}
          ${E.email && E.email.pending ? `<button class="btn btn-ghost btn-sm" id="estCancel">✕ Cancel scheduled email</button>` : ''}
          <button class="btn ${E.invited ? 'btn-ghost' : 'btn-blue'} btn-sm" id="estInvite" ${E.enabled === false ? 'disabled' : ''}>${E.email && E.email.pending ? '✉ Send the code now' : E.invited ? '↻ Resend the code' : '✉ Send the estimator code'}</button>
        </div></div>
      <div class="rule"></div>
      <div class="grid2">
        <div>
          <div class="alab">Access code</div><div style="margin-bottom:10px;">${codeLine}</div>
          <table class="kv">
            <tr><td class="muted" style="width:42%;">Code email</td><td>${E.email && E.email.pending ? `<span class="tag tag-draft">scheduled</span> goes at ${esc(when(E.email.pending.dueAt))} unless the lead is contacted first`
              : E.email && E.email.sent ? `sent ${esc(when(E.email.lastSentAt))}${E.email.sent > 1 ? ` (${E.email.sent}×)` : ''} · ${E.email.opens ? `<span class="tag tag-accepted">opened ${E.email.opens}×</span> first ${esc(when(E.email.firstOpen))}${E.email.country ? ' · ' + esc(E.email.country) : ''}` : '<span class="tag tag-superseded">not opened</span>'} · code ${E.opens ? 'used' : 'not used'}`
              : '<span class="muted">not sent</span>'}</td></tr>
            <tr><td class="muted">Status</td><td>${esc(E.status || 'not started')}</td></tr>
            <tr><td class="muted">Answered</td><td>${E.answered} of ${E.total} questions${E.versions ? ` · completed ${E.versions}×` : ''}</td></tr>
            ${E.nudge && E.invited ? `<tr><td class="muted" title="One email and one text, 48 hours after the client opened the estimate (or after the enquiry if they never opened it), when 25% or less is filled in.">48-hour reminder</td><td>${
              E.nudge.state === 'sent' ? `<span class="tag tag-accepted">sent</span> ${esc(when(E.nudge.sentAt))} ${esc(E.nudge.how || '')}`
              : E.nudge.state === 'waiting' ? `<span class="tag tag-draft">scheduled</span> ${esc(when(E.nudge.dueAt))} · ${E.nudge.pct}% filled in, ${esc(E.nudge.why)}`
              : E.nudge.state === 'due' ? `<span class="tag tag-draft">due</span> goes in the next few minutes (9 am to 6 pm)`
              : `<span class="muted">not needed: ${esc(E.nudge.why)}</span>`} <a href="#" id="estNudgeView" style="white-space:nowrap;">See the message</a></td></tr>` : ''}
            ${bp ? `<tr><td class="muted">Ballpark shown</td><td>${esc(bp)}${E.history.length && E.history[E.history.length - 1].emailed ? ' · emailed' : ''}</td></tr>` : ''}
            ${E.reaction ? `<tr><td class="muted">Reaction</td><td>${esc(E.reaction)}</td></tr>` : ''}
            ${E.changed && E.changed.length ? `<tr><td class="muted">Changed since last time</td><td style="color:var(--amber);font-weight:700;">${E.changed.map(esc).join(', ')}</td></tr>` : ''}
            ${E.notes ? `<tr><td class="muted">Their notes</td><td style="white-space:pre-wrap;">${esc(E.notes)}</td></tr>` : ''}
          </table>
          ${E.history.length > 1 ? `<div class="legend">Versions: ${E.history.map(h => `v${h.n} ${esc(when(h.at))}${h.changed.length ? ' (' + h.changed.map(esc).join(', ') + ')' : ''}`).join(' · ')}</div>` : ''}
        </div>
        <div>
          <div class="alab">Sessions · ${E.opens} · ${esc(E.activeLabel)} in total</div>
          ${E.sessions.length ? `<table class="kv">${E.sessions.slice(0, 8).map(x => `<tr><td class="muted" style="white-space:nowrap;width:38%;">${esc(when(x.startedAt))}<br><span style="font-size:10px;">${esc(x.device)}${x.city ? ' · ' + esc(x.city) : ''} · ${esc(x.activeLabel)}</span></td><td style="font-size:11.5px;">${esc(x.summary)}</td></tr>`).join('')}</table>`
            : '<p class="muted" style="font-size:11.5px;">Not opened yet.</p>'}
        </div>
      </div></div>`;
    const ec = document.getElementById('estCancel'); if (ec) ec.addEventListener('click', async () => {
      await api(`/leads/${l.id}/estimate/cancel`, { method: 'POST' }); toast('Scheduled code email cancelled'); leadConsole(v);
    });
    { const nv = document.getElementById('estNudgeView'); if (nv) nv.addEventListener('click', e => { e.preventDefault(); nudgeDialog(); }); }
    document.getElementById('estInvite').addEventListener('click', async () => {
      let email = l.email;
      if (!E.canInvite) { email = prompt('Email address to send the code to:'); if (!email) return; }
      const r = await api(`/leads/${l.id}/estimate/invite`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }) });
      if (r.error) return toast(r.error);
      toast('Code ' + r.code + ' sent'); leadConsole(v);
    });
  }).catch(() => {});

  leadFilesPanel(l.id);

  // What the client told us — and how the quote compares.
  api(`/leads/${l.id}/answers`).then(A => {
    const box = document.getElementById('answersPanel'); if (!box) return;
    // Say so when the answers cannot be read, instead of leaving a gap where they belong.
    if (!A || A.error) { box.innerHTML = `<div class="card" style="margin:12px 0 0;"><h2>What they told us</h2><p class="muted">The answers could not be loaded${A && A.error ? ': ' + esc(A.error) : ''}. Reload the page; if it still fails, tell Claude which lead.</p></div>`; return; }
    if (!A.hasCall) return;
    const cmp = A.compare;
    const flagged = cmp ? cmp.onQuote.filter(x => x.status !== 'ok').length + cmp.missing.length : 0;
    box.innerHTML = `<div class="card" style="margin:12px 0 0;">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
        <div><h2>What they told us${A.online ? ' (online estimate)' : ' on the call'}</h2>
          <div class="sub">Captured ${A.rows.length} answers${cmp ? ' · checked against quote ' + esc(cmp.quoteNumber) : ''}${A.partial ? ' · <b style="color:var(--amber);">they answered online but have not opened the ballpark yet</b>' : ''}</div>
          ${A.unanswered && A.unanswered.length ? `<div class="legend" style="margin-top:4px;">Left blank online, ask on the call: ${A.unanswered.map(esc).join(', ')}</div>` : ''}</div>
        ${cmp ? `<a class="btn btn-ghost btn-sm" href="/admin#quote-${cmp.quoteId}" target="_blank" id="openQuoteTab">Open the quote in a new tab ↗</a>` : ''}
      </div><div class="rule"></div>
      <div class="grid2">
        <div><table class="kv">${A.rows.map(r => `<tr><td class="muted" style="width:42%;">${esc(r.k)}</td><td>${esc(r.v)}</td></tr>`).join('')}</table></div>
        <div>${cmp ? `
          <div class="alab">Quote ${esc(cmp.quoteNumber)} — ${money(cmp.totalIncGst)} inc GST</div>
          <table class="kv">${cmp.onQuote.map(x => `<tr><td style="width:30%;"><b>${esc(x.code)}</b></td>
            <td>${esc(x.name)}<br><span style="font-size:10.5px;color:${x.status === 'ok' ? 'var(--green)' : 'var(--amber)'};">
            ${x.status === 'ok' ? '✓ matches the call' : x.status === 'differs' ? '⚠ ' + esc(x.qtyNote) : '⚠ not discussed on the call'}</span></td></tr>`).join('')}
            ${cmp.missing.map(c => `<tr><td><b>${esc(c)}</b></td><td><span style="font-size:10.5px;color:var(--red);">⚠ discussed on the call but missing from the quote</span></td></tr>`).join('')}
          </table>
          <div class="${cmp.inBallpark ? 'good' : 'warnbox'}" style="margin-top:10px;">
            ${cmp.inBallpark ? `<b>Inside the ballpark</b> you gave — ${money(cmp.ballparkLo)}–${money(cmp.ballparkHi)}.`
              : `<b>Outside the ballpark</b> you gave on the phone (${money(cmp.ballparkLo)}–${money(cmp.ballparkHi)}). Worth a word before it goes out.`}
          </div>
          ${cmp.excludedOnCall.length ? `<div class="legend">Excluded from the ballpark: ${cmp.excludedOnCall.map(esc).join('; ')}</div>` : ''}
          ${flagged ? `<div class="legend" style="color:var(--red);"><b>${flagged} thing${flagged === 1 ? '' : 's'} to check before sending.</b></div>` : ''}`
        : '<p class="muted">No quote built yet.</p>'}</div>
      </div></div>`;
    const oq = document.getElementById('openQuoteTab');
    if (oq) oq.addEventListener('click', e => { e.preventDefault(); window.open(location.pathname + '?quote=' + cmp.quoteId, '_blank'); });
  }).catch(e => { const box = document.getElementById('answersPanel'); if (box) box.innerHTML = `<div class="card" style="margin:12px 0 0;"><h2>What they told us</h2><p class="muted">The answers could not be shown (${esc(String((e && e.message) || e))}). Tell Claude which lead this is.</p></div>`; });

  // Documents panel — only once the discovery call has happened.
  if (st.phase >= 2 && st.phase <= 3) {
    const dd = await api(`/leads/${l.id}/docs`);
    $('#docsPanel').innerHTML = `<div class="card" style="margin:12px 0 0;padding:14px;">
      <h2>Step 3 — Documentation</h2>
      <div class="sub">Save to OneDrive as <b>${esc(dd.fileName)}</b> — same naming as your existing files.</div>
      <div class="rule"></div>
      ${dd.expected.length ? dd.expected.map(e => `<label class="checkrow"><input type="checkbox" data-doc="${e.key}" ${dd.received.includes(e.key) ? 'checked' : ''} style="width:auto;"> ${esc(e.label)}</label>`).join('')
        : '<p class="muted">The client said they have no drawings. You can still book the visit.</p>'}
      <div class="field" style="margin-top:9px;"><label>How did they arrive?</label>
        <select id="doc_ch"><option value="">—</option><option value="email" ${dd.channel === 'email' ? 'selected' : ''}>Email</option>
        <option value="whatsapp" ${dd.channel === 'whatsapp' ? 'selected' : ''}>WhatsApp</option></select></div>
      <div class="field"><label>Note</label><input id="doc_note" value="${esc(dd.note || '')}" placeholder="e.g. hydraulic still to come"></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button class="btn btn-ghost" id="doc_save">Save</button>
        <button class="btn btn-blue" id="doc_all" ${dd.expected.length && !dd.allIn ? '' : ''}>All drawings in — reply &amp; book the Friday</button>
      </div></div>`;
    const collect = () => [...document.querySelectorAll('[data-doc]')].filter(c => c.checked).map(c => c.dataset.doc);
    $('#doc_save').addEventListener('click', async () => {
      await api(`/leads/${l.id}/docs`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ received: collect(), channel: $('#doc_ch').value, note: $('#doc_note').value }) });
      toast('Saved'); leadConsole(v);
    });
    $('#doc_all').addEventListener('click', async () => {
      await api(`/leads/${l.id}/docs`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ received: collect(), channel: $('#doc_ch').value, note: $('#doc_note').value, allIn: true }) });
      const rep = await api(`/leads/${l.id}/docs/reply`);
      state.leadStage = 'docsin';
      leadConsole(v).then(() => {
        setTimeout(() => { const b = $('#ms_body'); if (b) { b.value = rep.body; const s = $('#ms_subject'); if (s) s.value = rep.subject; toast('Reply ready — offering the next two Fridays'); } }, 300);
      });
    });
  }

  // Set by "Not a fit": the NEXT send closes the lead. Cleared whenever another message is
  // loaded, so an unrelated follow-up can never close an enquiry by accident. Declared
  // before loadMsg, which clears it and runs immediately below.
  let closeAs = null;
  let msg = {};
  // One text is 160 characters; a longer one is charged as two or more.
  const smsCount = () => { const n = $('#ms_smsbody').value.length; const el = $('#ms_smsn'); if (el) { el.textContent = `${n} characters · ${n <= 160 ? 1 : Math.ceil(n / 153)} text${n <= 160 ? '' : 's'}`; el.style.color = n > 160 ? 'var(--amber)' : ''; } };
  $('#ms_smsbody').addEventListener('input', smsCount);
  async function loadMsg() {
    const qs = new URLSearchParams({ stage: state.leadStage || stage });
    if ($('#ms_date').value) qs.set('date', $('#ms_date').value);
    if ($('#ms_time').value) qs.set('time', $('#ms_time').value);
    closeAs = null;
    msg = await api(`/leads/${l.id}/message?` + qs.toString());
    $('#ms_subject').value = msg.subject || '';
    $('#ms_body').value = msg.body || '';
    $('#ms_smsbody').value = msg.sms || ''; smsCount();
    const w = [];
    if (!msg.phoneOk) w.push('No usable mobile number — WhatsApp and SMS are unavailable.');
    if (!msg.emailOk) w.push('No email address on this lead.');
    $('#ms_warn').innerHTML = w.length ? `<span style="color:var(--red);">${w.map(esc).join('<br>')}</span>` : '';
    $('#ms_wa').style.opacity = msg.phoneOk ? '1' : '.4';
    $('#ms_sms').style.opacity = msg.phoneOk ? '1' : '.4';
  }
  ['ms_date', 'ms_time'].forEach(id => $('#' + id).addEventListener('change', loadMsg));
  await loadMsg();

  const record = async (channel, extra) => {
    await api(`/leads/${l.id}/message`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel, stage: state.leadStage || stage, subject: $('#ms_subject').value,
        body: channel === 'sms' ? ($('#ms_smsbody').value || $('#ms_body').value) : $('#ms_body').value, nextFollowup: $('#ld_next').value || null, ...extra, ...(closeAs || {}) }) });
  };
  $('#ms_wa').addEventListener('click', async () => {
    if (!msg.phoneOk) return toast('Add a mobile number first');
    // Rebuild the link from the edited text, not the original template.
    const intl = String(l.phone).replace(/[^\d+]/g, '').replace(/^\+/, '').replace(/^0/, '61');
    // WhatsApp has no signature of its own, so the sender's name and number are added
    // unless the message already ends with them.
    const waText = $('#ms_body').value.trim(), so = msg.signoff || '';
    window.open(`https://wa.me/${intl}?text=${encodeURIComponent(so && !waText.endsWith(so) ? waText + '\n\n' + so : waText)}`, '_blank');
    await record('whatsapp'); toast('Opened WhatsApp — logged against this lead'); leadConsole(v);
  });
  $('#ms_sms').addEventListener('click', async () => {
    if (!msg.phoneOk) return toast('Add a mobile number first');
    // When texting from the tool is switched on, the text goes out under the business name
    // and is logged. Otherwise it opens the phone's own Messages app, as it always has.
    const st = await api('/sms/status').catch(() => null);
    if (st && st.configured && st.mode !== 'off') {
      const smsText = ($('#ms_smsbody').value || $('#ms_body').value).trim();
      if (!smsText) return toast('Write the message first');
      if (smsText.length > 320 && !confirm(`This text is ${smsText.length} characters, which sends as ${Math.ceil(smsText.length / 153)} texts. Send it anyway?`)) return;
      const btn = $('#ms_sms'), label = btn.textContent; btn.disabled = true; btn.textContent = 'Sending…';
      const r = await api(`/leads/${l.id}/message`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: 'sms', send: true, stage: state.leadStage || stage, body: smsText, nextFollowup: $('#ld_next').value || null, ...(closeAs || {}) }) });
      btn.disabled = false; btn.textContent = label;
      if (r.error) return toast(r.error + (r.hint ? ' ' + r.hint : ''));
      toast('Text sent'); return leadConsole(v);
    }
    window.open(`sms:${String(l.phone).replace(/[^\d+]/g, '')}?&body=${encodeURIComponent($('#ms_smsbody').value || $('#ms_body').value)}`, '_self');
    await record('sms'); toast('Opened Messages — logged'); leadConsole(v);
  });
  $('#ms_email').addEventListener('click', async () => {
    const btn = $('#ms_email'); btn.disabled = true; btn.textContent = 'Sending…';
    const r = await api(`/leads/${l.id}/message`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'email', stage: state.leadStage || stage, to: $('#ld_email').value,
        subject: $('#ms_subject').value, body: $('#ms_body').value, nextFollowup: $('#ld_next').value || null, ...(closeAs || {}) }) });
    btn.disabled = false; btn.textContent = 'Email';
    if (r.error) return toast(r.error);
    toast('Email sent'); leadConsole(v);
  });
  $('#ms_notfit').addEventListener('click', async () => {
    const r = await api(`/leads/${l.id}/not-a-fit-message`);
    if (r.error) return toast(r.error);
    $('#ms_subject').value = r.subject; $('#ms_body').value = r.message; autosize($('#ms_body'));
    $('#ms_smsbody').value = ''; smsCount();
    closeAs = { stage: 'closeout', status: 'Lost', reason: 'Not a fit', nextFollowup: null };
    $('#ms_warn').innerHTML = '<span style="color:var(--warn-ink);font-weight:700;">Sending this closes the enquiry as Not a fit.</span>';
    toast('Not-a-fit reply loaded — send with Email, WhatsApp or SMS');
  });
  $('#ms_sample').addEventListener('click', async () => {
    closeAs = null;
    const r = await api(`/leads/${l.id}/sample-message`);
    if (r.error) return toast(r.error);
    $('#ms_subject').value = r.subject; $('#ms_body').value = r.message; autosize($('#ms_body'));
    toast('Sample quote message loaded — now send it with WhatsApp, Email or SMS');
  });
  $('#ms_call').addEventListener('click', async () => {
    const note = prompt('What happened on the call?');
    if (note === null) return;
    await record('call', { note, body: null, subject: null });
    toast('Call logged'); leadConsole(v);
  });
}

// ---------------- QUOTES ----------------
const AGE = { fresh: ['age-fresh', d => d + 'd'], flag: ['age-flag', d => d + 'd — follow up'], chase: ['age-chase', d => d + 'd — chase'], dead: ['age-dead', d => d + 'd — dead'] };
// ---- On hold -----------------------------------------------------------------------------
// One dialog from everywhere: the lead, the quote page, a row on the Quotes list, a drag on
// the board. A wake-up date is required — there is no hold without one.
const holdDate = d => d.toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' });
function holdDialog(t, done) {
  // t: { leadId?, quoteId?, name, sub?, hold? }  (hold = the existing hold, to change it)
  const ed = t.hold && t.hold.id ? t.hold : null;
  const addM = n => { const d = new Date(); const day = d.getDate(); d.setDate(1); d.setMonth(d.getMonth() + n); d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate())); return d; };
  const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const tomorrow = iso(new Date(Date.now() + 864e5));
  const bg = document.createElement('div'); bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal" style="max-width:500px;" role="dialog" aria-modal="true">
    <h2 style="margin:0 0 3px;">${ed ? 'Change the hold' : 'Put on hold'}: ${esc(t.name || '')}</h2>
    <div class="sub">${esc(t.sub || '')}${t.sub ? '. ' : ''}It leaves the pipeline, follow-ups and forecast until the date, then comes back to the step it was at. The client's quote link stays open and nothing is marked lost.</div><div style="height:12px"></div>
    <div class="field"><label>Bring it back in</label><div class="seg" id="hd_m">${[3, 6, 8, 12].map(m => `<button type="button" data-m="${m}">${m} months</button>`).join('')}</div></div>
    <div class="field" data-field="until"><label for="hd_until">Or on this date <span class="reqmark">required</span></label><input type="date" id="hd_until" min="${tomorrow}" value="${ed ? esc(ed.until) : ''}"></div>
    <div class="field"><label for="hd_reason">Reason</label><input id="hd_reason" maxlength="200" placeholder="e.g. House under construction, landscaping after handover" value="${ed ? esc(ed.reason || '') : ''}"></div>
    <label class="chk" style="display:flex;gap:8px;align-items:flex-start;margin-bottom:8px;"><input type="checkbox" id="hd_warn" ${!ed || ed.warn ? 'checked' : ''} style="width:auto;margin-top:2px;"><span>Warn me 2 weeks before it comes back</span></label>
    <label class="chk" style="display:flex;gap:8px;align-items:flex-start;"><input type="checkbox" id="hd_chk" ${ed && ed.checkin ? 'checked' : ''} style="width:auto;margin-top:2px;"><span>Send the client a check-in by email and text, halfway and every 3 months</span></label>
    <div class="holdout" id="hd_out"></div>
    <div class="inv-err" role="alert" hidden id="hd_err"></div>
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px;"><button class="btn btn-ghost" id="hd_x">Cancel</button><button class="btn btn-blue" id="hd_go">${ed ? 'Save' : 'Put on hold'}</button></div></div>`;
  document.body.appendChild(bg);
  const q = sel => bg.querySelector(sel), close = () => bg.remove();
  const until = q('#hd_until'), out = q('#hd_out'), err = q('#hd_err');
  let seq = 0;
  const paint = async () => {
    bg.querySelectorAll('#hd_m button').forEach(b => b.classList.toggle('on', until.value === iso(addM(+b.dataset.m))));
    err.hidden = true;
    if (!until.value) { out.innerHTML = '<span class="muted">Pick how long, or a date. It cannot go on hold without one.</span>'; return; }
    const d = new Date(until.value + 'T00:00:00'), w = new Date(d.getTime() - 14 * 864e5);
    let line = `Comes back <b>${holdDate(d)}</b>.${q('#hd_warn').checked ? ` Warning on ${holdDate(w)}.` : ''}`;
    out.innerHTML = line;
    if (q('#hd_chk').checked) { const my = ++seq; const pv = await api('/holds/preview?until=' + until.value).catch(() => null); if (my !== seq) return;
      out.innerHTML = line + (pv && pv.checkins && pv.checkins.length ? ` Check-in ${pv.checkins.length === 1 ? 'message' : 'messages'}: ${pv.checkins.map(x => holdDate(new Date(x + 'T00:00:00'))).join(', ')}.` : ' Too short a hold for a check-in message.'); }
  };
  bg.querySelectorAll('#hd_m button').forEach(b => b.addEventListener('click', () => { until.value = iso(addM(+b.dataset.m)); paint(); }));
  [until, q('#hd_warn'), q('#hd_chk')].forEach(el => el.addEventListener('change', paint));
  q('#hd_x').addEventListener('click', close); bg.addEventListener('mousedown', e => { if (e.target === bg) close(); });
  q('#hd_go').addEventListener('click', async () => {
    if (!until.value) { err.textContent = 'Enter the date this should come back. A job cannot go on hold without one.'; err.hidden = false; return; }
    const body = { leadId: t.leadId || undefined, quoteId: t.quoteId || undefined, until: until.value, reason: q('#hd_reason').value, warn: q('#hd_warn').checked, checkin: q('#hd_chk').checked };
    const go = q('#hd_go'); go.disabled = true;
    const r = await api(ed ? '/holds/' + ed.id : '/holds', { method: ed ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => ({ error: 'No connection. Nothing was changed.' }));
    go.disabled = false;
    if (r.error) { err.textContent = r.error; err.hidden = false; return; }
    close(); toast(`${t.name || 'Job'} on hold until ${holdDate(new Date(until.value + 'T00:00:00'))}`); if (done) done(r);
  });
  paint();
}
async function holdWake(id, name, done) {
  const r = await api('/holds/' + id + '/wake', { method: 'POST' });
  if (r.error) return toast(r.error);
  toast(`${name || 'Job'} is back, follow-up due today`); if (done) done();
}
// The banner a held lead or quote shows, with its two actions.
const holdBanner = h => `<div class="holdbar"><div><b>On hold until ${esc(h.untilLabel || h.until)}</b>${h.daysLeft != null ? ` <span class="muted">· ${h.daysLeft} day${h.daysLeft === 1 ? '' : 's'}</span>` : ''}${h.reason ? `<br><span class="muted">${esc(h.reason)}</span>` : ''}${h.checkin ? '<br><span class="muted">Check-in messages are on</span>' : ''}</div>
  <div class="btns"><button class="btn btn-ghost btn-sm" data-holdedit>Change date</button><button class="btn btn-blue btn-sm" data-holdwake>Take off hold</button></div></div>`;

// Quotes, split the way the work moves: Drafts (built, not sent) · Sent (waiting on the
// client, with what they have done with the link) · Accepted · All. Above every tab, the
// leads whose site visit is done but whose quote has not gone out yet.
const QSIG = { hot: ['Hot', 'sig-hot'], warm: ['Warm', 'sig-warm'], cold: ['Cold', 'sig-cold'], unopened: ['Not opened', 'sig-unopened'] };
const QFAR = { signed: 'Signed', signature: 'Reached the signature, did not sign', contract: 'Opened the contract, did not continue', compared: 'Compared packages', read: 'Read it', none: '—' };
async function quotesList(v) {
  const tab = state.quotesTab || 'sent';
  const tabs = [['drafts', 'Drafts'], ['sent', 'Sent'], ['hold', 'On hold'], ['accepted', 'Accepted'], ['all', 'All']];
  v.innerHTML = `<div class="card" style="padding:12px 16px;"><div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
      <div class="seg" id="qSeg">${tabs.map(t => `<button data-v="${t[0]}" class="${tab === t[0] ? 'on' : ''}">${t[1]} <span class="qn" data-n="${t[0]}"></span></button>`).join('')}</div>
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
        ${tab === 'all' ? `<label style="font-size:10.5px;color:var(--grey);display:flex;align-items:center;gap:6px;"><input type="checkbox" id="showSup" ${state.showSuperseded ? 'checked' : ''} style="width:auto;"> Show superseded <span id="supN" class="muted"></span></label>
        <label style="font-size:10.5px;color:var(--grey);display:flex;align-items:center;gap:6px;"><input type="checkbox" id="showLost" ${state.showLost ? 'checked' : ''} style="width:auto;"> Show lost <span id="lostN" class="muted"></span></label>` : ''}
        <button class="btn btn-blue" id="newQuote">+ New quote</button></div></div></div>
    <div id="qBuild"></div>
    <div class="card"><div id="qtable">Loading…</div></div>`;
  $('#newQuote').addEventListener('click', async () => { const q = await api('/quotes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client: '', projectTitle: 'Landscape Works' }) }); state.quoteId = q.id; state.scrollY = 0; route(); });
  $('#qSeg').querySelectorAll('button').forEach(b => b.addEventListener('click', () => { state.quotesTab = b.dataset.v; state.qSig = null; quotesList(v); }));
  if ($('#showSup')) $('#showSup').addEventListener('change', e => { state.showSuperseded = e.target.checked; quotesList(v); });
  if ($('#showLost')) $('#showLost').addEventListener('change', e => { state.showLost = e.target.checked; quotesList(v); });

  // ---- Quotes to build (every tab) ----
  api('/quotes/to-build').then(tb => {
    const box = $('#qBuild'); if (!box || !tb || tb.error) return;
    const rows = tb.rows || [];
    if (!rows.length) { box.innerHTML = ''; return; }
    const late = rows.filter(r => r.overdue).length;
    box.innerHTML = `<div class="card qbuild"><div class="cardhead"><h2>Quotes to build <span class="muted" style="font-weight:600;">· ${rows.length}</span></h2>
        <span class="muted" style="font-size:11.5px;">Site visit done, quote not sent yet. Target: within 48 hours of the visit.${late ? ` <b style="color:var(--red);">${late} past 48 h.</b>` : ''}</span></div>
      <div class="qb-rows">${rows.map(r => `<div class="qb-row ${r.overdue ? 'late' : ''}">
        <div class="who"><b>${esc(r.name || '—')}</b><small>${esc(r.suburb || '')}${r.job ? ' · ' + esc(r.job) : ''}</small></div>
        <div class="vis">Visit ${esc(r.visitDate ? new Date(r.visitDate + 'T00:00:00').toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' }) : '—')}${r.visitTime ? ' ' + esc(r.visitTime) : ''}${r.notMarked ? '<small>not marked done on the calendar</small>' : ''}</div>
        <div class="age"><span class="tag ${r.overdue ? 'age-dead' : r.days >= 2 ? 'age-flag' : 'age-fresh'}">${r.days == null ? '—' : r.days === 0 ? 'today' : r.days + ' d ago'}</span></div>
        <div class="qs">${r.quoteId ? `Quote <b>${esc(r.quoteNumber)}</b> <span class="muted">${r.quoteComplete ? 'ready to send' : 'in progress'}</span>` : '<span class="muted">No quote started</span>'}</div>
        <div class="btns">${r.quoteId ? `<button class="btn btn-blue btn-sm" data-qbopen="${r.quoteId}">Open quote</button>` : `<button class="btn btn-blue btn-sm" data-qbstart="${r.leadId}">Start quote</button>`}<button class="btn btn-ghost btn-sm" data-qblead="${r.leadId}">Lead</button></div>
      </div>`).join('')}</div></div>`;
    box.querySelectorAll('[data-qbopen]').forEach(b => b.addEventListener('click', () => { state.quoteId = b.dataset.qbopen; state.scrollY = 0; route(); }));
    box.querySelectorAll('[data-qblead]').forEach(b => b.addEventListener('click', () => { state.tab = 'leads'; state.leadsSub = 'summary'; state.leadId = b.dataset.qblead; state.leadFull = false; route(); }));
    box.querySelectorAll('[data-qbstart]').forEach(b => b.addEventListener('click', () => {
      const r = rows.find(x => x.leadId === b.dataset.qbstart);
      convertDialog({ id: r.leadId, name: r.name }, async fromQuoteId => {
        const x = await api('/leads/' + r.leadId + '/convert', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fromQuoteId ? { fromQuoteId } : {}) });
        if (x.error) return toast(x.error);
        toast('Quote ' + x.quoteNumber + ' started'); state.quoteId = x.quoteId; state.scrollY = 0; route();
      });
    }));
  }).catch(() => {});

  // ---- the list ----
  const qs = [];
  if (tab === 'all' && state.showLost) qs.push('lost=1');
  if (tab === 'all' && state.showSuperseded) qs.push('superseded=1');
  const data = await api('/quotes' + (qs.length ? '?' + qs.join('&') : ''));
  if (state.tab !== 'quotes' || state.quoteId) return;
  const all = data.quotes || data;
  if (data.supersededCount && $('#supN')) $('#supN').textContent = `(${data.supersededCount})`;
  if (data.lostCount && $('#lostN')) $('#lostN').textContent = `(${data.lostCount})`;
  const isLive = q => !['accepted', 'lost', 'superseded'].includes(q.status);
  const pick = {
    drafts: q => !q.isSample && !q.sentAt && isLive(q) && !q.hold,
    sent: q => !q.isSample && q.sentAt && isLive(q) && !q.hold,
    hold: q => !!q.hold,
    accepted: q => q.status === 'accepted',
    all: () => true,
  };
  Object.entries(pick).forEach(([k, f]) => { const el = v.querySelector(`.qn[data-n="${k}"]`); if (el) el.textContent = k === 'all' ? '' : String(all.filter(f).length); });
  let list = all.filter(pick[tab]);

  // Sent: behaviour tiles, hottest first.
  let tiles = '';
  if (tab === 'sent') {
    const rank = { hot: 0, warm: 1, cold: 2, unopened: 3 };
    const sig = q => (q.behaviour && q.behaviour.signal) || 'unopened';
    const at = q => String((q.behaviour && q.behaviour.lastOpened) || q.sentAt || '');
    list.sort((a, b) => rank[sig(a)] - rank[sig(b)] || at(b).localeCompare(at(a)));
    const group = k => list.filter(q => sig(q) === k);
    const sum = arr => arr.reduce((t, q) => t + (q.value || 0), 0);
    const stuck = list.filter(q => q.behaviour && ['signature', 'contract'].includes(q.behaviour.furthest));
    const tile = (k, label, arr, note) => `<div class="stat tap ${state.qSig === k ? 'sel' : ''} qt-${k}" data-qsig="${k}" role="button" tabindex="0"><div class="k">${label}</div><div class="v">${arr.length} <span class="qv">${money(sum(arr))}</span></div><div class="n">${note}</div></div>`;
    tiles = `<div class="qtiles">
      ${tile('hot', 'Hot', group('hot'), 'reading it now — call today')}
      ${tile('warm', 'Warm', group('warm'), 'opened this week')}
      ${tile('cold', 'Cold', group('cold'), 'gone quiet')}
      ${tile('unopened', 'Not opened', group('unopened'), 'check it arrived')}
      ${tile('stuck', 'Stopped at the contract', stuck, 'opened Accept, did not sign')}
    </div>`;
    if (state.qSig) list = state.qSig === 'stuck' ? stuck : list.filter(q => sig(q) === state.qSig);
  }

  const empty = { drafts: 'No unsent quotes. Everything built has gone out.', hold: 'Nothing on hold. Use Hold on a quote or a lead to put a job away until a date.', sent: 'No quotes waiting on a client.', accepted: 'No accepted quotes yet.', all: 'No quotes yet.' }[tab];
 if (tab === 'hold') list.sort((a, b) => String(a.hold.until).localeCompare(String(b.hold.until)));
  const head = tab === 'hold' ? '<th>Quote</th><th>Client</th><th class="right">Value</th><th>On hold since</th><th>Comes back</th><th>Reason</th><th></th>' : tab === 'sent'
    ? '<th>Quote</th><th>Client</th><th class="right">Value</th><th>Sent</th><th>Signal</th><th class="right">Opens</th><th>Last opened</th><th class="right">Reading</th><th>Furthest</th><th></th>'
    : '<th>Quote</th><th>Client</th><th>Tier</th><th class="right">Value</th><th>Status</th><th>Age</th><th class="right">Views</th><th></th>';
  const actions = q => { const isLost = q.status === 'lost', isSup = q.status === 'superseded';
    return `${q.isSample ? `<span class="tag" style="background:var(--warn-soft);color:var(--warn-ink);margin-right:6px;">SAMPLE</span>` : ''}${q.behaviour ? `<button class="btn btn-ghost btn-sm" data-bh="${q.id}">Behaviour</button> ` : ''}<button class="btn btn-ghost btn-sm" data-open="${q.id}">Open</button>
      ${!isLost && !isSup && q.status !== 'accepted' && !q.isSample ? (q.hold ? `<button class="btn btn-ghost btn-sm" data-hedit="${q.id}">Change date</button> <button class="btn btn-ghost btn-sm" data-hwake="${q.id}">Take off hold</button>` : `<button class="btn btn-ghost btn-sm" data-hold="${q.id}" title="Put this job away until a date">Hold</button>`) : ''}
      ${isLost ? `<button class="btn btn-ghost btn-sm" data-reopen="${q.id}">Reopen</button>` : (q.status === 'accepted' || isSup ? '' : `<button class="btn btn-ghost btn-sm" data-lost="${q.id}">Lost</button>`)}
      <button class="btn btn-danger btn-sm" data-del="${q.id}">✕</button>`; };
  const row = q => {
    const a = AGE[q.ageBand] || AGE.fresh, isLost = q.status === 'lost';
    if (tab === 'hold') { const h = q.hold;
      return `<tr><td data-l="Quote"><b>${esc(q.quoteNumber)}</b></td><td data-l="Client">${esc(q.client || '—')}</td><td data-l="Value" class="right">${q.value ? money(q.value) : '—'}</td>
        <td data-l="On hold since">${esc(h.since || '')}</td><td data-l="Comes back"><span class="tag ${h.soon ? 'age-flag' : 'tag-draft'}">${h.soon ? 'in ' + h.daysLeft + ' days' : esc(h.untilLabel)}</span>${h.soon ? `<br><span class="muted" style="font-size:10px;">${esc(h.untilLabel)}</span>` : ''}</td>
        <td data-l="Reason">${esc(h.reason || '—')}${h.checkin ? '<br><span class="muted" style="font-size:10px;">check-in messages on</span>' : ''}</td>
        <td class="right" style="white-space:nowrap;">${actions(q)}</td></tr>`; }
    if (tab === 'sent') { const b = q.behaviour || { signal: 'unopened', opens: 0, activeLabel: '0s', furthest: 'none' }; const sg = QSIG[b.signal] || QSIG.unopened;
      return `<tr class="qrow" data-bhrow="${q.id}"><td data-l="Quote"><b>${esc(q.quoteNumber)}</b></td><td data-l="Client">${esc(q.client || '—')}</td><td data-l="Value" class="right">${q.value ? money(q.value) : '—'}</td>
        <td data-l="Sent"><span class="tag ${a[0]}" title="${q.sentByLink ? 'Shared by link, not with Send to client. Counted from the first time the client opened it.' : ''}">${q.sentDays === 0 ? 'today' : q.sentDays + ' d ago'}</span>${q.sentByLink ? '<br><span class="muted" style="font-size:10px;">by link</span>' : ''}</td>
        <td data-l="Signal"><span class="signal ${sg[1]}" title="${esc(b.signalWhy || '')}">${sg[0]}</span></td>
        <td data-l="Opens" class="right">${b.opens}${b.devices > 1 ? ` <span class="muted" style="font-size:10.5px;">· ${b.devices} devices</span>` : ''}</td>
        <td data-l="Last opened">${b.lastOpened ? esc(sydTime(b.lastOpened)) : '<span class="muted">—</span>'}</td>
        <td data-l="Reading" class="right">${esc(b.activeLabel || '0s')}</td>
        <td data-l="Furthest" class="${['signature', 'contract'].includes(b.furthest) ? 'qfar-warn' : ''}">${esc(QFAR[b.furthest] || '—')}</td>
        <td class="right" style="white-space:nowrap;">${actions(q)}</td></tr>`; }
    return `<tr class="${isLost ? 'row-lost' : ''}"><td data-l="Quote"><b>${esc(q.quoteNumber)}</b></td><td data-l="Client">${esc(q.client || '—')}</td><td data-l="Tier"><span class="tag tag-tier">${esc(q.customerTier || 'Silver')}</span></td><td data-l="Value" class="right">${q.value ? money(q.value) : '—'}</td>
      <td data-l="Status"><span class="tag tag-${q.status}">${q.status}${q.acceptedPackage ? ' · ' + esc(q.acceptedPackage) : ''}</span>${q.toClose ? ' <span class="tag age-flag" title="Replaced by a later signed revision — open it to close it as the predecessor">to close</span>' : ''}${isLost && q.lostReason ? `<br><span class="muted" style="font-size:10px;">${esc(q.lostReason)}</span>` : ''}</td>
      <td data-l="Age">${q.status === 'accepted' || isLost ? '—' : `<span class="tag ${a[0]}">${a[1](q.ageDays)}</span>`}</td><td data-l="Views" class="right">${q.views}</td>
      <td class="right" style="white-space:nowrap;">${actions(q)}</td></tr>`; };
  $('#qtable').innerHTML = `${tiles}${list.length ? `<div style="overflow-x:auto;"><table class="resp qtbl"><thead><tr>${head}</tr></thead><tbody>${list.map(row).join('')}</tbody></table></div>`
    : `<p class="muted" style="margin:6px 0;">${state.qSig ? 'Nothing in this group. Tap the tile again to show all.' : empty}</p>`}
    ${tab === 'sent' ? '<div class="legend" style="margin-top:8px;">Signal and reading time come from the client link. Tap a row for the full behaviour record.</div>' : ''}`;
  v.querySelectorAll('[data-qsig]').forEach(t => { const go = () => { state.qSig = state.qSig === t.dataset.qsig ? null : t.dataset.qsig; quotesList(v); };
    t.addEventListener('click', go); t.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } }); });
  const qById = id => all.find(x => x.id === id);
  v.querySelectorAll('[data-hold]').forEach(b => b.addEventListener('click', e => { e.stopPropagation(); const q = qById(b.dataset.hold); holdDialog({ quoteId: q.id, name: q.client || 'Quote ' + q.quoteNumber, sub: `Quote ${q.quoteNumber}${q.value ? ' · ' + money(q.value) : ''}` }, () => quotesList(v)); }));
  v.querySelectorAll('[data-hedit]').forEach(b => b.addEventListener('click', e => { e.stopPropagation(); const q = qById(b.dataset.hedit); holdDialog({ quoteId: q.id, name: q.client || 'Quote ' + q.quoteNumber, sub: `Quote ${q.quoteNumber}`, hold: q.hold }, () => quotesList(v)); }));
  v.querySelectorAll('[data-hwake]').forEach(b => b.addEventListener('click', e => { e.stopPropagation(); const q = qById(b.dataset.hwake); holdWake(q.hold.id, q.client, () => quotesList(v)); }));
  v.querySelectorAll('[data-bh]').forEach(b => b.addEventListener('click', e => { e.stopPropagation(); openBehaviour(b.dataset.bh); }));
  v.querySelectorAll('tr[data-bhrow]').forEach(r => r.addEventListener('click', e => { if (e.target.closest('button')) return; openBehaviour(r.dataset.bhrow); }));
  v.querySelectorAll('[data-open]').forEach(b => b.addEventListener('click', () => { state.quoteId = b.dataset.open; state.scrollY = 0; route(); }));
  v.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', async () => { if (confirm('Delete this quote?')) { await api('/quotes/' + b.dataset.del, { method: 'DELETE' }); toast('Deleted'); quotesList(v); } }));
  v.querySelectorAll('[data-lost]').forEach(b => b.addEventListener('click', () => markLost(b.dataset.lost, () => quotesList(v))));
  v.querySelectorAll('[data-reopen]').forEach(b => b.addEventListener('click', async () => {
    await api('/quotes/' + b.dataset.reopen + '/lost', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lost: false }) });
    toast('Quote reopened'); quotesList(v);
  }));
}

// Marking a quote lost keeps everything — it just leaves the working list.
function markLost(quoteId, done) {
  const bg = document.createElement('div'); bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal" style="max-width:460px;">
    <h2 style="margin:0 0 3px;">Mark this quote as lost</h2>
    <div class="sub">It stays on record and still counts toward your win rate — it just won't clutter the working list. You can reopen it any time.</div>
    <div class="rule"></div>
    <div class="field"><label>Why was it lost? (optional)</label>
      <select id="lost_reason">
        <option value="">— not recorded —</option>
        <option>Price — went with a cheaper quote</option>
        <option>Price — client's budget changed</option>
        <option>Timing — client postponed the work</option>
        <option>Timing — we couldn't start soon enough</option>
        <option>Scope changed</option>
        <option>No response from client</option>
        <option>Went with another landscaper</option>
        <option>Client did it themselves</option>
        <option>Other</option>
      </select></div>
    <div class="field" id="lost_other_wrap" style="display:none;"><label>Details</label><input id="lost_other" placeholder="e.g. beaten by $3k on the driveway"></div>
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px;">
      <button class="btn btn-ghost" id="lost_cancel">Cancel</button>
      <button class="btn btn-blue" id="lost_ok">Mark as lost</button></div></div>`;
  document.body.appendChild(bg);
  $('#lost_reason').addEventListener('change', e => { $('#lost_other_wrap').style.display = e.target.value === 'Other' ? '' : 'none'; });
  $('#lost_cancel').addEventListener('click', () => bg.remove());
  $('#lost_ok').addEventListener('click', async () => {
    let reason = $('#lost_reason').value;
    if (reason === 'Other') reason = $('#lost_other').value || 'Other';
    const r = await api('/quotes/' + quoteId + '/lost', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lost: true, reason }) });
    if (r.error) { toast(r.error); return; }
    bg.remove(); toast('Marked as lost'); done();
  });
}

// ---------------- QUOTE EDITOR ----------------
async function quoteEditor(v) {
  // Guard: a stale async render can fire after the user has navigated away and cleared
  // the id. Without this we request /api/quotes/null, it 404s, and the screen is stuck
  // on "Loading quote…" forever.
  if (!state.quoteId) { state.tab = 'quotes'; return quotesList(v); }
  const myQuoteId = state.quoteId;
  v.innerHTML = `<p class="muted">Loading quote…</p>`;
  let q, priceItems, surcharges, checklist, costing;
  try {
    [q, priceItems, surcharges, checklist, costing] = await Promise.all([
      api('/quotes/' + myQuoteId), api('/price-list'), api('/price-list/surcharges/all'),
      api('/checklist/quote/' + myQuoteId), api('/quotes/' + myQuoteId + '/costing')]);
  } catch (e) {
    v.innerHTML = `<div class="card"><h2>Couldn't load this quote</h2>
      <div class="sub">${esc(e.message || 'The server did not respond.')}</div><div class="rule"></div>
      <button class="btn btn-blue" id="retryQ">Try again</button>
      <button class="btn btn-ghost" id="backQ">← All quotes</button></div>`;
    $('#retryQ').addEventListener('click', () => quoteEditor(v));
    $('#backQ').addEventListener('click', () => { state.quoteId = null; state.tab = 'quotes'; shell(); });
    return;
  }
  // The user moved on while we were loading — drop this render rather than painting stale data.
  if (state.quoteId !== myQuoteId) return;
  if (!q || q.error) { state.quoteId = null; state.tab = 'quotes'; return quotesList(v); }
  const link = location.origin + '/q/' + q.token;
  reviewOpen = !!(q.copyReview && !q.copyReview.complete);
  const applied = q.appliedSurcharges || [];
  const isApplied = id => applied.some(s => s.id === id);
  const uncheckedCritical = (checklist || []).filter(c => c.critical && !c.checked).length;
  const commonCodes = ['PL', 'EW', 'GT', 'GM', 'FC', 'CP', 'RW', 'PW', 'AL', 'AC'];
  const usedItemIds = new Set([...(q.items.scope1 || []), ...(q.items.scope2 || [])].map(i => i.priceItemId).filter(Boolean));

  v.innerHTML = `
  <div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
      <div><h2 style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">Quote
        <input id="qNum" value="${esc(q.parentNumber || q.quoteNumber)}" ${isAdmin() ? '' : 'disabled'}
          style="width:104px;font-size:16px;font-weight:800;letter-spacing:.6px;padding:4px 8px;">
        ${String(q.quoteNumber).includes('.') ? `<span class="muted" style="font-size:12px;font-weight:500;">rev ${esc(String(q.quoteNumber).split('.')[1])}</span>` : ''}
        <span id="qNumMsg" style="font-size:11px;font-weight:600;"></span></h2>
        <div class="sub" id="saveStatus">Auto-saves. Client can only sign — changes create a new revision.</div></div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;"><button class="btn btn-ghost" id="backList">← All quotes</button><button class="btn btn-ghost" id="newRev">+ New revision</button>${isAdmin() && !q.isSample ? `<button class="btn btn-ghost" id="dupQ" title="Start a new job from this quote — lines, surcharges, notes and settings copy; client, drawings and signatures do not">Duplicate</button>` : ''}${isAdmin() && q.signedLive && !q.isSample && !q.pendingRevision ? `<button class="btn btn-danger" id="supersedeQ" title="Close this accepted quote because a newer revision replaced it">Close — superseded</button>` : ``}${isAdmin() && !q.isSample ? `<button class="btn btn-ghost" id="mkSample" title="Copies this quote as a sample — generic client, Cronulla address, never expires, excluded from all totals">Make sample copy</button>` : ``}<a class="btn btn-ghost" href="/api/quotes/${q.id}/signed-preview" target="_blank">Preview signed contract</a>
      ${isAdmin() ? `<button class="btn btn-ghost" id="linkTog">${q.linkOff ? '🔒 Link is OFF — turn on' : 'Turn link off'}</button>` : ''}
      ${isAdmin() && q.status !== 'accepted' && !q.supersede ? (q.lostAt
        ? `<button class="btn btn-ghost" id="reopenQuote">Reopen</button>`
        : `<button class="btn btn-ghost" id="lostQuote">Mark lost</button>`) : ''}
      ${q.status !== 'accepted' && !q.isSample && !q.lostAt && !q.supersede && !q.wonRevision ? '<button class="btn btn-ghost" id="holdQuote" title="Put this job away until a date">⏸ Put on hold</button>' : ''}
      ${isAdmin() && q.status !== 'accepted' && !q.isSample && !q.lostAt && !q.supersede ? `<button class="btn btn-ghost" id="markWon" style="border-color:var(--green);color:var(--green);">✓ Mark won — PO / contract</button>` : ''}
      ${isAdmin() ? `<button class="btn btn-blue" id="sendQuote" ${q.surchargesIncomplete || q.lostAt || reviewOpen ? 'disabled title="' + (q.lostAt ? 'This quote is marked lost' : reviewOpen ? 'Confirm the copied-quote review list first' : 'Finish the surcharge settings first') + '" style="opacity:.5;cursor:not-allowed;"' : ''}>${q.sendCount ? 'Resend to client' : 'Send to client'} →</button>` : ''}
      <span class="tag tag-${q.status === 'accepted' ? 'accepted' : 'draft'}">${esc(q.status)}</span></div>
    </div>
    <div class="rule"></div>
    ${q.copyReview ? `<div class="copybar ${q.copyReview.complete ? 'ok' : ''}" id="copyBar">
      <div class="h"><b>${q.copyReview.complete ? '✓ Copied from' : 'Copied from'} ${esc(q.copyReview.source ? q.copyReview.source.quoteNumber + ' · ' + (q.copyReview.source.client || '') : 'another quote')}</b>
        <span>${q.copyReview.complete ? 'Every carried-over detail has been confirmed — this quote can be sent.' : `Confirm each item before sending — ${q.copyReview.items.filter(i => !i.done).length} to go. Sending is blocked until the list is complete.`}</span></div>
      <div class="list">${q.copyReview.items.map(i => `<label class="${i.done ? 'done' : ''}"><input type="checkbox" data-crev="${i.key}" ${i.done ? 'checked' : ''} ${i.auto ? 'disabled' : ''}> <span>${esc(i.label)}</span><em>${i.auto ? 'from the record' : i.done ? esc((i.by || '') + ' · ' + sydTime(i.at)) : ''}</em></label>`).join('')}</div></div>` : ''}
    ${q.linkOff && !q.lostAt ? `<div class="emailbar failed" style="background:var(--warn-soft);border-color:var(--warn-line);color:var(--warn-ink);">
      <b>The client link is switched off</b><br><span style="font-size:11px;">Anyone opening it sees a "please call us" page instead of the price. The quote is unchanged — turn it back on any time.</span></div>` : ''}
    ${q.lostAt ? `<div class="emailbar failed" style="background:var(--tint);border-color:var(--line);color:var(--grey);">
      <b>This quote is marked as LOST</b>${q.lostReason ? ` — ${esc(q.lostReason)}` : ''}
      <br><span style="font-size:11px;">Hidden from the quotes list and can't be sent. Everything is kept — press Reopen to bring it back.</span></div>` : ''}
    ${q.emailStatus ? `<div class="emailbar ${q.emailStatus}"><b>Signed-contract email: ${q.emailStatus.toUpperCase()}</b><br><span style="font-size:11px;">${esc(q.emailDetail || '')}</span></div>` : ''}
    <div class="viewbar">
      <span><b>${q.clientViews || 0}</b> client view${q.clientViews === 1 ? '' : 's'}${q.clientVisitors > 1 ? ` from ${q.clientVisitors} visitors` : ''}</span>
      ${q.firstViewedAt ? `<span class="muted">first opened ${esc(sydTime(q.firstViewedAt))}</span>` : '<span class="muted">not opened yet</span>'}
      ${q.internalViews ? `<span class="muted" title="Your own views and previews — never counted as client views">${q.internalViews} internal (not counted)</span>` : ''}
      ${q.legacyViews ? `<span class="muted" title="Recorded before views were attributed">${q.legacyViews} older views (unattributed)</span>` : ''}
      ${q.sentAt ? `<span class="muted">sent ${esc(sydTime(q.sentAt))} to ${esc(q.sentTo || '')}${q.sentBy ? ' by ' + esc(q.sentBy) : ''}${q.sendCount > 1 ? ` · ${q.sendCount}×` : ''}</span>` : ''}
      ${q.sendFail ? `<span class="tag tag-fail" title="${esc(q.sendFail)}">EMAIL BOUNCED · ${esc(q.sendFail.slice(0, 70))}</span>` : ''}
      ${q.historyGap ? `<span class="tag tag-fail" title="This quote is marked sent but the lead History has no email entry for it.">NOT IN LEAD HISTORY</span><a href="#" id="histFix" style="font-weight:700;color:var(--blue);">Add it</a>` : ''}
      ${q.link ? `<span class="muted">reading ${esc(q.link.activeLabel)}${q.link.lastOpened ? ' · last ' + esc(sydTime(q.link.lastOpened)) : ''}</span><span class="signal sig-${q.link.signal}" title="${esc(q.link.signalWhy || '')}">${SIG_LABEL[q.link.signal] || q.link.signal}</span><a href="#" id="openBehaviour" style="font-weight:700;">Behaviour record →</a>` : ''}
    </div>
    ${q.wonRevision ? `<div class="revbar wait"><div><b>Not signed yet — ${esc(q.wonRevision.quoteNumber)} is still the won job</b>
      <span>${esc(q.wonRevision.quoteNumber)} (${q.wonRevision.value != null ? money(q.wonRevision.value) + ' ex GST' : '—'}, ${methodWord(q.wonRevision.method)} ${esc(sydTime(q.wonRevision.signedAt))}) stays in Won, Projects and revenue. This revision sits in step 4 · Quote and counts for nothing until the client signs it${isAdmin() ? ' or you mark it won from their PO' : ''}. Once it is signed you will be asked to close ${esc(q.wonRevision.quoteNumber)} as its predecessor.</span></div>
      <div class="btns"><button class="btn btn-ghost btn-sm" data-goq="${q.wonRevision.id}">Open ${esc(q.wonRevision.quoteNumber)}</button></div></div>` : ''}
    ${q.pendingRevision ? `<div class="revbar wait"><div><b>Revision ${esc(q.pendingRevision.quoteNumber)} is with the client — not signed</b>
      <span>This signed quote stays the won job until they sign ${esc(q.pendingRevision.quoteNumber)}. Nothing here changes until then.</span></div>
      <div class="btns"><button class="btn btn-ghost btn-sm" data-goq="${q.pendingRevision.id}">Open ${esc(q.pendingRevision.quoteNumber)}</button></div></div>` : ''}
    ${q.supersede && q.supersede.state === 'toClose' ? `<div class="revbar act"><div><b>Replaced by ${esc(q.supersede.by ? q.supersede.by.quoteNumber : 'a later revision')} — close this one as its predecessor</b>
      <span>${esc(q.supersede.by ? q.supersede.by.quoteNumber : '')} was ${q.supersede.by ? methodWord(q.supersede.by.method) : 'signed'} ${esc(q.supersede.by ? sydTime(q.supersede.by.signedAt) : '')} and is the won job (${q.supersede.by && q.supersede.by.value != null ? money(q.supersede.by.value) + ' ex GST' : '—'}). ${esc(q.quoteNumber)} already counts for nothing. Closing it files it in the record with its signed contract, and moves across: ${carryLines(q.supersede.carry, q.supersede.by ? q.supersede.by.quoteNumber : '', q.quoteNumber).map(esc).join('; ')}.</span></div>
      <div class="btns">${q.supersede.by ? `<button class="btn btn-ghost btn-sm" data-goq="${q.supersede.by.id}">Open ${esc(q.supersede.by.quoteNumber)}</button>` : ''}${isAdmin() ? `<button class="btn btn-blue btn-sm" id="closePred">Close ${esc(q.quoteNumber)}</button>` : '<span class="muted" style="font-size:11px;">An admin closes it</span>'}</div></div>` : ''}
    ${q.supersede && q.supersede.state === 'closed' ? `<div class="revbar done"><div><b>Closed — predecessor${q.supersede.by ? ' of ' + esc(q.supersede.by.quoteNumber) : ''}</b>
      <span>${q.supersede.self.signedAt ? `Was the won job: ${methodWord(q.supersede.self.method)} ${esc(sydTime(q.supersede.self.signedAt))}${q.supersede.self.signedName ? ' by ' + esc(q.supersede.self.signedName) : ''}, ${q.supersede.self.value != null ? money(q.supersede.self.value) + ' ex GST' : ''}. ` : ''}Closed ${esc(sydTime(q.supersede.closedAt))}${q.supersede.closedBy ? ' by ' + esc(q.supersede.closedBy) : ''}. The signed contract is kept as signed and this page is the record${q.supersede.carried && (q.supersede.carried.po || q.supersede.carried.selections) ? ' · moved across: ' + [q.supersede.carried.po ? 'PO ' + esc(q.supersede.carried.po.number) : '', q.supersede.carried.selections ? q.supersede.carried.selections + ' selection' + (q.supersede.carried.selections === 1 ? '' : 's') : ''].filter(Boolean).join(', ') : ''}.</span></div>
      <div class="btns"><a class="btn btn-ghost btn-sm" href="/api/quotes/${q.id}/signed-preview" target="_blank">Signed contract</a>${q.supersede.by ? `<button class="btn btn-ghost btn-sm" data-goq="${q.supersede.by.id}">Open ${esc(q.supersede.by.quoteNumber)}</button>` : ''}</div></div>` : ''}
    ${(q.predecessors || []).map(p => `<div class="revbar ${p.state === 'toClose' ? 'act' : 'done'}"><div><b>${p.state === 'toClose' ? `This replaces ${esc(p.quoteNumber)} — close ${esc(p.quoteNumber)} as the predecessor` : `Predecessor: ${esc(p.quoteNumber)}`}</b>
      <span>${esc(p.quoteNumber)} was ${methodWord(p.method)} ${esc(sydTime(p.signedAt))}${p.signedName ? ' by ' + esc(p.signedName) : ''}${p.value != null ? ', ' + money(p.value) + ' ex GST' : ''}. ${p.state === 'toClose' ? `It no longer counts. Closing it moves across: ${carryLines(p.carry, q.quoteNumber, p.quoteNumber).map(esc).join('; ')}.` : `Closed ${esc(sydTime(p.closedAt))}${p.closedBy ? ' by ' + esc(p.closedBy) : ''}; its signed contract is kept.`}${p.poStale ? ` <b>PO ${esc(p.carried.po.number)} came across and still lists the ${esc(p.quoteNumber)} scope</b> — check Selections for this revision, then open the PO and press "Job changed — new PO revision". Lines already ordered or delivered carry forward.` : ''}</span></div>
      <div class="btns"><a class="btn btn-ghost btn-sm" href="/api/quotes/${p.id}/signed-preview" target="_blank">${esc(p.quoteNumber)} signed contract</a><button class="btn btn-ghost btn-sm" data-goq="${p.id}">Open ${esc(p.quoteNumber)}</button>${p.poStale ? `<button class="btn btn-ghost btn-sm" data-gopo="${p.carried.po.id}">Open PO</button>` : ''}${p.state === 'toClose' && isAdmin() ? `<button class="btn btn-blue btn-sm" data-closepred="${p.id}">Close ${esc(p.quoteNumber)}</button>` : ''}</div></div>`).join('')}
    ${q.won ? `<div class="emailbar" style="background:var(--ok-soft);border-color:var(--ok-line);color:var(--ok-ink);display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
      <span class="wonbadge">✓ Won · ${q.won.method === 'manual' ? (q.won.how === 'po' ? 'client PO' : q.won.how === 'contract' ? 'contract returned' : 'email approval') : 'e-signed'}</span>
      ${q.won.method === 'manual' ? `<span style="font-size:12px;">${esc(q.won.ref || '')}${q.won.approvedBy ? ' · ' + esc(q.won.approvedBy) : ''} · ${q.won.value != null ? money(q.won.value) + ' ex GST' : ''} · ${esc(sydTime(q.won.at))} · marked by ${esc(q.won.markedBy || '')}${q.won.hasFile ? ` · <a href="/api/quotes/${q.id}/won-file" target="_blank">${esc(q.won.fileName || 'approval document')}</a>` : ''}</span>
      ${isAdmin() ? '<button class="btn btn-ghost btn-sm" id="unwinQ" title="Wrong PO or wrong quote — revert to quoted. The document and audit line are kept.">Undo won</button>' : ''}` : ''}</div>` : ''}
    <div id="wonForm" class="card" hidden style="border-color:var(--green);">
      <h2>Mark won — PO / contract received</h2><div class="sub">For jobs approved outside the client link. The quote becomes a job exactly as if it were signed online; the approval document is stored and fingerprinted like a signed contract. Nothing is emailed to the client.</div><div class="rule"></div>
      <div class="grid3">
        <div class="field"><label>How was it approved</label><select id="wonHow"><option value="po">Client purchase order (PO)</option><option value="contract">Signed contract returned (paper / email)</option><option value="email">Written approval by email</option></select></div>
        <div class="field"><label>Their reference *</label><input id="wonRef" placeholder="PO number, contract or email reference"></div>
        <div class="field"><label>Package approved</label><select id="wonPkg">${['Basic', 'Standard', 'Premium'].map(tq => `<option value="${tq}" ${tq === (q.defaultPackage || 'Standard') ? 'selected' : ''}>${tl(tq)}</option>`).join('')}</select></div>
        <div class="field"><label>Date approved</label><input id="wonDate" type="date" value="${localYmd()}"></div>
        <div class="field"><label>Contract value ex GST</label><input id="wonValue" placeholder="leave blank to use the quote total"><span class="muted" style="font-size:10.5px;">Blank = the quote's total for that package. Enter the PO figure if it differs — the difference is recorded.</span></div>
        <div class="field"><label>Approved by (client side)</label><input id="wonBy" placeholder="Name on the PO / email"></div>
      </div>
      <div class="field"><label>Attach the PO or signed contract (PDF or photo, up to 12 MB)</label><div class="dropzone" id="wonDrop">Tap to choose a file, or drop it here<input type="file" id="wonFile" accept="application/pdf,image/*" hidden></div></div>
      <div class="field"><label>Note</label><textarea id="wonNote" rows="2" placeholder="e.g. PO issued by Fide Constructions, invoicing to their accounts email"></textarea></div>
      <div style="display:flex;gap:8px;justify-content:flex-end;"><button class="btn btn-ghost" id="wonCancel">Cancel</button><button class="btn btn-blue" id="wonSave" style="background:var(--green);border-color:var(--green);">Mark as won</button></div>
    </div>
    <div class="linkbar"><span>🔗 Live link:</span><input id="linkInput" readonly value="${esc(link)}"><button class="btn btn-blue btn-sm" id="copyLink">Copy</button><a class="btn btn-ghost btn-sm" href="${esc(link)}" target="_blank">Preview</a></div>
    ${(q.family || []).length > 1 ? `<div class="verbar"><span>Versions:</span>${q.family.map(f => `<span class="ver ${f.id === q.id ? 'on' : ''}"><button type="button" class="verb" data-ver="${esc(f.id)}" title="Open this version here">${esc(f.quoteNumber)}</button><em>${f.accepted ? 'signed' : f.sent ? 'sent' : 'draft'}</em><a href="/q/${esc(f.token)}" target="_blank" rel="noopener" title="Open this version exactly as the client sees it on its own link">as client</a></span>`).join('')}<span class="muted">An earlier version stays open to the client, read-only, with a link to the current one.</span></div>` : ''}
  </div>

  <div class="card">
    <h2>Details</h2><div class="rule"></div>
    <div class="grid2">
      <div class="field"><label>Client name</label><input id="f_client" value="${esc(q.client || '')}"></div>
      <div class="field"><label>Client email</label><input id="f_email" value="${esc(q.clientEmail || '')}"></div>
      <div class="field"><label>Project title</label><input id="f_title" value="${esc(q.projectTitle || '')}"></div>
      <div class="field"><label>Site address</label><input id="f_address" value="${esc(q.address || '')}"></div>
    </div>
    <div class="grid3">
      <div class="field"><label>Base package</label><div class="seg" id="segPkg">${TIERS.map(t => `<button data-v="${t}" class="${q.defaultPackage === t ? 'on' : ''}">${tl(t)}</button>`).join('')}</div></div>
      <div class="field"><label>Customer tier ${isAdmin() ? '(margin target)' : ''}</label><select id="f_ctier">${['Bronze', 'Silver', 'Gold'].map(t => `<option ${q.customerTier === t ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
      <div class="field"><label>Crew size (site time)</label><input id="f_crew" type="number" min="1" max="10" value="${q.crewSize || 2}"></div>
    </div>
    <div class="grid3">
      <div class="field"><label>Payment schedule</label><div class="seg" id="segPay"><button data-v="standard" class="${q.paymentSchedule === 'standard' ? 'on' : ''}">10/20/30/30/10</button><button data-v="small" class="${q.paymentSchedule === 'small' ? 'on' : ''}">50/40/10</button></div></div>
      <div class="field"><label>Validity (days)</label><input id="f_validity" type="number" value="${q.validityDays || 14}"></div>
      <div></div>
    </div>
    <div class="field"><label>Site-specific notes (shown to client)</label><textarea id="f_notes" rows="2">${esc(q.siteNotes || '')}</textarea></div>
  </div>

  <div id="quoteFiles"></div>
  <div class="card">
    <h2>Add deliverables</h2><div class="sub">Tick common items or pick from the full sheet. Keeps your place on the page.</div><div class="rule"></div>
    <div id="pickList">${priceItems.map(pi => { const on = usedItemIds.has(pi.id); const common = commonCodes.includes(pi.code);
        return `<span class="pickitem ${on ? 'have' : ''} ${common ? '' : 'more'}" data-pick="${pi.id}" ${on ? 'title="Already on this quote"' : ''}>${on ? '✓ ' : ''}${esc(pi.code)} ${esc(pi.name.split(' ').slice(0, 3).join(' '))}</span>`; }).join('')}</div>
    <div style="margin-top:10px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
      <button class="btn btn-blue" id="addSelected" disabled style="opacity:.5;">Add selected</button>
      <a href="#" id="showMore" style="font-size:11px;">Show all deliverables</a>
      <button class="btn btn-ghost btn-sm" id="addCustom">+ Custom line</button>
      <button class="btn btn-ghost btn-sm" id="tidyOrder" title="Put every line back in Pricing-list order — same deliverable's instances together, custom lines last">Tidy order</button>
      <span class="muted" style="font-size:11px;" id="pickCount">Tick the ones you need, then Add selected.</span>
    </div>
  </div>

  <div class="card">
    <h2>Deliverables — pick the tier per line</h2>
    <div class="sub">Click a tier cell to upgrade/downgrade just that line (mix & match). ↑↓ badges show lines that differ from the base package.</div><div class="rule"></div>
    <div class="scope-box"><div class="scope-title">Scope 1 — Landscaping Works Deliverables</div><div id="scope1"></div></div>
    <div class="scope-box s2"><div class="scope-title">Scope 2 — Disposal / remeasurable (cost + 15%)</div><div id="scope2"></div></div>
    <div id="changesBar"></div>
  </div>

  <div class="card" id="costCard"></div>

  <div class="card" id="adjCard"></div>

  <div class="card">
    <h2>Site surcharges <span class="reqbadge">Required</span></h2><div class="rule"></div>
    <div id="surChips">${surcharges.map(s => `<span class="chip ${isApplied(s.id) ? 'on' : ''}" data-sur="${s.id}">${esc(s.name)} ${s.kind === 'percent' ? '+' + s.rate + '%' : '+' + money(s.rate)}</span>`).join('')}
      <span class="chip ${q.surchargesNa ? 'on' : ''}" data-sur-na="1">N/A — no site surcharges</span></div>
    ${q.surchargesIncomplete ? `<div class="emailbar failed" style="margin-top:10px;"><b>Surcharge settings incomplete — this quote can't be sent</b><br>
      ${q.surchargeGaps.map(g => `${esc(g.code)} ${esc(g.name)}: no percentage set for ${g.missing.map(m => `<b>${esc(m.code)}</b>`).join(', ')}`).join('<br>')}
      <br><span style="font-size:11px;">Open the surcharge below and set a percentage (0% is fine) for each.</span></div>` : ''}
    ${(q.surchargeList || []).filter(s => s.kind === 'percent').map((s, i) => `
      <div class="surtarget" data-si="${i}">
        <div class="st-head">
          <b>${esc(s.code)} · ${esc(s.name)} — ${s.rate}%</b>
          <select data-smode="${i}" style="width:210px;font-size:11px;">
            <option value="whole" ${s.mode !== 'targeted' ? 'selected' : ''}>Across the whole job</option>
            <option value="targeted" ${s.mode === 'targeted' ? 'selected' : ''}>Only selected deliverables</option>
          </select>
          ${s.mode === 'targeted' ? `<select data-sbasis="${i}" style="width:210px;font-size:11px;">
            <option value="full" ${s.basis !== 'labour' ? 'selected' : ''}>On the full deliverable value</option>
            <option value="labour" ${s.basis === 'labour' ? 'selected' : ''}>On the labour within it</option></select>` : ''}
          ${(q.surchargeList || []).slice(0, i).filter(x => x.kind === 'percent' && x.mode === 'targeted').map(x =>
            `<button class="btn btn-ghost btn-sm" data-scopy="${i}|${(q.surchargeList || []).indexOf(x)}" title="Copy ${esc(x.code)}'s deliverable percentages, targeting and basis onto ${esc(s.code)}">Same as ${esc(x.code)}</button>`).join('')}
          <span class="st-amt">base ${money(s.base)} → <b>${money(s.amount)}</b></span>
        </div>
        ${s.mode === 'targeted' ? `<table class="st-tbl"><thead><tr><th>Deliverable</th><th class="right">Line value</th><th class="right">Labour in it</th><th style="width:120px;">% affected</th><th class="right">Charged on</th></tr></thead><tbody>
          ${(q.items.scope1 || []).map(it => {
            const lb = (q.lineBases || {})[it.id] || { full: 0, labour: 0 };
            const pct = (s.lines || {}).hasOwnProperty(it.id) ? s.lines[it.id] : null;
            const val = s.basis === 'labour' ? lb.labour : lb.full;
            return `<tr class="${pct === null ? 'st-missing' : ''}">
              <td><b>${esc(it.code)}</b> ${esc(it.name)}${pct === null ? ' <span class="tag tag-superseded">not set</span>' : ''}</td>
              <td class="right">${money(lb.full)}</td><td class="right muted">${money(lb.labour)}</td>
              <td><input type="number" min="0" max="100" step="5" value="${pct === null ? '' : pct}" placeholder="—" data-spct="${i}|${it.id}" style="width:78px;"> %</td>
              <td class="right">${pct === null ? '<span class="muted">—</span>' : money(val * (pct / 100))}</td></tr>`;
          }).join('')}
        </tbody></table>
        <div style="display:flex;gap:6px;margin-top:7px;flex-wrap:wrap;">
          <button class="btn btn-blue btn-sm" data-ssave="${i}" style="display:none;">Save percentages</button>
          <button class="btn btn-ghost btn-sm" data-sall="${i}">All 100%</button>
          <button class="btn btn-ghost btn-sm" data-snone="${i}">All 0%</button>
        </div>` : ''}
      </div>`).join('')}
  </div>

  <div class="card">
    <h2>Structural checklist <span class="reqbadge">Blocks save if critical unticked</span></h2><div class="rule"></div>
    <div id="qchecklist"></div>
  </div>

  <div class="card">
    <h2>Site plan / drawing <span class="reqbadge">Required</span></h2><div class="rule"></div>
    <div id="siteplanArea">${q.hasSiteplan ? `<img src="/api/public/quote/${q.token}/siteplan?t=${Date.now()}" style="max-width:100%;border:1px solid var(--line);border-radius:10px;margin-bottom:10px;">` : '<p class="muted">No drawing uploaded.</p>'}</div>
    <div class="row" style="gap:14px;flex-wrap:wrap;">
      <input type="file" id="planFile" accept="image/png,image/jpeg" style="max-width:300px;width:auto;">
      <button class="btn btn-blue btn-sm" id="uploadPlan">Upload</button>
      ${q.hasSiteplan ? '<button class="btn btn-ghost btn-sm" id="removePlan">Remove</button>' : ''}
      <label style="font-size:11px;display:flex;align-items:center;gap:7px;"><input type="checkbox" id="planNa" ${q.siteplanNa ? 'checked' : ''} style="width:auto;"> Mark N/A</label>
    </div>
  </div>

  <div class="savebar">
    <div style="font-size:11.5px;color:var(--grey);" id="saveMsg">${uncheckedCritical > 0 ? `<span style="color:var(--red);font-weight:700;">${uncheckedCritical} critical checklist item(s) unticked — Save & Send blocked</span>` : '✓ Ready to send'}</div>
    <div style="display:flex;gap:8px;"><button class="btn btn-ghost" id="saveDraft">Save draft</button><button class="btn btn-blue" id="saveSend" ${uncheckedCritical > 0 ? 'disabled style="opacity:.55;cursor:not-allowed;"' : ''}>Save & get live link</button></div>
  </div>`;

  renderItemsTiered(q, costing);
  renderCostPanel(costing);
  renderChecklist(checklist);
  window.scrollTo(0, state.scrollY);
  const reload = () => { state.scrollY = window.scrollY; quoteEditor(v); };
  // Re-fetch costing and repaint only the cost panel + tier prices — keeps focus and scroll.
  async function refreshCosting() {
    const c2 = await api('/quotes/' + q.id + '/costing');
    renderCostPanel(c2);
    (c2.perLine || []).forEach(l => {
      TIERS.forEach(t => {
        const cell = v.querySelector(`[data-tier-pick="${l.id}"][data-t="${t}"]`);
        if (cell) { const pr = cell.querySelector('.pr'); if (pr) pr.textContent = money(l.tiers[t].sell); }
      });
    });
    const cb = $('#changesBar');
    if (cb && !c2.mixed) cb.innerHTML = '';
  }


  const autosave = async () => {
    const body = { client: $('#f_client').value, clientEmail: $('#f_email').value, projectTitle: $('#f_title').value, address: $('#f_address').value, validityDays: parseInt($('#f_validity').value) || 14, defaultPackage: $('#segPkg .on').dataset.v, paymentSchedule: $('#segPay .on').dataset.v, siteNotes: $('#f_notes').value, customerTier: $('#f_ctier').value, crewSize: parseInt($('#f_crew').value) || 2 };
    body.seenRev = state.seenRev;   // detect a change made by someone else
    const r = await api('/quotes/' + q.id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (r && r.conflict) {
      $('#saveStatus').innerHTML = '<span style="color:var(--red);font-weight:700;">Not saved — someone else changed this quote.</span>';
      showConflict(r);
      return false;
    }
    state.seenRev = (r && r.rev != null) ? r.rev : state.seenRev;
    $('#saveStatus').textContent = 'Auto-saved just now.';
    return true;
  };
  // Someone else edited the same quote. Don't silently overwrite them, and don't
  // silently lose what this person typed either — show both options.
  function showConflict(r) {
    if (document.getElementById('conflictBox')) return;
    const bg = document.createElement('div'); bg.className = 'modal-bg'; bg.id = 'conflictBox';
    bg.innerHTML = `<div class="modal" style="max-width:480px;">
      <h2 style="margin:0 0 3px;">Someone else is editing this quote</h2>
      <div class="sub">${esc(r.error || '')}</div><div class="rule"></div>
      <p style="font-size:12.5px;line-height:1.7;">Your change was <b>not saved</b>, so nothing of theirs has been lost.</p>
      <p style="font-size:12.5px;line-height:1.7;">Reload to see their version, then make your change again. If you're both working on the same quote, it's worth a quick word first.</p>
      <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px;">
        <button class="btn btn-ghost" id="cf_stay">Stay (don't save)</button>
        <button class="btn btn-blue" id="cf_reload">Reload the quote</button></div></div>`;
    document.body.appendChild(bg);
    $('#cf_stay').addEventListener('click', () => bg.remove());
    $('#cf_reload').addEventListener('click', () => { bg.remove(); reload(); });
  }
  ['f_client', 'f_email', 'f_title', 'f_address', 'f_validity', 'f_notes'].forEach(id => $('#' + id).addEventListener('change', autosave));
  ['f_ctier', 'f_crew'].forEach(id => $('#' + id).addEventListener('change', () => autosave().then(refreshCosting)));
  $('#segPkg').querySelectorAll('button').forEach(b => b.addEventListener('click', () => { $('#segPkg').querySelectorAll('button').forEach(x => x.classList.remove('on')); b.classList.add('on'); autosave().then(reload); }));
  $('#segPay').querySelectorAll('button').forEach(b => b.addEventListener('click', () => { $('#segPay').querySelectorAll('button').forEach(x => x.classList.remove('on')); b.classList.add('on'); autosave(); }));

  const lt = $('#linkTog'); if (lt) lt.addEventListener('click', async () => {
    const r = await api('/quotes/' + q.id + '/link', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: !!q.linkOff }) });
    toast(r.linkOff ? 'Link off — client sees "call us"' : 'Link back on'); reload();
  });
  const lq = $('#lostQuote'); if (lq) lq.addEventListener('click', () => markLost(q.id, () => { state.quoteId = null; state.tab = 'quotes'; shell(); }));
  leadFilesPanel(null, { box: $('#quoteFiles'), quoteId: q.id });
  $$('.verb[data-ver]').forEach(b => b.addEventListener('click', () => { if (b.dataset.ver === q.id) return; state.quoteId = b.dataset.ver; state.scrollY = 0; quoteEditor(v); }));
  // On hold: the button, and a banner when this job is already held.
  const hq = $('#holdQuote');
  if (hq) {
    const who = { quoteId: q.id, name: q.client || 'Quote ' + q.quoteNumber, sub: 'Quote ' + q.quoteNumber };
    hq.addEventListener('click', () => holdDialog(who, reload));
    api('/holds').then(hd => {
      const fam = x => String(x || '').split('.')[0];
      const h = ((hd && hd.holds) || []).find(x => x.id && (x.quoteId === q.id || (x.quoteNumber && fam(x.quoteNumber) === fam(q.quoteNumber))));
      if (!h || !$('#holdQuote')) return;
      $('#holdQuote').remove();
      const card = $('#saveStatus').closest('.card'); card.insertAdjacentHTML('beforeend', holdBanner(h));
      card.querySelector('[data-holdedit]').addEventListener('click', () => holdDialog({ ...who, hold: h }, reload));
      card.querySelector('[data-holdwake]').addEventListener('click', () => holdWake(h.id, q.client, reload));
    }).catch(() => {});
  }
  const rq = $('#reopenQuote'); if (rq) rq.addEventListener('click', async () => {
    await api('/quotes/' + q.id + '/lost', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lost: false }) });
    toast('Quote reopened'); reload();
  });
  // Remember which version this screen was built from, so a save can detect that
  // someone else changed the quote in the meantime.
  state.seenRev = q.rev;
  const sq = $('#sendQuote'); if (sq) sq.addEventListener('click', () => openSendDialog(q));
  $('#backList').addEventListener('click', () => { state.quoteId = null; route(); });
  $('#copyLink').addEventListener('click', () => { $('#linkInput').select(); navigator.clipboard?.writeText(link); toast('Link copied'); });
  const ob = $('#openBehaviour'); if (ob) ob.addEventListener('click', e => { e.preventDefault(); openBehaviour(q.id); });
  const hf = $('#histFix'); if (hf) hf.addEventListener('click', async e => { e.preventDefault(); const r = await api(`/quotes/${q.id}/history-fix`, { method: 'POST' }); toast(r.ok ? 'Added to the lead History' : (r.error || 'Could not add it')); reload(); });
  const mw = $('#markWon'); if (mw) mw.addEventListener('click', () => { const f = $('#wonForm'); f.hidden = !f.hidden; if (!f.hidden) { f.scrollIntoView({ behavior: 'smooth', block: 'start' }); $('#wonRef').focus(); } });
  const wc = $('#wonCancel'); if (wc) wc.addEventListener('click', () => { $('#wonForm').hidden = true; });
  let wonFileData = null;
  const wd = $('#wonDrop'); if (wd) {
    const pick = f => { if (!f) return; if (f.size > 12 * 1024 * 1024) return toast('File is over 12 MB'); const rd = new FileReader(); rd.onload = () => { wonFileData = { name: f.name, mime: f.type, data: rd.result }; wd.classList.add('has'); wd.firstChild.textContent = '✓ ' + f.name; }; rd.readAsDataURL(f); };
    wd.addEventListener('click', () => $('#wonFile').click());
    $('#wonFile').addEventListener('change', e => pick(e.target.files[0]));
    wd.addEventListener('dragover', e => { e.preventDefault(); }); wd.addEventListener('drop', e => { e.preventDefault(); pick(e.dataTransfer.files[0]); });
  }
  const ws = $('#wonSave'); if (ws) ws.addEventListener('click', async () => {
    if (!$('#wonRef').value.trim()) { toast('Their reference is required'); $('#wonRef').focus(); return; }
    ws.disabled = true; ws.textContent = 'Saving…';
    const r = await api('/quotes/' + q.id + '/mark-won', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      how: $('#wonHow').value, ref: $('#wonRef').value.trim(), package: $('#wonPkg').value, date: $('#wonDate').value, value: $('#wonValue').value, approvedBy: $('#wonBy').value.trim(), note: $('#wonNote').value.trim(), file: wonFileData }) });
    if (r.error) { toast(r.error); ws.disabled = false; ws.textContent = 'Mark as won'; return; }
    toast(`Won — ${money(r.value)} ex GST${r.differs ? ` (quote total was ${money(r.quotedTotal)})` : ''}. Now in Projects and Selections.`); reload();
  });
  const uw = $('#unwinQ'); if (uw) uw.addEventListener('click', async () => {
    if (!confirm('Revert this job to quoted? The approval document and the audit line are kept.')) return;
    const r = await api('/quotes/' + q.id + '/unwin', { method: 'POST' }); toast(r.error || 'Reverted to quoted'); reload();
  });
  const sp = $('#supersedeQ'); if (sp) sp.addEventListener('click', () => closePredecessor({ id: q.id, quoteNumber: q.quoteNumber, by: null }, () => route()));
  const cp = $('#closePred'); if (cp) cp.addEventListener('click', () => closePredecessor({ id: q.id, quoteNumber: q.quoteNumber, by: q.supersede.by, carry: q.supersede.carry }, () => route()));
  $$('[data-closepred]').forEach(b => b.addEventListener('click', () => { const p = (q.predecessors || []).find(x => x.id === b.dataset.closepred); if (p) closePredecessor({ id: p.id, quoteNumber: p.quoteNumber, by: { quoteNumber: q.quoteNumber }, carry: p.carry }, () => route()); }));
  $$('[data-goq]').forEach(b => b.addEventListener('click', () => { state.quoteId = b.dataset.goq; state.scrollY = 0; route(); }));
  $$('[data-gopo]').forEach(b => b.addEventListener('click', () => { state.tab = 'po'; state.poId = b.dataset.gopo; state.scrollY = 0; shell(); }));

  const mk = $('#mkSample'); if (mk) mk.addEventListener('click', async () => {
    if (!confirm('Create a sample quote from this one? It gets a generic client and a Cronulla address, never expires, cannot be accepted, and is left out of every total.')) return;
    const r = await api('/quotes/' + q.id + '/make-sample', { method: 'POST' });
    if (r.error) return toast(r.error);
    state.quoteId = r.id; state.scrollY = 0; toast('Sample ' + r.quoteNumber + ' created'); route();
  });
  const dq = $('#dupQ'); if (dq) dq.addEventListener('click', () => duplicateDialog(q));
  // Copied-quote review: each tick is stored with who and when; the page repaints so the
  // Send buttons unlock the moment the last one is confirmed.
  v.querySelectorAll('[data-crev]').forEach(c => c.addEventListener('change', async () => {
    state.scrollY = window.scrollY;
    const r = await api('/quotes/' + q.id + '/copy-review', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: c.dataset.crev, done: c.checked }) });
    if (r.error) { toast(r.error); c.checked = !c.checked; return; }
    if (r.copyReview && r.copyReview.complete) toast('All confirmed — the quote can be sent');
    reload();
  }));
  $('#newRev').addEventListener('click', async () => { const r = await api('/quotes/' + q.id + '/revision', { method: 'POST' }); state.quoteId = r.id; state.scrollY = 0; toast('Revision ' + r.quoteNumber + ' created — old link superseded'); route(); });
  $('#saveDraft').addEventListener('click', async () => {
    const ok = await uploadPlan(true);          // flush a picked-but-not-uploaded drawing
    await autosave();
    toast(ok ? 'Draft saved' : 'Draft saved — but the drawing did not upload');
    if (ok && !pendingPlan) reload();
  });
  $('#saveSend').addEventListener('click', async () => {
    const ok = await uploadPlan(true);
    await autosave();
    toast(ok ? 'Saved — live link ready' : 'Saved — but the drawing did not upload');
  });

  // tick to stage, one Save to add them all — no page reload per click
  const staged = new Set();
  const refreshPickBar = () => {
    const b = $('#addSelected'); const n = staged.size;
    b.disabled = n === 0; b.style.opacity = n ? '1' : '.5';
    b.textContent = n ? `Add ${n} deliverable${n > 1 ? 's' : ''}` : 'Add selected';
    $('#pickCount').textContent = n ? 'Then continue building below.' : 'Tick the ones you need, then Add selected.';
  };
  v.querySelectorAll('[data-pick]').forEach(chip => chip.addEventListener('click', () => {
    if (chip.classList.contains('have')) return; // already on the quote — remove it in the table below
    const pid = chip.dataset.pick;
    if (staged.has(pid)) { staged.delete(pid); chip.classList.remove('on'); }
    else { staged.add(pid); chip.classList.add('on'); }
    refreshPickBar();
  }));
  $('#showMore').addEventListener('click', e => { e.preventDefault(); v.querySelectorAll('.pickitem.more').forEach(c => c.classList.add('show')); e.target.style.display = 'none'; });
  $('#addSelected').addEventListener('click', async () => {
    state.scrollY = window.scrollY;
    for (const pid of staged) {
      const pi = priceItems.find(p => p.id === pid);
      await api('/quotes/' + q.id + '/items', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope: pi.code === 'SC2' ? 2 : 1, priceItemId: pid, qty: 1 }) });
    }
    toast(staged.size + ' deliverable(s) added'); reload();
  });
  $('#addCustom').addEventListener('click', () => customDialog(q, null, reload));
  $('#tidyOrder').addEventListener('click', async () => { state.scrollY = window.scrollY; await api(`/quotes/${q.id}/items/tidy`, { method: 'POST' }); toast('Lines sorted in Pricing-list order'); reload(); });

  const surPut = (i, body) => api(`/quotes/${q.id}/surcharges/${i}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(() => reload());
  v.querySelectorAll('[data-smode]').forEach(s => s.addEventListener('change', () => surPut(s.dataset.smode, { mode: s.value })));
  v.querySelectorAll('[data-sbasis]').forEach(s => s.addEventListener('change', () => surPut(s.dataset.sbasis, { basis: s.value })));
  // Percentages are typed into a local draft and written in ONE save per surcharge.
  // Saving on every field repainted the whole editor between entries — fifteen
  // deliverables meant fifteen reloads, each one stealing focus from the next box.
  const surDraft = {};
  const draftFor = i => surDraft[i] || (surDraft[i] = { ...((q.surchargeList[i] || {}).lines || {}) });
  v.querySelectorAll('[data-spct]').forEach(inp => inp.addEventListener('input', () => {
    const [i, itemId] = inp.dataset.spct.split('|');
    const d = draftFor(i);
    if (inp.value === '') delete d[itemId]; else d[itemId] = Math.max(0, Math.min(100, parseFloat(inp.value) || 0));
    const btn = v.querySelector(`[data-ssave="${i}"]`);
    if (btn) { btn.style.display = ''; btn.textContent = `Save percentages (${Object.keys(d).length} set)`; }
  }));
  v.querySelectorAll('[data-ssave]').forEach(b => b.addEventListener('click', () => surPut(b.dataset.ssave, { lines: draftFor(b.dataset.ssave) })));
  v.querySelectorAll('[data-scopy]').forEach(b => b.addEventListener('click', () => {
    const [to, from] = b.dataset.scopy.split('|').map(Number);
    const src = q.surchargeList[from] || {};
    surPut(to, { mode: 'targeted', basis: src.basis || 'full', lines: { ...(src.lines || {}) } });
  }));
  v.querySelectorAll('[data-sall]').forEach(b => b.addEventListener('click', () => {
    const lines = {}; (q.items.scope1 || []).forEach(it => lines[it.id] = 100);
    surPut(b.dataset.sall, { lines });
  }));
  v.querySelectorAll('[data-snone]').forEach(b => b.addEventListener('click', () => {
    const lines = {}; (q.items.scope1 || []).forEach(it => lines[it.id] = 0);
    surPut(b.dataset.snone, { lines });
  }));
  v.querySelectorAll('[data-sur]').forEach(c => c.addEventListener('click', async () => {
    state.scrollY = window.scrollY;
    const id = c.dataset.sur; const s = surcharges.find(x => x.id === id);
    let next = applied.filter(a => a.id !== id);
    if (!isApplied(id)) next.push({ id: s.id, name: s.name, kind: s.kind, rate: s.rate });
    await api('/quotes/' + q.id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ appliedSurcharges: next, surchargesNa: false }) });
    reload();
  }));
  const naChip = v.querySelector('[data-sur-na]'); if (naChip) naChip.addEventListener('click', async () => { state.scrollY = window.scrollY; await api('/quotes/' + q.id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ appliedSurcharges: [], surchargesNa: !q.surchargesNa }) }); reload(); });
  // Upload is now an explicit button, not a side-effect of picking a file. A picked-but-
  // not-uploaded file is remembered so Save draft can flush it — losing a drawing because
  // the wrong button was pressed is exactly the failure this is meant to prevent.
  let pendingPlan = null;
  const planStatus = () => {
    let el = $('#planStatus');
    if (!el) { el = document.createElement('div'); el.id = 'planStatus';
      el.style.cssText = 'font-size:11.5px;margin-top:7px;'; $('#planFile').parentNode.appendChild(el); }
    return el;
  };
  const uploadPlan = async (quiet) => {
    if (!pendingPlan) return true;
    const file = pendingPlan;
    const before = file.size;
    try {
      if (!quiet) toast('Preparing image…');
      const { data, mime, size } = await shrinkImage(file);
      const r = await api('/quotes/' + q.id + '/siteplan', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data, mime }) });
      if (r && r.error) throw new Error(r.error);
      pendingPlan = null;
      const saved = before > size ? ` (${Math.round(before / 1024)}KB → ${Math.round(size / 1024)}KB)` : '';
      toast('Drawing uploaded' + saved);
      return true;
    } catch (err) {
      // Never fail silently again — that was the original bug.
      planStatus().innerHTML = `<span style="color:var(--red);font-weight:700;">Upload failed — ${esc(err.message || 'unknown error')}. The file is still selected; try Upload again.</span>`;
      toast('Upload failed');
      return false;
    }
  };
  $('#planFile').addEventListener('change', e => {
    pendingPlan = e.target.files[0] || null;
    planStatus().innerHTML = pendingPlan
      ? `<b>${esc(pendingPlan.name)}</b> ready — click <b>Upload</b> (or Save draft) to store it.`
      : '';
  });
  $('#uploadPlan').addEventListener('click', async () => {
    if (!pendingPlan) return toast('Choose a file first');
    state.scrollY = window.scrollY;
    if (await uploadPlan()) reload();
  });
  const rmPlan = $('#removePlan'); if (rmPlan) rmPlan.addEventListener('click', async () => { state.scrollY = window.scrollY; await api('/quotes/' + q.id + '/siteplan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: null, mime: null }) }); reload(); });
  $('#planNa').addEventListener('change', async e => { await api('/quotes/' + q.id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ siteplanNa: e.target.checked }) }); });

  // Sticky footer: Save is quiet, Send is deliberate — the QuickBooks pattern.
  if (isAdmin() && !$('#builderBar')) {
    const bar = document.createElement('div');
    bar.id = 'builderBar'; bar.className = 'builderbar';
    bar.innerHTML = `<span class="muted" id="barStatus">Auto-saves as you work</span>
      <button class="btn btn-ghost" id="barSave">Save</button>
      <button class="btn btn-blue" id="barSend" ${q.surchargesIncomplete || reviewOpen ? 'disabled title="' + (reviewOpen ? 'Confirm the copied-quote review list first' : 'Finish the surcharge settings first') + '" style="opacity:.5;cursor:not-allowed;"' : ''}>${q.sendCount ? 'Resend to client' : 'Send to client'} →</button>`;
    v.appendChild(bar);
    $('#barSave').addEventListener('click', async () => {
      await autosave(); $('#barStatus').textContent = 'Saved just now';
      setTimeout(() => { const el = $('#barStatus'); if (el) el.textContent = 'Auto-saves as you work'; }, 2500);
    });
    $('#barSend').addEventListener('click', () => openSendDialog(q));
  }

  function renderItemsTiered(q, c) {
    const lineMap = {}; (c.perLine || []).forEach(l => lineMap[l.id] = l);
    const cTier = q.defaultPackage || 'Standard';   // the package the value fields edit
    const row = it => {
      const cl = lineMap[it.id];
      const behav = BEHAV[it.behaviour] || '';
      let tierCells = '';
      if (cl) {
        TIERS.forEach(t => {
          const tv = cl.tiers[t];
          const on = cl.selected === t;
          tierCells += `<td class="center"><div class="tcell ${on ? 'sel' : ''} ${cl.tiered ? '' : 'na'}" data-tier-pick="${it.id}" data-t="${t}">
            <span class="sp">${esc(tv.spec || '')}</span><span class="pr">${money(tv.sell)}</span></div></td>`;
        });
      } else tierCells = `<td class="center muted" colspan="3">—</td>`;
      const diff = cl && cl.selected !== c.base;
      const up = diff && TIERS.indexOf(cl.selected) > TIERS.indexOf(c.base);
      return `<tr data-line="${it.id}" data-pi="${it.priceItemId || ''}" data-scope="${it.scope}" draggable="true" title="Double-click to add another one of these · drag to move">
        <td><span class="grip" title="Drag to move">⋮⋮</span><b>${esc(it.displayCode || it.code)}</b><br>${diff ? `<span class="tag ${up ? 't-up' : 't-down'}">${up ? '↑' : '↓'}</span>` : ''}</td>
        <td>${esc(it.name)}
          ${behav ? `<br><span class="tag tag-${it.behaviour === 'remeasurable' ? 'rem' : 'opt'}">${behav}</span>` : ''}
          ${it.hasSiblings ? `<input data-loc="${it.id}" value="${esc(it.locationNote || '')}" placeholder="where on site? e.g. front boundary" style="font-size:10.5px;margin-top:4px;width:100%;max-width:260px;" title="Shown to the client and on the crew's site PO">` : ''}
          <textarea data-desc="${it.id}" rows="2" placeholder="Scope description shown to the client…" style="font-size:10.5px;margin-top:4px;width:100%;">${esc(it.description || '')}</textarea>
          <label style="font-size:10px;display:flex;align-items:center;gap:6px;margin-top:4px;" title="Price this line from a supplier quote instead of the rate card">
            <input type="checkbox" data-vo="${it.id}" ${it.valueOverride ? 'checked' : ''} style="width:auto;"> site-specific value
            <span class="muted" style="font-size:9.5px;">rate card <s>${money(it.qty * (it.perTier[cTier] ? it.perTier[cTier].rate : 0))}</s></span></label>
          <div class="vofields" id="vo_${it.id}" style="display:${it.valueOverride ? 'block' : 'none'};margin-top:4px;">
            ${(it.customTiered ? TIERS : [cTier]).map(t => `<div style="display:flex;gap:4px;align-items:center;flex-wrap:wrap;margin-bottom:3px;">
              ${it.customTiered ? `<b style="font-size:9.5px;width:52px;">${t}</b>` : ''}
              <input data-val="${it.id}" data-t="${t}" type="number" step="0.01" value="${it.value && it.value[t] != null ? it.value[t] : ''}" placeholder="sell $/unit" style="width:84px;font-size:10.5px;" title="What the client pays per ${esc(it.unit || 'unit')} — the engine multiplies by qty">
              <input data-lcost="${it.id}" data-t="${t}" type="number" step="0.01" value="${it.lineCost && it.lineCost[t] != null ? it.lineCost[t] : ''}" placeholder="cost $/unit" style="width:84px;font-size:10.5px;" title="Our cost per ${esc(it.unit || 'unit')} — the engine multiplies by qty">
              <span class="muted vo-tot" data-vot="${it.id}" data-t="${t}" style="font-size:9.5px;"></span></div>`).join('')}
            <label style="font-size:9.5px;display:inline-flex;align-items:center;gap:5px;" title="Tick to enter a different sell and cost for Essential, Premium and Luxe">
              <input type="checkbox" data-votier="${it.id}" ${it.customTiered ? 'checked' : ''} style="width:auto;"> different per package${it.customTiered ? '' : ' <span class="muted">(one figure covers all three)</span>'}</label></div>
          ${it.descIsCustom ? '<span class="muted" style="font-size:9.5px;">edited for this quote</span>' : ''}
          <div style="display:flex;gap:4px;flex-wrap:wrap;margin-top:4px;align-items:center;">
            <select data-method="${it.id}" style="width:104px;font-size:10.5px;" title="How this deliverable is done">
              <option value="" ${!it.method ? 'selected' : ''}>Default</option>
              <option value="in" ${it.method === 'in' ? 'selected' : ''}>In-house</option>
              <option value="sub" ${it.method === 'sub' ? 'selected' : ''}>Subcontract</option>
              <option value="mixed" ${it.method === 'mixed' ? 'selected' : ''}>Mixed</option></select>
            <input data-waste="${it.id}" type="number" step="0.5" placeholder="waste%" value="${it.wastageOverride ?? ''}" style="width:66px;font-size:10.5px;" title="Site-specific wastage % — overrides the recipe default (odd-shaped sites)">
            ${(it.method === 'sub' || it.method === 'mixed') ? `<input data-subdays="${it.id}" type="number" step="0.5" placeholder="sub days" value="${it.subDays ?? ''}" style="width:74px;font-size:10.5px;" title="Days the subcontractor needs on site">` : ''}
          </div>
        </td>
        <td><input type="number" step="0.01" value="${it.qty}" data-qty="${it.id}" style="width:70px;"> ${esc(it.unit)}</td>
        ${tierCells}
        <td class="right"><span class="mv"><button class="btn btn-ghost btn-sm" data-move="${it.id}" data-dir="-1" title="Move up">▲</button><button class="btn btn-ghost btn-sm" data-move="${it.id}" data-dir="1" title="Move down">▼</button></span> ${it.priceItemId ? `<button class="btn btn-ghost btn-sm" data-dup="${it.id}" title="Add another one of these — e.g. a second retaining wall elsewhere on the property">+</button> ` : ''}${it.isCustom ? `<button class="btn btn-ghost btn-sm" data-cedit="${it.id}" title="Edit this custom deliverable">Edit</button> ` : ''}<button class="btn btn-danger btn-sm" data-del="${it.id}">✕</button></td></tr>`;
    };
    const head = `<table class="qb"><thead><tr><th>Code</th><th>Deliverable</th><th>Qty</th><th class="center">Essential</th><th class="center">Premium</th><th class="center">Luxe</th><th></th></tr></thead><tbody>`;
    $('#scope1').innerHTML = q.items.scope1.length ? head + q.items.scope1.map(row).join('') + '</tbody></table>' : '<p class="muted">No Scope 1 items yet.</p>';
    $('#scope2').innerHTML = q.items.scope2.length ? head + q.items.scope2.map(row).join('') + '</tbody></table>' : '<p class="muted">No Scope 2 items yet.</p>';
    if (c.mixed) {
      const up = c.changes.filter(x => x.up).reduce((a, x) => a + x.delta, 0);
      const dn = c.changes.filter(x => !x.up).reduce((a, x) => a + x.delta, 0);
      $('#changesBar').innerHTML = `<div class="changesbar"><b>${c.changes.length} change(s) from ${c.base}:</b>
        ${c.changes.map(x => `<span class="tag ${x.up ? 't-up' : 't-down'}">${x.up ? '↑' : '↓'} ${esc(x.code)} → ${esc(x.to)} ${x.delta >= 0 ? '+' : ''}${money(x.delta)}</span>`).join(' ')}
        <span style="margin-left:auto;">Upgrades <b class="delta-up">+${money(up)}</b> · Downgrades <b class="delta-down">${money(dn)}</b></span></div>`;
    } else $('#changesBar').innerHTML = '';
    v.querySelectorAll('[data-tier-pick]').forEach(cell => cell.addEventListener('click', async () => {
      const l = lineMap[cell.dataset.tierPick]; if (!l || !l.tiered) return;
      state.scrollY = window.scrollY;
      const t = cell.dataset.t;
      await api(`/quotes/${q.id}/items/${cell.dataset.tierPick}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tierOverride: t === c.base ? null : t }) });
      reload();
    }));
    v.querySelectorAll('[data-qty]').forEach(i => i.addEventListener('change', async () => { await api(`/quotes/${q.id}/items/${i.dataset.qty}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ qty: parseFloat(i.value) || 0 }) }); refreshCosting(); }));
    v.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', async () => { state.scrollY = window.scrollY; await api(`/quotes/${q.id}/items/${b.dataset.del}`, { method: 'DELETE' }); reload(); }));
    // Moving lines: ▲/▼ and drag-and-drop both send the scope's full order. The table is
    // re-ordered in place first so the move reads as instant; the reload only confirms it.
    const saveOrder = async tbody => {
      const rows = [...tbody.querySelectorAll('tr[data-line]')];
      state.scrollY = window.scrollY;
      await api(`/quotes/${q.id}/items-order`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: Number(rows[0].dataset.scope) || 1, ids: rows.map(r => r.dataset.line) }) });
      reload();
    };
    v.querySelectorAll('[data-move]').forEach(b => b.addEventListener('click', async () => {
      const tr = b.closest('tr'); const tbody = tr.parentElement;
      const other = Number(b.dataset.dir) < 0 ? tr.previousElementSibling : tr.nextElementSibling;
      if (!other) return;
      if (Number(b.dataset.dir) < 0) tbody.insertBefore(tr, other); else tbody.insertBefore(other, tr);
      await saveOrder(tbody);
    }));
    let dragging = null;
    v.querySelectorAll('tr[data-line]').forEach(tr => {
      tr.addEventListener('dragstart', e => {
        // Only a grab on the row itself (or the handle) starts a drag; a drag that starts
        // inside a text field must stay a text selection.
        if (e.target.closest && e.target.closest('input,textarea,select,button')) { e.preventDefault(); return; }
        dragging = tr; tr.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move';
        try { e.dataTransfer.setData('text/plain', tr.dataset.line); } catch (x) {}
      });
      tr.addEventListener('dragover', e => {
        if (!dragging || dragging === tr || dragging.parentElement !== tr.parentElement) return;
        e.preventDefault();
        const r = tr.getBoundingClientRect();
        const after = e.clientY > r.top + r.height / 2;
        tr.parentElement.insertBefore(dragging, after ? tr.nextSibling : tr);
      });
      tr.addEventListener('dragend', async () => {
        if (!dragging) return;
        const tb = dragging.parentElement; dragging.classList.remove('dragging'); dragging = null;
        await saveOrder(tb);
      });
    });
    // "Another one of these, somewhere else on the property." Two ways in: the + button and
    // a double-click on the row. Quantity starts empty so it has to be measured, not assumed.
    const duplicate = async id => {
      state.scrollY = window.scrollY;
      const r = await api(`/quotes/${q.id}/items/${id}/duplicate`, { method: 'POST' });
      if (r && r.error) return toast(r.error);
      toast('Added — set the quantity and where it is on site');
      reload();
    };
    v.querySelectorAll('[data-dup]').forEach(b => b.addEventListener('click', e => { e.stopPropagation(); duplicate(b.dataset.dup); }));
    v.querySelectorAll('tr[data-line]').forEach(tr => tr.addEventListener('dblclick', e => {
      // Never hijack a double-click inside a field — that's how you select a word.
      if (['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'OPTION'].includes(e.target.tagName)) return;
      if (!tr.dataset.pi) return toast('Custom lines can\'t be duplicated');
      duplicate(tr.dataset.line);
    }));
    v.querySelectorAll('[data-loc]').forEach(i => i.addEventListener('change', async () => {
      await api(`/quotes/${q.id}/items/${i.dataset.loc}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ locationNote: i.value }) });
      toast('Location saved');
    }));
    v.querySelectorAll('[data-method]').forEach(s => s.addEventListener('change', async () => { state.scrollY = window.scrollY; await api(`/quotes/${q.id}/items/${s.dataset.method}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method: s.value || null }) }); reload(); }));
    v.querySelectorAll('[data-waste]').forEach(i => i.addEventListener('change', async () => { await api(`/quotes/${q.id}/items/${i.dataset.waste}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ wastageOverride: i.value === '' ? null : parseFloat(i.value) }) }); refreshCosting(); toast('Wastage updated'); }));
    // Show/hide the fields in place. This used to call reload(), which re-fetched five
    // endpoints and rebuilt the whole quote — that was the freeze.
    v.querySelectorAll('[data-cedit]').forEach(b => b.addEventListener('click', () => {
      const line = [...(q.items.scope1 || []), ...(q.items.scope2 || [])].find(i => i.id === b.dataset.cedit);
      if (line) customDialog(q, line, reload);
    }));
    v.querySelectorAll('[data-vo]').forEach(c => c.addEventListener('change', async () => {
      const box = document.getElementById('vo_' + c.dataset.vo);
      if (box) box.style.display = c.checked ? 'block' : 'none';
      if (c.checked) { const f = box && box.querySelector('[data-val]'); if (f) f.focus(); }
      await api(`/quotes/${q.id}/items/${c.dataset.vo}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ valueOverride: c.checked }) });
      refreshCosting();
    }));
    // Per-unit figures. One figure covers all three packages unless the line is marked
    // "different per package" — saving only the default package left the other two on the
    // rate card (and at zero cost) the moment a client upgraded.
    const itemById = {}; [...(q.items.scope1 || []), ...(q.items.scope2 || [])].forEach(i => itemById[i.id] = i);
    const tiersFor = (id, t) => { const o = {}; (itemById[id] && itemById[id].customTiered ? [t] : TIERS).forEach(x => o[x] = x); return o; };
    const voTotals = id => {
      const it = itemById[id]; if (!it) return;
      v.querySelectorAll(`[data-vot="${id}"]`).forEach(sp => {
        const t = sp.dataset.t;
        const sv = parseFloat((v.querySelector(`[data-val="${id}"][data-t="${t}"]`) || {}).value), cv = parseFloat((v.querySelector(`[data-lcost="${id}"][data-t="${t}"]`) || {}).value);
        const qty = parseFloat(it.qty) || 0;
        const S = isNaN(sv) ? null : sv * qty, C = isNaN(cv) ? null : cv * qty;
        sp.innerHTML = S == null ? '' : `= ${money(S)}${C == null ? '' : ` · cost ${money(C)} · <b style="color:${S > 0 && (S - C) / S >= 0.25 ? 'var(--green)' : 'var(--red)'};">${S > 0 ? Math.round((S - C) / S * 1000) / 10 : 0}%</b>`}`;
      });
    };
    Object.keys(itemById).forEach(voTotals);
    v.querySelectorAll('[data-val]').forEach(i => {
      i.addEventListener('input', () => voTotals(i.dataset.val));
      i.addEventListener('change', async () => {
        const o = tiersFor(i.dataset.val, i.dataset.t); Object.keys(o).forEach(k => o[k] = i.value);
        await api(`/quotes/${q.id}/items/${i.dataset.val}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: o }) });
        refreshCosting(); toast('Value updated');
      });
    });
    v.querySelectorAll('[data-lcost]').forEach(i => {
      i.addEventListener('input', () => voTotals(i.dataset.lcost));
      i.addEventListener('change', async () => {
        const o = tiersFor(i.dataset.lcost, i.dataset.t); Object.keys(o).forEach(k => o[k] = i.value);
        await api(`/quotes/${q.id}/items/${i.dataset.lcost}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cost: o }) });
        refreshCosting(); toast('Cost updated');
      });
    });
    v.querySelectorAll('[data-votier]').forEach(c => c.addEventListener('change', async () => {
      const it = itemById[c.dataset.votier]; state.scrollY = window.scrollY;
      const body = { customTiered: c.checked };
      // Collapsing back to one figure: the default package's numbers become the figure.
      if (!c.checked && it) { body.value = {}; body.cost = {}; TIERS.forEach(t => { body.value[t] = it.value[cTier] ?? ''; body.cost[t] = it.lineCost[cTier] ?? ''; }); }
      await api(`/quotes/${q.id}/items/${c.dataset.votier}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      reload();
    }));
    v.querySelectorAll('[data-desc]').forEach(t => t.addEventListener('change', async () => {
      await api(`/quotes/${q.id}/items/${t.dataset.desc}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ description: t.value }) });
      toast('Description saved');
    }));
    v.querySelectorAll('[data-subdays]').forEach(i => i.addEventListener('change', async () => { await api(`/quotes/${q.id}/items/${i.dataset.subdays}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subDays: i.value === '' ? null : parseFloat(i.value) }) }); refreshCosting(); }));
  }

  // v65: client surcharge or discount, per deliverable and across the whole quote. Built into
  // the prices the client sees. Admin sets it; a discount below cost is flagged as it is typed.
  var adjCost = null;   // var: renderCostPanel runs before this line is reached
  function renderAdjCard(c) {
    const host = $('#adjCard'); if (!host) return;
    if (c) adjCost = c; c = adjCost || {};
    const admin = isAdmin(), locked = q.status === 'accepted';
    const lines = (c.perLine || []).map(l => ({ l, t: (l.tiers || {})[l.selected] || {}, row: [...q.items.scope1, ...q.items.scope2].find(r => r.id === l.id) || {} }));
    const any = !!q.clientAdjPct || lines.some(x => x.row.clientAdjPct);
    if (!admin && !any) { host.style.display = 'none'; return; }
    host.style.display = '';
    const below = new Set((c.belowCost || []).map(b => b.id));
    const pctTxt = p => !p ? '' : (p > 0 ? '+' : '') + p + '%';
    const ca = c.clientAdj || {};
    host.innerHTML = `<h2>Client surcharge or discount ${any ? '<span class="tag t-up">Applied</span>' : ''}</h2>
      <div class="sub">A percentage on any deliverable, or across the whole quote, for this client. <b>+50</b> charges 50% more; <b>-10</b> gives 10% off. It is built into the prices: the client sees only the final figures. Site surcharges are then worked out on the adjusted prices.${admin ? '' : ' Only an admin can change these.'}</div><div class="rule"></div>
      ${admin ? `<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:10px;"><label for="adj_q" style="font-weight:700;font-size:12.5px;">Whole quote</label><input id="adj_q" type="number" step="0.5" min="-95" max="500" value="${q.clientAdjPct || ''}" placeholder="0" style="width:90px;" ${locked ? 'disabled' : ''}> % <span class="muted" style="font-size:11.5px;">applies on top of each deliverable's own percentage</span></div>` : (q.clientAdjPct ? `<p style="font-size:12.5px;">Whole quote: <b>${pctTxt(q.clientAdjPct)}</b></p>` : '')}
      <div style="overflow-x:auto;"><table class="budtab"><thead><tr><th>Deliverable</th>${admin ? '<th class="right">Sheet price</th>' : ''}<th class="right">%</th><th class="right">Price to client</th>${admin ? '<th class="right">Our cost</th><th></th>' : ''}</tr></thead><tbody>
      ${lines.filter(x => admin || x.row.clientAdjPct || q.clientAdjPct).map(x => `<tr class="${below.has(x.l.id) ? 'adjbad' : ''}"><td><b>${esc(x.row.displayCode || x.l.code || '')}</b> ${esc(x.l.name || '')}${x.row.scope === 2 ? ' <span class="muted">(Scope 2)</span>' : ''}</td>
        ${admin ? `<td class="right">${money(x.t.baseSell)}</td>` : ''}
        <td class="right">${admin ? `<input type="number" step="0.5" min="-95" max="500" data-adj="${x.l.id}" value="${x.row.clientAdjPct || ''}" placeholder="0" style="width:80px;text-align:right;" ${locked ? 'disabled' : ''}>` : esc(pctTxt(x.row.clientAdjPct))}</td>
        <td class="right"><b>${money(x.t.sell)}</b></td>
        ${admin ? `<td class="right">${money(x.t.cost)}</td><td>${below.has(x.l.id) ? `<span class="tag tag-rem">Below cost by ${money(x.t.cost - x.t.sell)}</span>` : (x.t.adj > 0.005 ? `<span class="muted">+${money(x.t.adj)}</span>` : x.t.adj < -0.005 ? `<span class="muted">−${money(-x.t.adj)}</span>` : '')}</td>` : ''}</tr>`).join('')}
      </tbody></table></div>
      ${admin && ((c.belowCost || []).length || c.quoteBelowCost) ? `<div class="emailbar failed" style="margin-top:10px;"><b>${c.quoteBelowCost ? 'With these discounts the whole quote sells below cost.' : `${c.belowCost.length} deliverable${c.belowCost.length === 1 ? ' is' : 's are'} discounted below our cost.`}</b><br>${(c.belowCost || []).map(b => `${esc(b.code)} ${esc(b.name)}: client pays ${money(b.sell)}, costs us ${money(b.cost)}, short ${money(b.short)}`).join('<br>')}<br><span style="font-size:11px;">You can still send it; you will be asked to confirm.</span></div>` : ''}
      ${admin && ca.any ? `<div class="legend" style="margin-top:8px;">Effect on this job: client surcharges <b>+${money(ca.surcharges)}</b>, client discounts <b>−${money(-ca.discounts)}</b>, net <b>${ca.net >= 0 ? '+' : '−'}${money(Math.abs(ca.net))}</b>. Gross margin before them ${money(ca.marginBefore)} (${ca.marginBeforePct}%), after ${money(c.grossMargin)} (${c.grossMarginPct}%).</div>` : ''}
      ${locked && admin ? '<div class="muted" style="font-size:11.5px;margin-top:6px;">This quote is signed. Make a new revision to change its prices.</div>' : ''}`;
    if (!admin || locked) return;
    const put = async body => {
      const r = await api(`/quotes/${q.id}/client-adjust`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (r.error) { toast(r.error); return; }
      if ((r.belowCost || []).length || r.quoteBelowCost) toast(r.quoteBelowCost ? 'Warning: the whole quote is now below cost' : `Warning: ${r.belowCost.map(b => b.code).join(', ')} now below cost`);
      state.scrollY = window.scrollY; reload();
    };
    host.querySelectorAll('[data-adj]').forEach(i => i.addEventListener('change', () => put({ items: { [i.dataset.adj]: i.value } })));
    $('#adj_q').addEventListener('change', e => put({ quotePct: e.target.value }));
  }
  function renderCostPanel(c) {
    renderAdjCard(c);
    const s = c.selected || {};
    if (isAdmin()) {
      const ok = !c.belowTarget;
      $('#costCard').innerHTML = `<h2>Cost, gross margin & site time ${c.mixed ? '<span class="tag t-up">Mixed selection</span>' : ''}</h2>
        <div class="sub">Gross margin only — overheads come off at year-end (Jobs tab). Sell = pricing sheet; guide = cost + ${c.target}% (${esc($('#f_ctier') ? $('#f_ctier').value : '')} target). GST is added at the very end.</div><div class="rule"></div>
        <div class="grid4">
          <div class="stat"><div class="k">Materials + delivery + plant</div><div class="v">${money((s.matCost || 0) + (s.delivery || 0) + (s.plant || 0))}</div></div>
          <div class="stat"><div class="k">Own labour</div><div class="v">${money(s.labCost)}</div></div>
          <div class="stat"><div class="k">Subcontract</div><div class="v">${money(s.subCost)}</div></div>
          <div class="stat hero"><div class="k">Total cost</div><div class="v">${money(s.cost)}</div></div>
        </div>
        <div class="grid4" style="margin-top:10px;">
          <div class="stat"><div class="k">Sell (ex GST)</div><div class="v">${money(s.sell)}</div></div>
          <div class="admin-only"><div class="k">🔒 Gross margin</div><div class="v" style="color:${ok ? 'var(--green)' : 'var(--red)'};">${money(c.grossMargin)} · ${c.grossMarginPct}%</div><div style="font-size:10px;color:${ok ? 'var(--green)' : 'var(--red)'};font-weight:700;">${ok ? 'Above' : 'BELOW'} ${c.target}% target</div></div>
          <div class="stat"><div class="k">Cost-plus guide (${c.target}%)</div><div class="v">${money(c.guidePrice)}</div><div style="font-size:10px;color:var(--grey);">Guide only — sheet sets sell</div></div>
          <div class="stat time"><div class="k">Total site duration</div><div class="v">${c.days} days</div>
            <div style="font-size:10px;color:#e0d0f5;line-height:1.5;">Our crew ${c.crewDays}d (${c.hours} person-hrs, crew ${c.crew})<br>Subcontractors ${c.subDays}d<br><b>Total ${c.days}d = crew + subbies</b></div></div>
        </div>
        ${c.clientAdj && c.clientAdj.any ? `<div class="grid4" style="margin-top:10px;">
          <div class="stat"><div class="k">Sell before client adjustments</div><div class="v">${money(c.clientAdj.sellBefore)}</div><div style="font-size:10px;color:var(--grey);">margin ${money(c.clientAdj.marginBefore)} · ${c.clientAdj.marginBeforePct}%</div></div>
          <div class="stat goodbox"><div class="k">Client surcharges</div><div class="v">+${money(c.clientAdj.surcharges)}</div></div>
          <div class="stat ${c.clientAdj.discounts < 0 ? 'warnbox' : ''}"><div class="k">Client discounts</div><div class="v">−${money(-c.clientAdj.discounts)}</div></div>
          <div class="stat ${(c.belowCost || []).length || c.quoteBelowCost ? 'warnbox' : ''}"><div class="k">Net effect on profit</div><div class="v">${c.clientAdj.net >= 0 ? '+' : '−'}${money(Math.abs(c.clientAdj.net))}</div>${(c.belowCost || []).length ? `<div style="font-size:10px;color:var(--red);font-weight:700;">${c.belowCost.length} item${c.belowCost.length === 1 ? '' : 's'} below cost</div>` : ''}</div>
        </div>` : ''}
        <div class="legend">GST on the final client total: sell ${money(s.sell)} + GST ${money(s.sell * 0.1)} = <b>${money(s.sell * 1.1)}</b> inc. GST (before surcharges/Scope 2).</div>`;
    } else {
      $('#costCard').innerHTML = `<h2>Costing</h2><div class="rule"></div>
        <div class="grid3">
          <div class="stat"><div class="k">Total cost</div><div class="v">${money(s.cost)}</div></div>
          <div class="stat"><div class="k">Sell (ex GST)</div><div class="v">${money(s.sell)}</div></div>
          <div class="stat time"><div class="k">Total site duration</div><div class="v">${c.days} days</div>
            <div style="font-size:10px;color:#e0d0f5;line-height:1.5;">Our crew ${c.crewDays}d · Subcontractors ${c.subDays}d</div></div>
        </div>`;
    }
  }
}

function renderChecklist(checklist) {
  const host = $('#qchecklist'); if (!host) return;
  const cats = {}; (checklist || []).forEach(c => { (cats[c.category] = cats[c.category] || []).push(c); });
  host.innerHTML = Object.entries(cats).map(([cat, items]) => `<div style="margin-bottom:8px;"><div style="font-weight:800;font-size:11px;text-transform:uppercase;color:var(--grey);margin-bottom:4px;">${esc(cat)}</div>
    ${items.map(c => `<div class="check-row"><input type="checkbox" data-chk="${c.id}" ${c.checked ? 'checked' : ''}> ${esc(c.label)} ${c.critical ? '<span class="tag tag-rem">Critical</span>' : ''}</div>`).join('')}</div>`).join('');
  host.querySelectorAll('[data-chk]').forEach(cb => cb.addEventListener('change', async () => {
    state.scrollY = window.scrollY;
    await api(`/checklist/quote/${state.quoteId}/item/${cb.dataset.chk}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ checked: cb.checked, checkedBy: USER ? USER.name : 'Estimator' }) });
    quoteEditor($('#view'));
  }));
}

// ---------------- JOBS (won register + FY close) ----------------
// v62: a job's budget. Drafted from the signed quote's costing less the target saving; an admin
// adjusts it, sets the start date and approves, which releases the job to site. Non-admins see
// the days only. Rules: server/utils/budget.js, BUDGETS.md.
const shortDay = d => d ? new Date(d + 'T00:00:00Z').toLocaleDateString('en-AU', { timeZone: 'UTC', day: 'numeric', month: 'short' }) : '';
async function budgetDialog(quoteId, done) {
  document.querySelectorAll('.modal-bg.budbg').forEach(x => x.remove());
  const bg = document.createElement('div'); bg.className = 'modal-bg budbg';
  bg.innerHTML = `<div class="modal" style="max-width:720px;" role="dialog" aria-modal="true"><div class="loading">Loading…</div></div>`;
  document.body.appendChild(bg);
  const close = () => { bg.remove(); if (done) done(); };
  bg.addEventListener('click', e => { if (e.target === bg) close(); });
  const box = $('.modal', bg), admin = isAdmin();
  const post = (path, body, method) => api('/budgets/' + quoteId + path, { method: method || 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const draw = b => {
    if (!b || b.error) { box.innerHTML = `<p>${esc((b && b.error) || 'Could not load.')}</p><button class="btn btn-ghost" id="bd_x">Close</button>`; $('#bd_x', box).addEventListener('click', close); return; }
    const locked = b.approved, ro = locked || !admin ? 'disabled' : '';
    const head = `<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;"><div><h2 style="margin:0 0 3px;">${admin ? 'Budget' : 'Job brief'} · ${esc(b.quoteNumber)}</h2><div class="sub">${esc(b.client || '')}${b.address ? ' · ' + esc(b.address) : ''}</div></div><button class="btn btn-ghost btn-sm" id="bd_x">Close</button></div>`;
    if (!b.exists) {
      box.innerHTML = `${head}<div class="rule"></div><p class="muted">This job was signed before budgets were introduced, so nothing is held for it. ${admin ? 'You can still add a budget to it.' : ''}</p>${admin ? '<button class="btn btn-blue" id="bd_make">Draft a budget from the quote</button>' : ''}`;
      $('#bd_x', box).addEventListener('click', close);
      if (admin) $('#bd_make', box).addEventListener('click', async () => draw(await post('/draft')));
      return;
    }
    const state2 = locked ? `<span class="tag tag-accepted">Approved${b.approvedBy ? ' by ' + esc(b.approvedBy) : ''}</span>` : b.required ? '<span class="tag tag-rem">Not released</span>' : '<span class="tag tag-draft">Draft</span>';
    box.innerHTML = `${head}
      <div style="margin:8px 0;">${state2} ${b.smallJob ? '<span class="tag tag-draft">small job · short site routine</span>' : ''} ${b.site ? `<span class="muted" style="font-size:11.5px;">Site tool: ${b.site.live ? 'site is live' : 'site not started'}${b.site.supervisor ? ' · ' + esc(b.site.supervisor) : ' · no supervisor yet'}</span>` : ''}</div>
      ${admin ? `<table class="budtab"><thead><tr><th>Category</th><th class="right">Costed in the quote</th><th class="right">Budget</th></tr></thead><tbody>
        ${b.kinds.filter(k => k.costed || k.budget).map(k => `<tr><td>${esc(k.label)}</td><td class="right">${money(k.costed)}</td><td class="right"><input type="number" min="0" step="1" data-bk="${k.key}" value="${k.budget}" ${ro} style="width:120px;text-align:right;"></td></tr>`).join('')}
        <tr style="font-weight:800;"><td>Total</td><td class="right">${money(b.costedTotal)}</td><td class="right" id="bd_tot">${money(b.budgetTotal)}</td></tr></tbody></table>
      <div class="grid4" style="margin-top:10px;">
        <div class="stat"><div class="k">Contract ex GST</div><div class="v">${money(b.sellExGst)}</div></div>
        <div class="stat"><div class="k">Margin as costed</div><div class="v">${b.costedMarginPct != null ? b.costedMarginPct + '%' : '—'}</div></div>
        <div class="stat goodbox"><div class="k">Margin at budget</div><div class="v" id="bd_mg">${b.budgetMarginPct != null ? b.budgetMarginPct + '%' : '—'}</div></div>
        <div class="stat"><div class="k">Target saving</div><div class="v"><input type="number" id="bd_pct" min="0" max="50" step="0.5" value="${b.savingPct}" ${ro} style="width:70px;font:inherit;font-weight:800;"> %</div><div style="font-size:10px;color:var(--grey);">changing it re-works every line</div></div>
      </div>` : ''}
      <div class="grid4" style="margin-top:10px;">
        <div class="field"><label for="bd_days">Crew days allowed</label><input id="bd_days" type="number" min="0" step="0.5" value="${b.crewDays}" ${ro}><div class="muted" style="font-size:10.5px;">quote costed ${b.costedCrewDays} · crew of ${b.crew}</div></div>
        <div class="field"><label>Subcontractor days</label><input value="${b.subDays || 0}" disabled></div>
        <div class="field"><label for="bd_start">Start date <span class="reqmark">required</span></label><input id="bd_start" type="date" value="${esc(b.startDate || '')}" ${ro}><div class="muted" style="font-size:10.5px;">the site goes live this day</div></div>
        <div class="field"><label for="bd_small">Site routine</label><select id="bd_small" ${ro}><option value="auto" ${!b.smallJobSet ? 'selected' : ''}>Automatic (${b.smallJob && !b.smallJobSet ? 'short' : b.smallJobSet ? '2 days or less = short' : 'full'})</option><option value="1" ${b.smallJobSet && b.smallJob ? 'selected' : ''}>Short: daily steps only</option><option value="0" ${b.smallJobSet && !b.smallJob ? 'selected' : ''}>Full routine</option></select></div>
      </div>
      <div class="field"><label for="bd_notes">Notes for site (printed on both copies)</label><textarea id="bd_notes" rows="2" ${ro}>${esc(b.notes || '')}</textarea></div>
      <details style="margin:6px 0 10px;"><summary style="cursor:pointer;font-weight:700;font-size:12.5px;">Scope (${b.lines.length} items)</summary><div style="overflow-x:auto;"><table class="budtab"><thead><tr><th>Item</th><th class="right">Qty</th><th class="right">Hours</th>${admin ? '<th class="right">Costed</th>' : ''}</tr></thead><tbody>
        ${b.lines.map(l => `<tr><td>${l.code ? `<b>${esc(l.code)}</b> ` : ''}${esc(l.name)}</td><td class="right">${l.qty != null ? l.qty : ''} ${esc(l.unit || '')}</td><td class="right">${l.hours || ''}</td>${admin ? `<td class="right">${money(l.cost)}</td>` : ''}</tr>`).join('')}</tbody></table></div></details>
      <div class="secerr" id="bd_err" role="alert"></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:space-between;align-items:center;">
        <div style="display:flex;gap:8px;flex-wrap:wrap;">${admin ? `<a class="btn btn-ghost btn-sm" href="/api/budgets/${esc(quoteId)}/print?copy=office" target="_blank" rel="noopener">Office copy (with cost)</a>` : ''}<a class="btn btn-ghost btn-sm" href="/api/budgets/${esc(quoteId)}/print?copy=site" target="_blank" rel="noopener">Site copy (no cost)</a></div>
        ${!admin ? '' : locked ? `<button class="btn btn-ghost" id="bd_reopen">Reopen to change</button>` : `<div style="display:flex;gap:8px;flex-wrap:wrap;"><button class="btn btn-ghost btn-sm" id="bd_rebuild" title="Throw away edits and work it out again from the quote">Reset from quote</button><button class="btn btn-ghost" id="bd_save">Save draft</button><button class="btn btn-blue" id="bd_ok">Approve and release to site</button></div>`}
      </div>`;
    $('#bd_x', box).addEventListener('click', close);
    if (!admin) return;
    const err = m => { const e = $('#bd_err', box); e.textContent = m || ''; e.style.display = m ? 'block' : 'none'; };
    if (locked) { $('#bd_reopen', box).addEventListener('click', async () => { if (!confirm('Reopen this budget? The job goes back to "Not released" until you approve it again. A site that is already live stays live.')) return; draw(await post('/reopen')); }); return; }
    const body = () => { const o = { budget: {}, crewDays: $('#bd_days', box).value, startDate: $('#bd_start', box).value, notes: $('#bd_notes', box).value, savingPct: $('#bd_pct', box).value };
      const sm = $('#bd_small', box).value; o.smallJob = sm === 'auto' ? 'auto' : sm === '1';
      box.querySelectorAll('[data-bk]').forEach(i => { o.budget[i.dataset.bk] = i.value; }); return o; };
    const retotal = () => { let t = 0; box.querySelectorAll('[data-bk]').forEach(i => { t += parseFloat(i.value) || 0; }); $('#bd_tot', box).textContent = money(t); $('#bd_mg', box).textContent = b.sellExGst > 0 ? (Math.round((b.sellExGst - t) / b.sellExGst * 1000) / 10) + '%' : '—'; };
    box.querySelectorAll('[data-bk]').forEach(i => i.addEventListener('input', retotal));
    $('#bd_pct', box).addEventListener('change', async () => { const r = await post('', { savingPct: $('#bd_pct', box).value, startDate: $('#bd_start', box).value, notes: $('#bd_notes', box).value }, 'PUT'); if (r.error) return err(r.error); draw(r); });
    $('#bd_save', box).addEventListener('click', async () => { const o = body(); delete o.savingPct; const r = await post('', o, 'PUT'); if (r.error) return err(r.error); toast('Draft saved'); draw(r); });
    $('#bd_rebuild', box).addEventListener('click', async () => { if (!confirm('Work the budget out again from the quote? Your edits to the amounts and days are replaced.')) return; draw(await post('/draft', { rebuild: true })); });
    $('#bd_ok', box).addEventListener('click', async () => {
      const o = body(); delete o.savingPct;
      if (!o.startDate) return err('Set the start date. The site goes live on that day.');
      const r = await post('/approve', o); if (r.error) return err(r.error);
      toast(`${b.quoteNumber} released · starts ${shortDay(r.startDate)}`); draw(r);
    });
  };
  draw(await api('/budgets/' + quoteId));
}
async function jobsTab(v) {
  const [data, budgets, relAlerts] = await Promise.all([api('/jobs?fy=' + state.jobsFy), api('/budgets'), api('/budgets/alerts')]);
  const bud = {}; (Array.isArray(budgets) ? budgets : []).forEach(b => { bud[b.quoteId] = b; });
  const relChip = jb => { const b = bud[jb.id]; if (!b || jb.jobStatus === 'complete' || jb.replacedBy) return '';
    const site = b.site ? (b.site.live ? `Site live${b.site.supervisor ? ' · ' + esc(b.site.supervisor) : ''}` : `Site not started${b.site.supervisor ? ' · ' + esc(b.site.supervisor) : ' · no supervisor'}`) : (b.required ? 'No site yet' : '');
    if (b.required && !b.released) return `<br><span class="tag tag-rem" title="Signed, but an admin has not approved the budget and start date. The purchase order cannot be issued and the site stays closed.">Not released</span>`;
    if (b.status === 'approved') return `<br><span class="tag tag-accepted" title="Budget approved">Released${b.startDate ? ' · starts ' + esc(shortDay(b.startDate)) : ''}</span>${b.smallJob ? ' <span class="tag tag-draft" title="2 crew days or less: the site runs the short daily routine">small job</span>' : ''}${site ? `<br><span class="muted" style="font-size:10.5px;">${site}</span>` : ''}`;
    return b.status === 'draft' ? `<br><span class="tag tag-draft">Budget in draft</span>` : ''; };
  const fys = data.fys || [];
  v.innerHTML = `<div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
      <div><h2>Projects</h2><div class="sub"><b>Forecast</b> = the locked Selections plan. <b>Cost to date</b> = lines actually delivered or invoiced. <b>Projected final</b> = landed + committed + still-to-come at plan rates — the honest "where will this end up". Drift compares projected against forecast.</div></div>
      <div style="display:flex;gap:10px;align-items:flex-end;">
        <label style="font-size:11px;display:flex;align-items:center;gap:7px;padding-bottom:8px;"><input type="checkbox" id="gstTog" ${state.incGst ? 'checked' : ''} style="width:auto;"> Show inc. GST</label>
        <div class="field" style="margin:0;"><label>Financial year</label><select id="fySel"><option value="all">All years</option>${fys.map(f => `<option value="${f}" ${state.jobsFy === f ? 'selected' : ''}>${f}</option>`).join('')}</select></div>
      </div>
    </div>
    <div class="rule"></div>
    ${relAlerts && relAlerts.count ? `<div class="relbox"><b>Not ready for site</b>
      ${(relAlerts.unreleased || []).map(x => `<div>• <b>${esc(x.quoteNumber)}</b> ${esc(x.client || '')}: signed ${x.days ? x.days + ' day' + (x.days === 1 ? '' : 's') + ' ago' : 'today'}, budget not approved. ${isAdmin() ? `<button class="btn btn-blue btn-sm" data-bud="${esc(x.quoteId)}">Set budget</button>` : ''}</div>`).join('')}
      ${(relAlerts.startRisk || []).map(x => `<div>• <b>${esc(x.quoteNumber)}</b> ${esc(x.client || '')}: ${x.started ? 'started' : 'starts'} ${esc(shortDay(x.startDate))}, but ${esc(x.why)}. Fix it in the Site Management Tool.</div>`).join('')}</div>` : ''}
    <div class="legend" style="margin-bottom:6px;">Showing <b>${state.incGst ? 'INCLUDING' : 'EXCLUDING'} GST</b>. Margins are calculated ex-GST either way. A job signed from now on is <b>not released</b> to site until an admin approves its budget and start date.</div>
    <table class="resp"><thead><tr><th>Quote</th><th>Client</th><th>FY</th><th>Package</th>${isAdmin() ? `<th class="right">Sell ${state.incGst ? 'inc' : 'ex'} GST</th><th class="right">Forecast cost</th><th class="right">Forecast GM</th><th class="right">Cost to date</th><th class="right">Projected final</th><th class="right">Projected GM</th><th>Drift</th>` : ''}<th>Status</th><th></th></tr></thead><tbody>
    ${(data.jobs || []).map(jb => {
      return `<tr><td data-l="Quote"><b>${esc(jb.quoteNumber)}</b></td><td data-l="Client">${esc(jb.client || '')}</td><td data-l="FY">${esc(jb.fy || '')}</td><td>${esc(jb.tier || '')}${jb.mixed ? ' <span class="tag t-up">mixed</span>' : ''}</td>
      ${!isAdmin() ? '' : `<td class="right">${money(jb.sellExGst * (state.incGst ? 1.1 : 1))}</td>
      <td class="right">${jb.forecastCost != null ? money(jb.forecastCost * (state.incGst ? 1.1 : 1)) : '—'}</td>
      <td class="right"><b>${jb.forecastGMPct != null ? jb.forecastGMPct + '%' : '—'}</b></td>
      <td class="right">${jb.costToDate != null ? money(jb.costToDate * (state.incGst ? 1.1 : 1)) + (jb.spentPct ? ` <span class="muted">(${jb.spentPct}%)</span>` : '') : '—'}${jb.committed ? `<br><span class="muted" style="font-size:10px;" title="Ordered but not yet delivered">+${money(jb.committed)} committed</span>` : ''}</td>
      <td class="right">${jb.projectedCost != null ? money(jb.projectedCost * (state.incGst ? 1.1 : 1)) : '—'}</td>
      <td class="right"><b style="color:${jb.projectedGMPct == null ? 'var(--grey)' : jb.projectedGMPct >= (jb.forecastGMPct || 0) ? 'var(--green)' : 'var(--red)'};">${jb.projectedGMPct != null ? jb.projectedGMPct + '%' : '—'}</b></td>
      <td>${jb.driftPts == null ? '<span class="muted">—</span>' : `<span class="tag ${jb.driftPts >= 0 ? 'tag-accepted' : 'tag-superseded'}">${jb.driftPts > 0 ? '+' : ''}${jb.driftPts} pts</span>`}</td>`}
      <td><span class="tag ${jb.jobStatus === 'complete' ? 'tag-closed' : 'tag-open'}">${jb.jobStatus}</span>${relChip(jb)}${jb.replacedBy ? `<br><span class="tag tag-superseded" title="A newer revision of this quote has been signed">replaced by ${esc(jb.replacedBy.quoteNumber)}</span>` : ''}</td>
      <td class="right">${!jb.replacedBy ? `<button class="btn btn-ghost btn-sm" data-bud="${jb.id}" title="${isAdmin() ? 'Budget, start date and release to site' : 'Days allowed and the site copy'}">${isAdmin() ? 'Budget' : 'Job brief'}</button> ` : ''}${jb.replacedBy && isAdmin() ? `<button class="btn btn-danger btn-sm" data-close-old="${jb.id}" data-by="${jb.replacedBy.id}" data-by-num="${esc(jb.replacedBy.quoteNumber)}" title="Close this job — it was replaced by ${esc(jb.replacedBy.quoteNumber)}">Close ${esc(jb.quoteNumber)}</button> ` : ''}${jb.poId ? `<button class="btn btn-ghost btn-sm" data-po="${jb.poId}">PO</button>` : ''}</td></tr>`;
    }).join('') || '<tr><td colspan="12" class="muted">No jobs won yet.</td></tr>'}</tbody></table>
    ${!isAdmin() ? '' : `<div class="grid4" style="margin-top:12px;">
      <div class="stat"><div class="k">Gross margin (before overheads)</div><div class="v">${(data.summary || {}).grossPct || 0}%</div></div>
      <div class="stat"><div class="k">Overhead allocated</div><div class="v">${money((data.summary || {}).overhead || 0)}</div><div style="font-size:10px;color:var(--grey);">${money(data.overheadDailyRate || 0)} per crew-day</div></div>
      <div class="stat hero"><div class="k">Net-of-overhead margin</div><div class="v">${(data.summary || {}).netPct || 0}%</div></div>
      <div class="stat"><div class="k">Jobs shown</div><div class="v">${(data.jobs || []).length}</div></div>
    </div>
    </div>`}
    ${isAdmin() ? '<div class="legend">Gross margin is before overheads. The net figure allocates business overheads (supervisor, office, vehicles, insurances — not site labour) by crew-days. Year-end close still uses your real annual figures.</div>' : '<div class="legend">Job costs and margins are visible to admin only.</div>'}
  </div>
  <div class="card"><h2>Year-end close — net margin</h2><div class="sub">Enter the year's overheads (office, insurance, vehicles…) once actual costs are known, then close the year.</div><div class="rule"></div>
    <div id="yearend">${fys.length ? '' : '<p class="muted">No completed financial years yet.</p>'}</div></div>`;
  $('#fySel').addEventListener('change', e => { state.jobsFy = e.target.value; jobsTab(v); });
  $('#gstTog').addEventListener('change', e => { state.incGst = e.target.checked; jobsTab(v); });
  v.querySelectorAll('[data-po]').forEach(b => b.addEventListener('click', () => { state.tab = 'po'; state.poId = b.dataset.po; shell(); }));
  v.querySelectorAll('[data-bud]').forEach(b => b.addEventListener('click', () => budgetDialog(b.dataset.bud, () => jobsTab(v))));
  v.querySelectorAll('[data-close-old]').forEach(b => b.addEventListener('click', async () => {
    if (!confirm(`Close this job as superseded by ${b.dataset.byNum}?\n\nIt stops counting in Projects, Selections and revenue. The signed contract record is kept.`)) return;
    const r = await api(`/quotes/${b.dataset.closeOld}/supersede`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ byId: b.dataset.by }) });
    if (r.error) return toast(r.error);
    toast(`${r.closed} closed — superseded by ${r.by}`); route();
  }));
  if (fys.length) {
    const fy = state.jobsFy !== 'all' ? state.jobsFy : fys[0];
    const y = await api('/jobs/yearend/' + fy);
    const oh = y.overheads || {};
    $('#yearend').innerHTML = `
      <div class="grid4">
        <div class="stat"><div class="k">${fy} revenue (won jobs)</div><div class="v">${money(y.revenue * (state.incGst ? 1.1 : 1))}</div></div>
        <div class="stat"><div class="k">Actual cost</div><div class="v">${money(y.actualCost * (state.incGst ? 1.1 : 1))}</div></div>
        <div class="stat"><div class="k">Gross margin</div><div class="v">${money(y.grossMargin)} · ${y.grossMarginPct}%</div></div>
        <div class="stat ${y.netMargin >= 0 ? 'goodbox' : 'warnbox'}"><div class="k">NET margin (after overheads)</div><div class="v" style="color:${y.netMargin >= 0 ? 'var(--green)' : 'var(--red)'};">${money(y.netMargin)} · ${y.netMarginPct}%</div></div>
      </div>
      <div class="grid4" style="margin-top:12px;">
        ${['office', 'insurance', 'vehicles', 'other'].map(k => `<div class="field"><label>Overheads — ${k}</label><input data-oh="${k}" type="number" value="${oh[k] || ''}" ${y.closed ? 'disabled' : ''}></div>`).join('')}
      </div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
        ${y.closed ? `<span class="tag tag-closed">Year closed ${y.closedAt ? sydTime(y.closedAt).slice(0, 10) : ''}</span><button class="btn btn-ghost btn-sm" id="reopenFy">Reopen</button>`
        : `<button class="btn btn-ghost" id="saveOh">Save overheads</button><button class="btn btn-blue" id="closeFy">Close ${fy}</button>`}
        <span class="muted" style="font-size:11px;">Overheads total: <b>${money(y.overheadsTotal)}</b> · ${y.jobs} job(s), ${y.jobsWithActuals} with PO actuals</span>
      </div>`;
    const saveOh = $('#saveOh'); if (saveOh) saveOh.addEventListener('click', async () => {
      const body = {}; v.querySelectorAll('[data-oh]').forEach(i => body[i.dataset.oh] = parseFloat(i.value) || 0);
      await api('/jobs/yearend/' + fy + '/overheads', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      toast('Overheads saved'); jobsTab(v);
    });
    const closeFy = $('#closeFy'); if (closeFy) closeFy.addEventListener('click', async () => {
      const body = {}; v.querySelectorAll('[data-oh]').forEach(i => body[i.dataset.oh] = parseFloat(i.value) || 0);
      await api('/jobs/yearend/' + fy + '/overheads', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (confirm('Close ' + fy + '? Overheads lock until reopened.')) { await api('/jobs/yearend/' + fy + '/close', { method: 'POST' }); toast(fy + ' closed'); jobsTab(v); }
    });
    const reopenFy = $('#reopenFy'); if (reopenFy) reopenFy.addEventListener('click', async () => { await api('/jobs/yearend/' + fy + '/reopen', { method: 'POST' }); jobsTab(v); });
  }
}

// ---------------- PURCHASE ORDERS ----------------
async function poList(v) {
  v.innerHTML = `<div class="card"><h2>Purchase Orders</h2><div class="sub">Created on acceptance. PO # = quote number. Edit lines to match the site — the final PO drives actual margin in Jobs.</div><div class="rule"></div><div id="potable">Loading…</div></div>`;
  const list = await api('/purchase-orders');
  $('#potable').innerHTML = list.length ? `<table><thead><tr><th>PO #</th><th>Client / site</th><th>Status</th>${isAdmin() ? '<th class="right">Actual cost</th>' : ''}<th>Prints</th><th></th></tr></thead><tbody>
    ${list.map(po => `<tr><td><b>PO ${esc(po.poNumber)}</b></td><td>${esc(po.client || '')} · ${esc(po.address || '')}</td><td><span class="tag tag-${po.status === 'open' ? 'open' : 'closed'}">${po.status}</span></td>${isAdmin() ? `<td class="right">${money(po.actualCost)}</td>` : ''}<td>${po.prints}</td><td class="right"><button class="btn btn-ghost btn-sm" data-po="${po.id}">Open</button></td></tr>`).join('')}
    </tbody></table>` : '<p class="muted">No purchase orders yet — they appear when a client accepts a quote.</p>';
  v.querySelectorAll('[data-po]').forEach(b => b.addEventListener('click', () => { state.poId = b.dataset.po; route(); }));
}
async function poEditor(v) {
  const po = await api('/purchase-orders/' + state.poId);
  const admin = isAdmin();
  const VSTAT = { ordered: 't-ordered', delivered: 't-delivered', invoiced: 't-invoiced' };
  v.innerHTML = `
  <div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
      <div><h2>PO ${esc(po.poNumber)} — ${esc(po.client)}</h2><div class="sub">${esc(po.address || '')}</div></div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        <button class="btn btn-ghost btn-sm" id="backPo">← All POs</button>
        <a class="btn btn-blue btn-sm" href="/api/purchase-orders/${po.id}/print/site" target="_blank">🖨 Print SITE copy (no $)</a>
        ${admin ? (po.status === 'open' ? '<button class="btn btn-danger btn-sm" id="closePo">Close PO (site complete)</button>' : '<button class="btn btn-ghost btn-sm" id="reopenPo">Reopen</button>') : ''}
        ${admin ? '<button class="btn btn-ghost btn-sm" id="resetPo">↺ Reset to quote</button>' : ''}
        ${admin ? '<button class="btn btn-ghost btn-sm" id="supersedePo">⇪ Job changed — new PO revision</button>' : ''}
      </div>
    </div>
    <div class="rule"></div>
    <div class="grid3">
      <div class="stat time"><div class="k">Total site duration</div><div class="v">${po.siteDays} days</div><div style="font-size:10px;color:#e0d0f5;">crew ${po.crewDays}d + subbies ${po.subDays}d</div></div>
      <div class="stat"><div class="k">Crew size</div><div class="v">${po.crewSize} people</div></div>
      <div class="stat"><div class="k">PO revision</div><div class="v">R${po.revision}${po.superseded ? ' (superseded)' : ''}</div></div>
    </div>
  </div>

  <div class="card">
    <div class="grid2">
      <div>
        <div class="scope-title">Site copy — approved deliverables (no $)</div>
        <table><thead><tr><th>Code</th><th>Item / spec + hrs</th><th>Qty</th></tr></thead><tbody>
          ${po.siteItems.map(i => `<tr><td><b>${esc(i.code || '')}</b></td><td>${esc(i.name)}${i.spec ? `<br><span class="muted" style="font-size:11px;white-space:pre-line;">${esc(i.spec)}</span>` : ''}</td><td>${i.qty} ${esc(i.unit || '')}</td></tr>`).join('')}
        </tbody></table>
        ${po.siteChallenges.length ? `<div style="margin-top:8px;">${po.siteChallenges.map(c => `<span class="chip on">${esc(c)}</span>`).join('')}</div>` : ''}
      </div>
      <div>
        <div class="scope-title">Approved drawing</div>
        ${po.hasSiteplan ? `<img src="/api/purchase-orders/${po.id}/siteplan" style="width:100%;border:1px solid var(--line);border-radius:9px;">` : '<p class="muted">No drawing.</p>'}
      </div>
    </div>
    <div class="legend"><b>Print log:</b> ${po.prints.length ? po.prints.slice(0, 6).map(p => `${sydTime(p.at)} — ${esc(p.by || '')}`).join(' · ') : 'Not printed yet.'}</div>
  </div>

  ${admin ? `<div class="card">
    <h2>Vendor orders & ACTUAL cost <span class="tag t-up">drives Jobs register</span></h2>
    <div class="sub">Edit quantities, rates and vendors to match what actually happens on site. Print a Vendor PO per supplier. Status: Ordered → Delivered → Invoiced.</div><div class="rule"></div>
    ${(po.vendors || []).map(vd => {
      const lines = (po.costItems || []).filter(i => i.vendor === vd.name);
      return `<div class="recipe-box"><div class="recipe-title"><span>${esc(vd.name)} <span class="muted" style="font-weight:400;">— PO ${esc(po.poNumber)}-${esc(vd.suffix)}</span></span>
        <span style="display:flex;gap:6px;align-items:center;">
          <select data-vstat="${vd.id}" style="width:110px;font-size:10.5px;">${['ordered', 'delivered', 'invoiced'].map(s => `<option ${vd.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select>
          <a class="btn btn-ghost btn-sm" href="/api/purchase-orders/${po.id}/print/vendor/${vd.id}" target="_blank">🖨 Vendor PO</a>
        </span></div>
        <table><thead><tr><th>Item</th><th>Qty</th><th>Unit $</th><th class="right">Total</th><th></th></tr></thead><tbody>
        ${lines.map(i => `<tr><td><input value="${esc(i.name)}" data-pn="${i.id}" style="min-width:160px;"></td>
          <td><input type="number" step="0.01" value="${i.qty}" data-pq="${i.id}" style="width:78px;"> ${esc(i.unit || '')}</td>
          <td><input type="number" step="0.01" value="${i.unitCost}" data-pc="${i.id}" style="width:86px;"></td>
          <td class="right"><b>${money2(i.total)}</b></td>
          <td class="right"><button class="btn btn-danger btn-sm" data-prm="${i.id}">✕</button></td></tr>`).join('')}
        <tr><td colspan="3"><b>Vendor subtotal</b></td><td class="right"><b>${money2(vd.total)}</b></td><td></td></tr>
        </tbody></table></div>`;
    }).join('')}
    <div style="margin-top:10px;"><button class="btn btn-ghost btn-sm" id="addPoLine">+ Add cost line</button></div>
    <div class="grid4" style="margin-top:14px;">
      <div class="stat"><div class="k">Sell ex GST</div><div class="v">${po.sellExGst != null ? money(po.sellExGst) : '—'}</div></div>
      <div class="stat"><div class="k">Quoted cost</div><div class="v">${po.quotedCost != null ? money(po.quotedCost) : '—'}</div></div>
      <div class="stat hero"><div class="k">ACTUAL cost (this PO)</div><div class="v">${money(po.actualCost)}</div></div>
      <div class="admin-only"><div class="k">🔒 Actual gross margin</div><div class="v" style="color:${(po.actualGMPct || 0) >= 0 ? 'var(--green)' : 'var(--red)'};">${po.actualGM != null ? money(po.actualGM) + ' · ' + po.actualGMPct + '%' : '—'}</div></div>
    </div>
  </div>` : ''}`;
  $('#backPo').addEventListener('click', () => { state.poId = null; route(); });
  const closeBtn = $('#closePo'); if (closeBtn) closeBtn.addEventListener('click', async () => { if (confirm('Close this PO? Its final lines become the job\'s actual cost.')) { await api('/purchase-orders/' + po.id + '/close', { method: 'POST' }); toast('PO closed'); poEditor(v); } });
  const reopenBtn = $('#reopenPo'); if (reopenBtn) reopenBtn.addEventListener('click', async () => { await api('/purchase-orders/' + po.id + '/reopen', { method: 'POST' }); poEditor(v); });
  const resetBtn = $('#resetPo'); if (resetBtn) resetBtn.addEventListener('click', async () => { if (confirm('Reset this PO back to the accepted quote? All site edits are lost.')) { const r = await api('/purchase-orders/' + po.id + '/reset', { method: 'POST' }); state.poId = r.id; toast('PO reset'); poEditor(v); } });
  const upd = (id, body) => api(`/purchase-orders/${po.id}/items/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(() => poEditor(v));
  v.querySelectorAll('[data-pq]').forEach(i => i.addEventListener('change', () => upd(i.dataset.pq, { qty: parseFloat(i.value) || 0 })));
  v.querySelectorAll('[data-pc]').forEach(i => i.addEventListener('change', () => upd(i.dataset.pc, { unitCost: parseFloat(i.value) || 0 })));
  v.querySelectorAll('[data-pn]').forEach(i => i.addEventListener('change', () => upd(i.dataset.pn, { name: i.value })));
  v.querySelectorAll('[data-prm]').forEach(b => b.addEventListener('click', async () => { await api(`/purchase-orders/${po.id}/items/${b.dataset.prm}`, { method: 'DELETE' }); poEditor(v); }));
  v.querySelectorAll('[data-vstat]').forEach(s => s.addEventListener('change', async () => { await api(`/purchase-orders/${po.id}/vendor-status/${s.dataset.vstat}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: s.value }) }); toast('Status updated'); poEditor(v); }));
  const sup = $('#supersedePo'); if (sup) sup.addEventListener('click', async () => {
    if (!confirm('Job details changed?\n\nThis supersedes PO ' + po.poNumber + ' and creates the next revision.\nLines already Ordered or Delivered are carried forward.')) return;
    const r = await api('/purchase-orders/' + po.id + '/supersede', { method: 'POST' });
    if (r.error) return toast(r.error);
    state.poId = r.id; toast('New revision created — ' + r.carried + ' line(s) carried forward'); poEditor(v);
  });
  const addLine = $('#addPoLine'); if (addLine) addLine.addEventListener('click', async () => {
    const opts = await api('/purchase-orders/vendor-options');
    const bg = document.createElement('div'); bg.className = 'modal-bg';
    bg.innerHTML = `<div class="modal"><h2 style="margin:0 0 12px;">Add cost line</h2>
      <div class="field"><label>Vendor / category</label><select id="cl_vendor">
        <optgroup label="Vendors">${(opts.vendors || []).map(x => `<option>${esc(x)}</option>`).join('')}</optgroup>
        <optgroup label="Other costs">${(opts.misc || []).map(x => `<option>${esc(x)}</option>`).join('')}</optgroup></select></div>
      <div class="field"><label>Description</label><input id="cl_name" placeholder="e.g. Repair to damaged fence panel"></div>
      <div class="grid3">
        <div class="field"><label>Qty</label><input id="cl_qty" type="number" step="0.01" value="1"></div>
        <div class="field"><label>Unit</label><input id="cl_unit" value="ea"></div>
        <div class="field"><label>Unit cost $</label><input id="cl_cost" type="number" step="0.01" value="0"></div>
      </div>
      <div style="display:flex;gap:8px;justify-content:flex-end;"><button class="btn btn-ghost" id="cl_cancel">Cancel</button><button class="btn btn-blue" id="cl_save">Add line</button></div></div>`;
    document.body.appendChild(bg);
    $('#cl_cancel').addEventListener('click', () => bg.remove());
    $('#cl_save').addEventListener('click', async () => {
      await api(`/purchase-orders/${po.id}/items`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: $('#cl_name').value || 'Cost line', qty: parseFloat($('#cl_qty').value) || 1,
          unit: $('#cl_unit').value, unitCost: parseFloat($('#cl_cost').value) || 0, vendor: $('#cl_vendor').value, kind: 'material' }) });
      bg.remove(); toast('Line added'); poEditor(v);
    });
  });
}

// ---------------- VENDORS ----------------
async function vendorsTab(v) {
  const list = await api('/vendors');
  v.innerHTML = `<div class="card"><div style="display:flex;justify-content:space-between;align-items:center;"><div><h2>Vendors</h2><div class="sub">One combined list — tag each Supplier, Subcontractor or both. Compliance fields appear for subcontractors.</div></div><button class="btn btn-blue" id="addV">+ Add vendor</button></div><div class="rule"></div>
  <table class="resp"><thead><tr><th>Vendor</th><th>Type</th><th>Area</th><th>Contact</th><th>Terms</th><th>Compliance</th><th>Materials</th><th></th></tr></thead><tbody>
  ${list.map(x => `<tr><td><b>${esc(x.name)}</b></td>
    <td>${x.isSupplier ? '<span class="tag t-sup">Supplier</span>' : ''} ${x.isSubcontractor ? '<span class="tag t-subv">Subcontractor</span>' : ''}</td>
    <td>${esc(x.area || '')}</td><td>${esc(x.contact || '')} ${esc(x.phone || '')}</td><td>${esc(x.terms || '')}</td>
    <td>${x.isSubcontractor ? (x.insuranceExpiry && x.insuranceExpiry < localYmd() ? '<span class="tag tag-superseded">Insurance expired</span>' : '<span class="tag tag-accepted">OK</span>') : '—'}</td>
    <td>${(x.supplies || []).length}</td>
    <td class="right"><button class="btn btn-ghost btn-sm" data-ev="${x.id}">Open</button> <button class="btn btn-danger btn-sm" data-dv="${x.id}">✕</button></td></tr>`).join('')}
  </tbody></table></div><div id="vDetail"></div>`;
  $('#addV').addEventListener('click', async () => { const r = await api('/vendors', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'New vendor' }) }); vendorsTab(v).then(() => openVendor(r.id)); });
  v.querySelectorAll('[data-ev]').forEach(b => b.addEventListener('click', () => openVendor(b.dataset.ev)));
  v.querySelectorAll('[data-dv]').forEach(b => b.addEventListener('click', async () => { if (confirm('Delete vendor?')) { await api('/vendors/' + b.dataset.dv, { method: 'DELETE' }); vendorsTab(v); } }));
  async function openVendor(id) {
    const all = await api('/vendors'); const x = all.find(y => y.id === id); if (!x) return;
    $('#vDetail').innerHTML = `<div class="card"><h2>${esc(x.name)}</h2><div class="rule"></div>
      <div class="grid3">
        <div class="field"><label>Name</label><input id="v_name" value="${esc(x.name)}"></div>
        <div class="field"><label>Contact</label><input id="v_contact" value="${esc(x.contact || '')}"></div>
        <div class="field"><label>Phone</label><input id="v_phone" value="${esc(x.phone || '')}"></div>
        <div class="field"><label>Email</label><input id="v_email" value="${esc(x.email || '')}"></div>
        <div class="field"><label>Area / proximity</label><input id="v_area" value="${esc(x.area || '')}"></div>
        <div class="field"><label>Payment terms</label><input id="v_terms" value="${esc(x.terms || '')}"></div>
      </div>
      <div style="display:flex;gap:18px;margin:6px 0 10px;">
        <label style="font-size:12px;display:flex;gap:7px;align-items:center;"><input type="checkbox" id="v_sup" ${x.isSupplier ? 'checked' : ''} style="width:auto;"> Supplier</label>
        <label style="font-size:12px;display:flex;gap:7px;align-items:center;"><input type="checkbox" id="v_sub" ${x.isSubcontractor ? 'checked' : ''} style="width:auto;"> Subcontractor</label>
      </div>
      <div class="grid3" id="compliance" style="${x.isSubcontractor ? '' : 'display:none;'}">
        <div class="field"><label>Licence no.</label><input id="v_lic" value="${esc(x.licence || '')}"></div>
        <div class="field"><label>Insurance expiry</label><input id="v_ins" type="date" value="${esc(x.insuranceExpiry || '')}"></div>
        <div class="field" style="display:flex;align-items:flex-end;"><label style="font-size:12px;display:flex;gap:7px;align-items:center;text-transform:none;"><input type="checkbox" id="v_swms" ${x.swms ? 'checked' : ''} style="width:auto;"> SWMS on file</label></div>
      </div>
      <button class="btn btn-blue" id="v_save">Save vendor</button>
      <div class="rule" style="margin-top:16px;"></div>
      <h2 style="font-size:12px;">Supplies — from the Costs tab</h2>
      <div class="sub">Generated from the items linked to this vendor in Costs. Add or price items there, not here, so the two can never disagree.</div>
      ${(x.supplies || []).length ? `<table><thead><tr><th>Code</th><th>Item</th><th>Unit</th><th class="right">Cost</th><th>Delivery rule</th><th>Review by</th><th>Default</th></tr></thead><tbody>
        ${x.supplies.map(s => `<tr><td><b>${esc(s.code)}</b></td><td>${esc(s.name)}</td><td>${esc(s.unit || '')}</td>
          <td class="right">${s.cost != null ? money2(s.cost) : '—'}</td><td>${esc(s.deliveryRule || '—')}</td>
          <td>${esc(s.reviewBy || '—')}${s.reviewBy && s.reviewBy < localYmd() ? ' <span class="tag tag-superseded">stale</span>' : ''}</td>
          <td>${s.isDefault ? '<span class="tag tag-accepted">Default</span>' : ''}</td></tr>`).join('')}
        </tbody></table>` : '<p class="muted">Nothing linked yet.</p>'}
      ${(x.usedInRecipes || []).length ? `<div class="legend">Used in recipes: ${x.usedInRecipes.map(esc).join(', ')}</div>` : ''}
      <button class="btn btn-ghost btn-sm" id="v_gocosts" style="margin-top:8px;">Manage items in Costs →</button>
    </div>`;
    // Save the vendor. This handler went missing when the old vendor-materials editor
    // was stripped out, leaving a button that did nothing.
    $('#v_save').addEventListener('click', async () => {
      const name = $('#v_name').value.trim();
      if (!name) return toast('Give the vendor a name');
      const body = {
        name, contact: $('#v_contact').value, phone: $('#v_phone').value, email: $('#v_email').value,
        area: $('#v_area').value, terms: $('#v_terms').value,
        isSupplier: $('#v_sup').checked, isSubcontractor: $('#v_sub').checked,
        licence: $('#v_lic').value, insuranceExpiry: $('#v_ins').value, swms: $('#v_swms').checked,
      };
      const r = await api('/vendors/' + id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (r && r.error) return toast(r.error);
      toast('Vendor saved');
      await vendorsTab(v);
      openVendor(id);            // keep the panel open so you can carry on
    });
    // Compliance fields only make sense for subcontractors — show them as you tick.
    $('#v_sub').addEventListener('change', e => { $('#compliance').style.display = e.target.checked ? '' : 'none'; });
    const md = $('#m_del'); if (md) md.addEventListener('click', async () => {
    const u = await api('/materials/' + id + '/usage');
    if (u.count) {
      const go = confirm(`This item is used in ${u.count} recipe(s):\n\n${u.usedIn.join('\n')}\n\nDeleting it changes what those recipes cost.\n\nOK = delete anyway.\nCancel = keep it (you can retire it instead).`);
      if (!go) return;
      await api('/materials/' + id + '?force=1', { method: 'DELETE' });
    } else {
      if (!confirm('Delete this item? It is not used in any recipe.')) return;
      await api('/materials/' + id, { method: 'DELETE' });
    }
    toast('Deleted'); $('#matDetail').innerHTML = ''; materialsTab(v);
  });
  const gc = $('#v_gocosts'); if (gc) gc.addEventListener('click', () => { state.tab = 'materials'; state.matCat = 'material'; shell(); });
    $('#vDetail').scrollIntoView({ behavior: 'smooth' });
  }
}

// ---------------- COSTS (Materials · Plant · Overheads) ----------------
async function materialsTab(v) {
  const [mats, vendors] = await Promise.all([api('/materials'), api('/vendors')]);
  const cat = state.matCat || 'material';
  const rows = mats.filter(m => m.category === cat);
  const isOh = cat === 'overhead';
  const wdm = 21;
  const ohTotal = mats.filter(m => m.category === 'overhead').reduce((a, m) => a + (m.monthlyCost || 0), 0);
  v.innerHTML = `<div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
      <div><h2>Costs</h2><div class="sub">Materials, plant and business overheads. Every item is coded and linked to vendors and recipes — change a price once and it flows everywhere.</div></div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
        ${isAdmin() ? `<a class="btn btn-ghost btn-sm" href="/api/materials/export.xlsx" style="text-decoration:none;display:inline-block;">⬇ Excel</a>
        <button class="btn btn-ghost btn-sm" id="upXl">⬆ Upload Excel</button>
        <input type="file" id="xlFile" accept=".xlsx" style="display:none;">` : ''}
        ${isAdmin() ? '<button class="btn btn-blue btn-sm" id="addMat">+ Add item</button>' : ''}</div>
    </div>
    <div class="seg" id="matSeg" style="margin:4px 0 10px;">
      <button data-v="material" class="${cat === 'material' ? 'on' : ''}">Materials</button>
      <button data-v="plant" class="${cat === 'plant' ? 'on' : ''}">Plant</button>
      <button data-v="overhead" class="${cat === 'overhead' ? 'on' : ''}">Overheads</button>
    </div>
    <div class="rule"></div>
    ${isOh ? `<div class="legend" style="margin:0 0 10px;">Business overheads only — supervisor and office staff, vehicles, insurances and the like. <b>Not</b> direct site labour, which is already costed through crew hours in recipes. Enter the monthly figure; the tool spreads it across ${wdm} working days and allocates it to jobs by the days they take.</div>` : ''}
    <table class="resp"><thead><tr><th>Code</th><th>Item</th><th>Unit</th>${isOh ? '<th class="right">Monthly cost</th><th class="right">Per crew-day</th>' : `<th>Default vendor</th>${isAdmin() ? '<th class="right">Cost</th>' : ''}`}<th>Used in</th><th></th></tr></thead><tbody>
    ${rows.map(m => `<tr><td data-l="Code"><b>${esc(m.code)}</b></td><td data-l="Item">${esc(m.name)}</td><td data-l="Unit">${esc(m.unit || '')}</td>
      ${isOh ? `<td class="right">${isAdmin() ? `<input type="number" step="10" value="${m.monthlyCost || 0}" data-ohc="${m.id}" style="width:100px;text-align:right;">` : money(m.monthlyCost || 0)}</td>
                <td class="right muted">${money2((m.monthlyCost || 0) / wdm)}</td>`
             : `<td>${m.defaultVendor ? `<span class="muted">${esc(m.defaultVendorCode || '')}</span> ${esc(m.defaultVendor)}` : '<span class="tag tag-superseded">none set</span>'}</td>
                ${isAdmin() ? `<td class="right">${money2(m.defaultCost || 0)}</td>` : ''}`}
      <td>${m.usedIn.length ? m.usedIn.map(u => `<span class="tag t-def">${esc(u)}</span>`).join(' ') : '<span class="muted">—</span>'}</td>
      <td class="right">${isAdmin() ? `<button class="btn btn-ghost btn-sm" data-em="${m.id}">Open</button>` : ''}</td></tr>`).join('') || `<tr><td colspan="7" class="muted">No ${cat} items yet.</td></tr>`}
    </tbody></table>
    ${isOh ? `<div class="grid3" style="margin-top:12px;">
      <div class="stat"><div class="k">Total monthly overheads</div><div class="v">${money(ohTotal)}</div></div>
      <div class="stat"><div class="k">Working days / month</div><div class="v">${wdm}</div></div>
      <div class="stat hero"><div class="k">Allocated per crew-day</div><div class="v">${money2(ohTotal / wdm)}</div></div>
    </div>
    <div class="legend">A job needing 6.8 crew-days carries ${money((ohTotal / wdm) * 6.8)} of overhead — that's what turns gross margin into the net-of-overhead figure in Projects. Items referenced directly by a recipe (like PL) are excluded from this pool so they aren't counted twice.</div>` : ''}
    </div><div id="matDetail"></div><div id="xlPreview"></div>`;
  $('#matSeg').querySelectorAll('button').forEach(b => b.addEventListener('click', () => { state.matCat = b.dataset.v; materialsTab(v); }));
  v.querySelectorAll('[data-ohc]').forEach(i => i.addEventListener('change', async () => {
    await api('/materials/' + i.dataset.ohc, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ monthlyCost: parseFloat(i.value) || 0 }) });
    toast('Overhead updated'); materialsTab(v);
  }));
  const add = $('#addMat'); if (add) add.addEventListener('click', () => newItemForm());
  // New items open as a form and STAY OPEN — nothing is written until Save, so you can
  // fill in the vendors and prices in one pass instead of the tab reloading under you.
  function newItemForm() {
    const draftVendors = [];
    const paint = () => {
      $('#matDetail').innerHTML = `<div class="card"><h2>New ${cat === 'overhead' ? 'overhead' : cat}</h2>
        <div class="sub">Nothing is saved until you press Save at the bottom.</div><div class="rule"></div>
        <div class="grid4">
          <div class="field"><label>Item name</label><input id="n_name" value="${esc(state.draftName || '')}"></div>
          <div class="field"><label>Unit</label><input id="n_unit" value="${esc(state.draftUnit || (cat === 'overhead' ? 'month' : 'ea'))}"></div>
          <div class="field"><label>Type</label><select id="n_cat">${['material', 'plant', 'overhead'].map(x => `<option value="${x}" ${x === cat ? 'selected' : ''}>${x[0].toUpperCase() + x.slice(1)}</option>`).join('')}</select></div>
          ${cat === 'overhead' ? `<div class="field"><label>Monthly cost $</label><input id="n_mc" type="number" step="10" value="${state.draftMc || 0}"></div>` : '<div></div>'}
        </div>
        ${cat !== 'overhead' ? `<b style="font-size:11px;text-transform:uppercase;letter-spacing:.5px;">Vendors &amp; prices</b>
        <table style="margin-top:6px;"><thead><tr><th>Vendor</th><th class="right">Cost $</th><th>Delivery rule</th><th>Review by</th><th>Default</th><th></th></tr></thead><tbody>
        ${draftVendors.map((d, i) => `<tr><td><select data-dv="${i}">${vendors.map(x => `<option value="${x.id}" ${d.vendorId === x.id ? 'selected' : ''}>${esc(x.code || '')} ${esc(x.name)}</option>`).join('')}</select></td>
          <td class="right"><input data-dc="${i}" type="number" step="0.01" value="${d.cost}" style="text-align:right;"></td>
          <td><input data-dd="${i}" value="${esc(d.deliveryRule || '')}" placeholder="e.g. $180 / load · 80 per load"></td>
          <td><input data-dr="${i}" type="date" value="${esc(d.reviewBy || '')}"></td>
          <td class="center"><input type="radio" name="ndef" data-df="${i}" ${d.isDefault ? 'checked' : ''} style="width:auto;"></td>
          <td><button class="btn btn-ghost btn-sm" data-dx="${i}">✕</button></td></tr>`).join('') || '<tr><td colspan="6" class="muted">No vendors added yet.</td></tr>'}
        </tbody></table>
        <button class="btn btn-ghost btn-sm" id="n_addv" style="margin-top:8px;">+ Add a vendor</button>` : ''}
        <div class="savebar"><span class="muted" style="margin-right:auto;font-size:11px;">Nothing saved until you press Save.</span>
          <button class="btn btn-ghost" id="n_cancel">Cancel</button><button class="btn btn-blue" id="n_save">Save item</button></div></div>`;
      const keep = () => { state.draftName = $('#n_name').value; state.draftUnit = $('#n_unit').value; if ($('#n_mc')) state.draftMc = $('#n_mc').value; };
      ['#n_name', '#n_unit', '#n_mc'].forEach(s => { const el = $(s); if (el) el.addEventListener('input', keep); });
      const av = $('#n_addv'); if (av) av.addEventListener('click', () => { keep(); draftVendors.push({ vendorId: (vendors[0] || {}).id, cost: 0, deliveryRule: '', reviewBy: '', isDefault: draftVendors.length === 0 }); paint(); });
      v.querySelectorAll('[data-dv]').forEach(s => s.addEventListener('change', () => draftVendors[+s.dataset.dv].vendorId = s.value));
      v.querySelectorAll('[data-dc]').forEach(i => i.addEventListener('change', () => draftVendors[+i.dataset.dc].cost = parseFloat(i.value) || 0));
      v.querySelectorAll('[data-dd]').forEach(i => i.addEventListener('change', () => draftVendors[+i.dataset.dd].deliveryRule = i.value));
      v.querySelectorAll('[data-dr]').forEach(i => i.addEventListener('change', () => draftVendors[+i.dataset.dr].reviewBy = i.value));
      v.querySelectorAll('[data-df]').forEach(r => r.addEventListener('change', () => draftVendors.forEach((d, i) => d.isDefault = i === +r.dataset.df)));
      v.querySelectorAll('[data-dx]').forEach(b => b.addEventListener('click', () => { keep(); draftVendors.splice(+b.dataset.dx, 1); paint(); }));
      $('#n_cancel').addEventListener('click', () => { state.draftName = state.draftUnit = state.draftMc = null; $('#matDetail').innerHTML = ''; });
      $('#n_save').addEventListener('click', async () => {
        const name = $('#n_name').value.trim();
        if (!name) return toast('Give the item a name first');
        const body = { name, unit: $('#n_unit').value, category: $('#n_cat').value };
        if ($('#n_mc')) body.monthlyCost = parseFloat($('#n_mc').value) || 0;
        const r = await api('/materials', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        for (const d of draftVendors) {
          if (!d.vendorId) continue;
          await api(`/materials/${r.id}/vendors`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ vendorId: d.vendorId, cost: d.cost, deliveryRule: d.deliveryRule, reviewBy: d.reviewBy }) });
        }
        const def = draftVendors.find(d => d.isDefault);
        if (def) await api('/materials/' + r.id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ defaultVendorId: def.vendorId }) });
        state.draftName = state.draftUnit = state.draftMc = null;
        toast('Saved'); materialsTab(v);
      });
      $('#matDetail').scrollIntoView({ behavior: 'smooth' });
    };
    paint();
  }
  const up = $('#upXl'); if (up) {
    up.addEventListener('click', () => $('#xlFile').click());
    $('#xlFile').addEventListener('change', async e => {
      const f = e.target.files[0]; if (!f) return;
      const buf = await f.arrayBuffer();
      const pv = await fetch('/api/materials/import?dryRun=1', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: buf }).then(r => r.json());
      $('#xlPreview').innerHTML = `<div class="card"><h2>Review changes before saving</h2>
        <div class="sub">Nothing has been saved yet. ${pv.changes.length} change(s) found${pv.errors.length ? `, ${pv.errors.length} problem(s)` : ''}.</div><div class="rule"></div>
        ${pv.errors.length ? `<div class="emailbar failed">${pv.errors.map(esc).join('<br>')}</div>` : ''}
        ${pv.changes.length ? `<table><thead><tr><th>Change</th><th>Code</th><th>Item</th><th>Vendor</th><th class="right">From</th><th class="right">To</th></tr></thead><tbody>
        ${pv.changes.map(c => `<tr><td>${esc(c.type.replace(/-/g, ' '))}</td><td><b>${esc(c.code || '')}</b></td><td>${esc(c.item || '')}</td><td>${esc(c.vendor || '')}</td>
          <td class="right muted">${c.from !== undefined ? money2(c.from) : '—'}</td><td class="right"><b>${c.to !== undefined ? money2(c.to) : '—'}</b></td></tr>`).join('')}
        </tbody></table>` : '<p class="muted">Nothing to change — the file matches what\'s already here.</p>'}
        <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px;">
          <button class="btn btn-ghost" id="xlCancel">Cancel</button>
          ${pv.changes.length ? '<button class="btn btn-blue" id="xlApply">Apply these changes</button>' : ''}</div></div>`;
      $('#xlPreview').scrollIntoView({ behavior: 'smooth' });
      $('#xlCancel').addEventListener('click', () => { $('#xlPreview').innerHTML = ''; $('#xlFile').value = ''; });
      const ap = $('#xlApply'); if (ap) ap.addEventListener('click', async () => {
        const r = await fetch('/api/materials/import', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: buf }).then(x => x.json());
        toast(r.applied + ' change(s) applied'); $('#xlFile').value = ''; materialsTab(v);
      });
    });
  }
  v.querySelectorAll('[data-em]').forEach(b => b.addEventListener('click', () => openMat(b.dataset.em)));
  async function openMat(id) {
    const all = await api('/materials'); const m = all.find(x => x.id === id); if (!m) return;
    $('#matDetail').innerHTML = `<div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
        <h2>${esc(m.code)} — ${esc(m.name)}</h2>
        <button class="btn btn-danger btn-sm" id="m_del">Delete this item</button></div><div class="rule"></div>
      <div class="grid4">
        <div class="field"><label>Name</label><input id="m_name" value="${esc(m.name)}"></div>
        <div class="field"><label>Unit</label><input id="m_unit" value="${esc(m.unit || '')}"></div>
        <div class="field"><label>Type</label><select id="m_cat"><option value="material" ${m.category === 'material' ? 'selected' : ''}>Material</option><option value="plant" ${m.category === 'plant' ? 'selected' : ''}>Plant</option><option value="overhead" ${m.category === 'overhead' ? 'selected' : ''}>Overhead</option></select></div>
        ${m.category === 'overhead'
          ? `<div class="field"><label>Monthly cost $</label><input id="m_mc" type="number" step="10" value="${m.monthlyCost || 0}"></div>`
          : `<div class="field"><label>Default vendor</label><select id="m_def"><option value="">— none —</option>${(m.vendors || []).map(x => `<option value="${x.vendorId}" ${x.isDefault ? 'selected' : ''}>${esc(x.vendorCode || '')} ${esc(x.vendor)}</option>`).join('')}</select></div>`}
      </div>
      <button class="btn btn-blue" id="m_save">Save item</button>
      ${m.category !== 'overhead' ? `<div class="rule" style="margin-top:16px;"></div>
      <h2 style="font-size:12px;">Vendors &amp; prices</h2>
      <div class="sub">Alternates let you switch on proximity, price or availability — at quote time or at Selections.</div>
      <table><thead><tr><th>Code</th><th>Vendor</th><th class="right">Cost</th><th>Delivery rule</th><th>Review by</th><th>Default</th><th></th></tr></thead><tbody>
      ${(m.vendors || []).map(x => `<tr><td><b>${esc(x.code)}</b></td><td>${esc(x.vendor)}</td>
        <td class="right"><input type="number" step="0.01" value="${x.cost}" data-mvc="${x.id}" style="width:90px;text-align:right;"></td>
        <td><input value="${esc(x.deliveryRule || '')}" data-mvd="${x.id}" placeholder="e.g. $180/load"></td>
        <td><input type="date" value="${esc(x.reviewBy || '')}" data-mvr="${x.id}" style="width:135px;"></td>
        <td>${x.isDefault ? '<span class="tag tag-accepted">Default</span>' : `<button class="btn btn-ghost btn-sm" data-mvdef="${x.id}">Make default</button>`}</td>
        <td class="right"><button class="btn btn-danger btn-sm" data-mvdel="${x.id}">✕</button></td></tr>`).join('')}
      </tbody></table>
      <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
        <select id="m_newv" style="max-width:220px;"><option value="">+ Add a vendor for this item…</option>${vendors.map(x => `<option value="${x.id}">${esc(x.code || '')} ${esc(x.name)}</option>`).join('')}</select>
        <input id="m_newc" type="number" step="0.01" placeholder="cost" style="width:100px;">
        <button class="btn btn-ghost btn-sm" id="m_addv">Add</button>
      </div>` : ''}
      <div class="legend">Used in: ${m.usedIn.length ? m.usedIn.join(', ') : 'no recipes yet'}.</div>
    </div>`;
    $('#m_save').addEventListener('click', async () => {
      const body = { name: $('#m_name').value, unit: $('#m_unit').value, category: $('#m_cat').value };
      if ($('#m_mc')) body.monthlyCost = parseFloat($('#m_mc').value) || 0;
      if ($('#m_def')) body.defaultVendorId = $('#m_def').value || null;
      await api('/materials/' + id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      toast('Saved'); materialsTab(v);
    });
    const av = $('#m_addv'); if (av) av.addEventListener('click', async () => {
      if (!$('#m_newv').value) return;
      await api(`/materials/${id}/vendors`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ vendorId: $('#m_newv').value, cost: parseFloat($('#m_newc').value) || 0 }) });
      openMat(id);
    });
    const upd = (mvId, body) => api(`/materials/${id}/vendors/${mvId}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    v.querySelectorAll('[data-mvc]').forEach(i => i.addEventListener('change', () => upd(i.dataset.mvc, { cost: parseFloat(i.value) || 0 }).then(() => toast('Price updated'))));
    v.querySelectorAll('[data-mvd]').forEach(i => i.addEventListener('change', () => upd(i.dataset.mvd, { deliveryRule: i.value })));
    v.querySelectorAll('[data-mvr]').forEach(i => i.addEventListener('change', () => upd(i.dataset.mvr, { reviewBy: i.value })));
    v.querySelectorAll('[data-mvdef]').forEach(b => b.addEventListener('click', async () => { await upd(b.dataset.mvdef, { makeDefault: true }); openMat(id); }));
    v.querySelectorAll('[data-mvdel]').forEach(b => b.addEventListener('click', async () => { await api(`/materials/${id}/vendors/${b.dataset.mvdel}`, { method: 'DELETE' }); openMat(id); }));
    $('#matDetail').scrollIntoView({ behavior: 'smooth' });
  }
}

// ---------------- RECIPES (three variants) ----------------
const VNAME = { in: 'In-house', sub: 'Subcontract', mixed: 'Mixed' };
// Costing one unit puts every once-per-job cost (plant hire, delivery) on that single
// unit, which made In-house look many times dearer than Subcontract. Split them out.
function indicativeLine(cur) {
  const parts = ['in', 'sub', 'mixed'].filter(k => cur.indicative && cur.indicative[k] != null).map(k => {
    const d = cur.indicative[k];
    const variable = typeof d === 'object' ? d.variable : d;
    const fixed = typeof d === 'object' ? d.fixed : 0;
    return `<b>${VNAME[k]}</b> ${money2(variable)}/${esc(cur.unit)}${fixed ? ` + ${money(fixed)} per job` : ''}`;
  });
  return 'Indicative cost at Premium — ' + parts.join(' &nbsp;·&nbsp; ') +
    '<br><span style="color:var(--grey);">Variable is per ' + esc(cur.unit) + '; fixed costs (plant hire, delivery) are charged once per job, so compare the two separately.</span>';
}
async function recipesTab(v) {
  const sub = state.recipesSub || 'live';
  const [recs, mats, vendors, pending] = await Promise.all([api('/recipes'), api('/materials'), api('/vendors'),
    isAdmin() ? api('/recipes/pending') : Promise.resolve([])]);
  const pendCount = (pending || []).length;
  if (sub === 'pending') {
    v.innerHTML = `<div class="card"><h2>Cost recipes</h2>
      <div class="seg" id="recSubSeg" style="margin:4px 0 10px;">
        <button data-v="live">Recipes <span style="opacity:.6;">${recs.filter(r => Object.keys(r.variants).length).length}</span></button>
        <button data-v="pending" class="on">Pending <span class="cnt">${pendCount}</span></button>
      </div><div class="rule"></div>
      <div class="sub">Deliverables added to Pricing from a custom line that don't have a recipe yet. Until one exists they cost at the figure typed on the original quote, so quotes stay accurate in the meantime.</div>
      <table class="resp"><thead><tr><th>Code</th><th>Deliverable</th><th>Came from</th><th class="right">Cost in use</th><th class="right">Premium sell</th><th></th></tr></thead><tbody>
      ${pending.map(p => `<tr><td data-l="Code"><b>${esc(p.code)}</b></td>
        <td data-l="Deliverable">${esc(p.name)}${p.description ? `<br><span class="muted" style="font-size:10.5px;">${esc(p.description.slice(0, 90))}</span>` : ''}</td>
        <td data-l="From">Quote ${esc(p.originQuote || '—')}</td>
        <td data-l="Cost" class="right">${p.enteredCost.Standard != null ? money(p.enteredCost.Standard) : '—'} <span class="tag tag-incomplete">entered</span></td>
        <td data-l="Sell" class="right">${money(p.sell.Standard || 0)}</td>
        <td class="right"><button class="btn btn-blue btn-sm" data-build="${p.priceItemId}">Build recipe</button> <button class="btn btn-ghost btn-sm" data-keep="${p.priceItemId}">Keep entered cost</button></td></tr>`).join('') || '<tr><td colspan="6" class="muted">Nothing pending.</td></tr>'}
      </tbody></table></div>`;
    $('#recSubSeg').querySelectorAll('button').forEach(b => b.addEventListener('click', () => { state.recipesSub = b.dataset.v; recipesTab(v); }));
    v.querySelectorAll('[data-build]').forEach(b => b.addEventListener('click', async () => {
      const p = pending.find(x => x.priceItemId === b.dataset.build);
      await api('/recipes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ priceItemId: p.priceItemId, variant: 'in' }) });
      state.recipesSub = 'live'; state.recipeCode = p.code; state.recipeVariant = 'in'; toast('Recipe started for ' + p.code); recipesTab(v);
    }));
    v.querySelectorAll('[data-keep]').forEach(b => b.addEventListener('click', async () => {
      await api('/recipes/pending/' + b.dataset.keep + '/keep-entered-cost', { method: 'POST' });
      toast('Will keep using the entered cost'); recipesTab(v);
    }));
    return;
  }
  const openCode = state.recipeCode || (recs.find(r => Object.keys(r.variants).length) || recs[0] || {}).code;
  const cur = recs.find(r => r.code === openCode) || recs[0];
  const variant = state.recipeVariant || (cur && cur.defaultVariant) || 'in';
  v.innerHTML = `<div class="card">
      <h2>Cost recipes</h2>
      <div class="seg" id="recSubSeg" style="margin:4px 0 10px;">
        <button data-v="live" class="on">Recipes <span style="opacity:.6;">${recs.filter(r => Object.keys(r.variants).length).length}</span></button>
        ${pendCount ? `<button data-v="pending">Pending <span class="cnt">${pendCount}</span></button>` : ''}
      </div>
      <div class="sub">Every deliverable has three: In-house, Subcontract and Mixed. One is the default — it can be changed on a quote, and again at Selections before the PO.</div><div class="rule"></div>
      <div id="recPick">${recs.map(r => `<span class="pickitem ${r.code === openCode ? 'on' : ''}" data-rc="${esc(r.code)}">${esc(r.code)} ${esc(r.name.split(' ').slice(0, 2).join(' '))}${r.defaultVariant ? ` <span class="muted">· ${VNAME[r.defaultVariant]}</span>` : ' <span class="tag tag-superseded">none</span>'}</span>`).join('')}</div>
    </div>${cur ? `<div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
        <div><h2>${esc(cur.code)} — ${esc(cur.name)}</h2><div class="sub">per ${esc(cur.unit)}${isAdmin() && cur.indicative ? '' : ''}</div></div>
        <div class="seg" id="varSeg">${['in', 'sub', 'mixed'].map(x => `<button data-v="${x}" class="${variant === x ? 'on' : ''}">${VNAME[x]}${cur.defaultVariant === x ? ' ★' : ''}</button>`).join('')}</div>
      </div>
      ${isAdmin() && cur.indicative ? `<div class="legend" id="indBar" style="margin:2px 0 0;">${indicativeLine(cur)}</div>` : ''}
      <div class="rule"></div><div id="recBody"></div></div>` : ''}`;
  const rss = $('#recSubSeg'); if (rss) rss.querySelectorAll('button').forEach(b => b.addEventListener('click', () => { state.recipesSub = b.dataset.v; recipesTab(v); }));
  v.querySelectorAll('[data-rc]').forEach(c => c.addEventListener('click', () => { state.recipeCode = c.dataset.rc; state.recipeVariant = null; recipesTab(v); }));
  const vs = $('#varSeg'); if (vs) vs.querySelectorAll('button').forEach(b => b.addEventListener('click', () => { state.recipeVariant = b.dataset.v; recipesTab(v); }));
  if (!cur) return;
  const R = cur.variants[variant];
  const body = $('#recBody');
  if (!R) {
    body.innerHTML = `<p class="muted">No ${VNAME[variant]} recipe for ${esc(cur.code)} yet.</p>${isAdmin() ? '<button class="btn btn-blue" id="mkVar">+ Create ' + VNAME[variant] + ' recipe</button>' : ''}`;
    const mk = $('#mkVar'); if (mk) mk.addEventListener('click', async () => { await api('/recipes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ priceItemId: cur.priceItemId, variant }) }); recipesTab(v); });
    return;
  }
  const matOpts = (sel) => `<option value="">—</option>` + mats.map(m => `<option value="${m.id}" ${sel === m.id ? 'selected' : ''}>${esc(m.name)}</option>`).join('');
  body.innerHTML = `
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px;">
      ${R.isDefault ? '<span class="tag tag-accepted">Default delivery method</span>' : (isAdmin() ? `<button class="btn btn-ghost btn-sm" id="mkDef">Make this the default</button>` : '')}
      ${isAdmin() && (R.deliveryCost > 0) ? `<span style="font-size:11px;color:var(--gold);">Legacy whole-recipe delivery $ <input type="number" id="r_del" value="${R.deliveryCost || 0}" style="width:80px;display:inline-block;"> — set this to 0 and use the per-material delivery rules instead</span>` : `<span style="font-size:11px;" class="muted">Delivery is set per material (below), from each vendor in Costs.</span><input type="hidden" id="r_del" value="0">`}
    </div>
    <table><thead><tr><th>Component</th><th>Item / vendor</th><th>Ratio</th><th>Waste %</th><th class="center">Essential</th><th class="center">Premium</th><th class="center">Luxe</th><th>Days</th><th></th></tr></thead><tbody>
    ${R.components.map(c => {
      if (c.kind === 'labour') return `<tr><td><span class="tag t-in">Our labour</span></td><td class="muted">Own crew · person-hrs per ${esc(cur.unit)}</td><td>—</td><td>—</td>
        ${['Basic', 'Standard', 'Premium'].map(t => `<td class="center"><input type="number" step="0.01" value="${c.hrs[t] || 0}" data-rh="${R.id}|${c.id}|${t}" style="width:70px;text-align:center;"></td>`).join('')}
        <td>—</td><td class="right"><button class="btn btn-danger btn-sm" data-rcdel="${R.id}|${c.id}">✕</button></td></tr>`;
      if (c.kind === 'overhead') return `<tr><td><span class="tag t-oh">Overhead</span></td>
        <td><select data-rmm="${R.id}|${c.id}">${matOpts(c.materialId)}</select><br><span class="muted" style="font-size:10px;">from Costs → Overheads</span></td>
        <td><input type="number" step="0.1" value="${c.ratio}" data-rr="${R.id}|${c.id}" style="width:74px;" title="crew-days this deliverable occupies"></td>
        <td class="muted">days</td>
        <td class="center muted" colspan="3">${isAdmin() ? money2(c.unitCost || 0) + ' / day' : '—'}</td>
        <td>—</td><td class="right"><button class="btn btn-danger btn-sm" data-rcdel="${R.id}|${c.id}">✕</button></td></tr>`;
      if (c.kind === 'sub') return `<tr><td><span class="tag t-subv">Subcontractor</span></td>
        <td><input value="${esc(c.label || '')}" data-rl="${R.id}|${c.id}" style="min-width:130px;">
          <select data-rv="${R.id}|${c.id}" style="margin-top:3px;font-size:10.5px;"><option value="">— vendor —</option>${vendors.map(x => `<option value="${x.id}" ${c.vendorId === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></td>
        <td><select data-rb="${R.id}|${c.id}" style="width:78px;font-size:10.5px;"><option value="unit" ${c.subBasis === 'unit' ? 'selected' : ''}>per unit</option><option value="lump" ${c.subBasis === 'lump' ? 'selected' : ''}>lump</option></select></td><td>—</td>
        ${['Basic', 'Standard', 'Premium'].map(t => `<td class="center">${isAdmin() ? `<input type="number" step="0.01" value="${(c.sub || {})[t] || 0}" data-rs="${R.id}|${c.id}|${t}" style="width:76px;text-align:center;">` : '<span class="muted">—</span>'}</td>`).join('')}
        <td><input type="number" step="0.5" value="${c.subDays || 0}" data-rd="${R.id}|${c.id}" style="width:60px;"></td>
        <td class="right"><button class="btn btn-danger btn-sm" data-rcdel="${R.id}|${c.id}">✕</button></td></tr>`;
      const tag = c.kind === 'plant' ? '<span class="tag t-plantm">Plant</span>' : '<span class="tag t-matm">Material</span>';
      return `<tr><td>${tag}</td>
        <td>${c.tiered
          ? ['Basic', 'Standard', 'Premium'].map(t => `<select data-rm="${R.id}|${c.id}|${t}" style="font-size:10.5px;margin-bottom:2px;">${matOpts(c.mat[t])}</select>`).join('')
          : `<select data-rmm="${R.id}|${c.id}">${matOpts(c.materialId)}</select>`}
          <label style="font-size:10px;display:flex;align-items:center;gap:5px;margin-top:3px;"><input type="checkbox" data-rt="${R.id}|${c.id}" ${c.tiered ? 'checked' : ''} style="width:auto;"> different per tier</label>
          ${c.vendor ? `<span class="muted" style="font-size:10px;">via ${esc(c.vendor)}</span>` : ''}</td>
        <td><input type="number" step="0.001" value="${c.ratio}" data-rr="${R.id}|${c.id}" style="width:74px;"></td>
        <td><input type="number" step="0.5" value="${c.wastagePct}" data-rw="${R.id}|${c.id}" style="width:62px;">
          ${c.kind === 'material' || c.kind === 'plant' ? `<div style="margin-top:4px;"><input data-rdel="${c.materialId || (c.mat && c.mat.Standard) || ''}" value="${esc(c.deliveryRule || '')}" placeholder="delivery rule" style="width:150px;font-size:10px;" title="Delivery for THIS material, from its vendor in Costs — e.g. $180 / load · 80 per load"></div>` : ''}</td>
        ${isAdmin() && c.tierCost ? ['Basic', 'Standard', 'Premium'].map(t => `<td class="center muted">${money2(c.tierCost[t] || 0)}</td>`).join('')
          : `<td class="center muted" colspan="3">${isAdmin() ? money2(c.unitCost || 0) + ' — from library' : 'from library'}</td>`}
        <td>—</td><td class="right"><button class="btn btn-danger btn-sm" data-rcdel="${R.id}|${c.id}">✕</button></td></tr>`;
    }).join('') || '<tr><td colspan="9" class="muted">No components yet.</td></tr>'}
    </tbody></table>
    ${isAdmin() ? `<div style="margin-top:10px;display:flex;gap:6px;flex-wrap:wrap;">
      <button class="btn btn-ghost btn-sm" data-addc="material">+ Material</button>
      <button class="btn btn-ghost btn-sm" data-addc="plant">+ Plant</button>
      <button class="btn btn-ghost btn-sm" data-addc="labour">+ Our labour</button>
      <button class="btn btn-ghost btn-sm" data-addc="sub">+ Subcontractor</button>
      <button class="btn btn-ghost btn-sm" data-addc="overhead">+ Overhead</button>
      <button class="btn btn-danger btn-sm" id="delRec" style="margin-left:auto;">Delete this recipe</button></div>` : ''}
    <div class="legend">Material prices come from the library — change one there and every recipe using it follows. Wastage here is the standard; each quote can override it for odd-shaped sites.</div>`;
  // Keep the indicative line honest as soon as anything changes.
  async function refreshIndicative() {
    const bar = $('#indBar'); if (!bar) return;
    const fresh = await api('/recipes');
    const c2 = fresh.find(r => r.code === cur.code);
    if (c2) bar.innerHTML = indicativeLine(c2);
  }
  const rput = (rid, body) => api('/recipes/' + rid, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const cput = (key, body) => { const [rid, cid] = key.split('|'); return api(`/recipes/${rid}/components/${cid}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); };
  const md = $('#mkDef'); if (md) md.addEventListener('click', async () => { await rput(R.id, { makeDefault: true }); toast('Default set'); recipesTab(v); });
  const rd = $('#r_del'); if (rd) rd.addEventListener('change', () => rput(R.id, { deliveryCost: parseFloat(rd.value) || 0 }).then(() => { toast('Saved'); refreshIndicative(); }));
  const bind = (sel, fn) => v.querySelectorAll(sel).forEach(i => i.addEventListener('change', () => { const r = fn(i); Promise.resolve(r).then(refreshIndicative); }));
  bind('[data-rr]', i => cput(i.dataset.rr, { ratio: parseFloat(i.value) || 0 }));
  bind('[data-rw]', i => cput(i.dataset.rw, { wastagePct: parseFloat(i.value) || 0 }));
  // Delivery rule lives on the material/vendor link in Costs — save it there.
  v.querySelectorAll('[data-rdel]').forEach(i => i.addEventListener('change', async () => {
    const mid = i.dataset.rdel; if (!mid) return toast('Pick a library item first');
    const m = (await api('/materials')).find(x => x.id === mid);
    const mv = m && (m.vendors || []).find(x => x.isDefault) || (m && (m.vendors || [])[0]);
    if (!mv) return toast('That item has no vendor yet — add one in Costs');
    await api(`/materials/${mid}/vendors/${mv.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deliveryRule: i.value }) });
    toast('Delivery rule saved to Costs'); refreshIndicative();
  }));
  bind('[data-rd]', i => cput(i.dataset.rd, { subDays: parseFloat(i.value) || 0 }));
  bind('[data-rl]', i => cput(i.dataset.rl, { label: i.value }));
  bind('[data-rv]', i => cput(i.dataset.rv, { vendorId: i.value || null }));
  bind('[data-rb]', i => cput(i.dataset.rb, { subBasis: i.value }));
  bind('[data-rmm]', i => cput(i.dataset.rmm, { materialId: i.value || null }));
  bind('[data-rt]', i => { const [rid, cid] = i.dataset.rt.split('|'); cput(rid + '|' + cid, { tiered: i.checked }).then(() => recipesTab(v)); });
  bind('[data-rh]', i => { const [rid, cid, t] = i.dataset.rh.split('|'); cput(rid + '|' + cid, { hrs: { [t]: parseFloat(i.value) || 0 } }); });
  bind('[data-rs]', i => { const [rid, cid, t] = i.dataset.rs.split('|'); cput(rid + '|' + cid, { sub: { [t]: parseFloat(i.value) || 0 } }); });
  bind('[data-rm]', i => { const [rid, cid, t] = i.dataset.rm.split('|'); cput(rid + '|' + cid, { mat: { [t]: i.value || null } }); });
  v.querySelectorAll('[data-rcdel]').forEach(b => b.addEventListener('click', async () => { const [rid, cid] = b.dataset.rcdel.split('|'); await api(`/recipes/${rid}/components/${cid}`, { method: 'DELETE' }); recipesTab(v); }));
  v.querySelectorAll('[data-addc]').forEach(b => b.addEventListener('click', async () => {
    await api(`/recipes/${R.id}/components`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: b.dataset.addc, label: b.dataset.addc === 'sub' ? 'Subcontractor' : null }) });
    recipesTab(v);
  }));
  const dr = $('#delRec'); if (dr) dr.addEventListener('click', async () => { if (confirm('Delete the ' + VNAME[variant] + ' recipe for ' + cur.code + '?')) { await api('/recipes/' + R.id, { method: 'DELETE' }); state.recipeVariant = null; recipesTab(v); } });
}

// ---------------- SELECTIONS ----------------
async function selectionsTab(v) {
  const rows = await api('/selections');
  v.innerHTML = `<div class="card"><h2>Selections</h2>
    <div class="sub">Every won job lands here first. Confirm how each deliverable will actually be done and who supplies it — then lock it and the PO is raised from those decisions.</div><div class="rule"></div>
    <table class="resp"><thead><tr><th>Quote</th><th>Client / site</th><th>Package</th><th>Stage</th><th>PO</th><th></th></tr></thead><tbody>
    ${rows.map(r => `<tr><td><b>${esc(r.quoteNumber)}</b></td><td>${esc(r.client || '')}<br><span class="muted" style="font-size:10.5px;">${esc(r.address || '')}</span></td>
      <td>${esc(tl(r.acceptedPackage || ''))}</td>
      <td><span class="tag ${r.locked ? 'tag-accepted' : 'tag-incomplete'}">${esc(r.stage)}</span></td>
      <td>${r.poNumber ? esc(r.poNumber) : '<span class="muted">—</span>'}</td>
      <td class="right"><button class="btn ${r.locked ? 'btn-ghost' : 'btn-blue'} btn-sm" data-sel="${r.id}">${r.locked ? 'View' : 'Make selections'}</button></td></tr>`).join('') || '<tr><td colspan="6" class="muted">No won jobs yet.</td></tr>'}
    </tbody></table></div>`;
  v.querySelectorAll('[data-sel]').forEach(b => b.addEventListener('click', () => { state.selQuoteId = b.dataset.sel; route(); }));
}
async function selectionDetail(v) {
  const d = await api('/selections/' + state.selQuoteId);
  const dCost = d.final.cost - d.quoted.cost, dDays = Math.round((d.final.days - d.quoted.days) * 10) / 10;
  v.innerHTML = `<div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
      <div><h2>Selections — Quote ${esc(d.quoteNumber)} · ${esc(d.client || '')}</h2><div class="sub">${esc(d.address || '')}</div></div>
      <div style="display:flex;gap:6px;"><button class="btn btn-ghost btn-sm" id="backSel">← All selections</button>
        ${d.locked ? '<button class="btn btn-ghost btn-sm" id="unlockSel">Unlock</button>' : ''}</div>
    </div><div class="rule"></div>
    <table><thead><tr><th>Code</th><th>Deliverable</th><th>Qty</th><th>Quoted as</th><th>Final method</th><th>Vendor</th><th>Sub days</th>${d.restricted ? '' : '<th class="right">Cost impact</th>'}</tr></thead><tbody>
    ${d.lines.map(l => `<tr ${l.delta !== 0 ? 'style="background:var(--warn-soft);"' : ''}>
      <td><b>${esc(l.code)}</b></td><td>${esc(l.name)}<br><span class="muted" style="font-size:10.5px;">${esc(l.spec || '')}</span></td>
      <td>${l.qty} ${esc(l.unit || '')}</td>
      <td><span class="tag ${l.quotedMethod === 'in' ? 't-in' : l.quotedMethod === 'sub' ? 't-subv' : 't-mix'}">${VNAME[l.quotedMethod] || l.quotedMethod}</span></td>
      <td><select data-sm="${l.id}" ${d.locked ? 'disabled' : ''} style="width:118px;">
        ${['in', 'sub', 'mixed'].map(x => `<option value="${x}" ${l.finalMethod === x ? 'selected' : ''} ${l.availableVariants.includes(x) ? '' : 'disabled'}>${VNAME[x]}${l.variantCost[x] ? ' · ' + money(l.variantCost[x].cost) : ''}</option>`).join('')}</select></td>
      <td><select data-sv="${l.id}" ${d.locked ? 'disabled' : ''} style="width:140px;"><option value="">Default vendor</option>${d.vendors.map(x => `<option value="${x.id}" ${l.selVendorId === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></td>
      <td><input type="number" step="0.5" value="${l.subDays ?? ''}" data-sd="${l.id}" ${d.locked ? 'disabled' : ''} style="width:62px;"></td>
      ${d.restricted ? '' : `<td class="right"><b style="color:${l.delta < 0 ? 'var(--green)' : l.delta > 0 ? 'var(--red)' : 'var(--grey)'};">${l.delta === 0 ? 'no change' : (l.delta > 0 ? '+' : '') + money(l.delta)}</b></td>`}</tr>`).join('')}
    </tbody></table>
    <div class="grid4" style="margin-top:14px;">
      ${d.restricted ? '' : `<div class="stat"><div class="k">Quoted cost</div><div class="v">${money(d.quoted.cost)}</div></div>`}
      ${d.restricted ? '' : `<div class="stat hero"><div class="k">Selected cost</div><div class="v">${money(d.final.cost)}</div><div style="font-size:10px;color:#cfe0ff;">${dCost === 0 ? 'same as quoted' : (dCost > 0 ? '+' : '') + money(dCost)}</div></div>
      <div class="admin-only"><div class="k">🔒 Margin after selections</div><div class="v" style="color:${d.final.marginPct >= d.quoted.marginPct ? 'var(--green)' : 'var(--red)'};">${d.final.marginPct}%</div><div style="font-size:10px;">was ${d.quoted.marginPct}% at quote</div></div>`}
      <div class="stat time"><div class="k">Revised duration</div><div class="v">${d.final.days} days</div><div style="font-size:10px;color:#e0d0f5;">crew ${d.final.crewDays}d + subbies ${d.final.subDays}d${dDays !== 0 ? ` · ${dDays > 0 ? '+' : ''}${dDays}d vs quote` : ''}</div></div>
    </div>
    ${d.locked ? '<div class="legend" style="margin-top:12px;">Selections are locked and the PO has been raised. Unlock to change them — the PO will need superseding.</div>'
      : '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px;"><button class="btn btn-blue" id="lockSel">Lock selections &amp; create PO →</button></div>'}
  </div>`;
  $('#backSel').addEventListener('click', () => { state.selQuoteId = null; route(); });
  const put = (id, body) => api(`/selections/${state.selQuoteId}/line/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(() => selectionDetail(v));
  v.querySelectorAll('[data-sm]').forEach(s => s.addEventListener('change', () => put(s.dataset.sm, { method: s.value })));
  v.querySelectorAll('[data-sv]').forEach(s => s.addEventListener('change', () => put(s.dataset.sv, { vendorId: s.value || null })));
  v.querySelectorAll('[data-sd]').forEach(i => i.addEventListener('change', () => put(i.dataset.sd, { subDays: i.value === '' ? null : parseFloat(i.value) })));
  v.querySelectorAll('[data-sdesc]').forEach(t => t.addEventListener('change', () => put(t.dataset.sdesc, { description: t.value })));
  const lock = $('#lockSel'); if (lock) lock.addEventListener('click', async () => {
    if (!confirm('Lock these selections and raise the PO?')) return;
    const r = await api(`/selections/${state.selQuoteId}/lock`, { method: 'POST' });
    toast(r.poId ? 'Selections locked — PO raised' : 'Locked, but PO creation failed');
    if (r.poId) { state.tab = 'po'; state.poId = r.poId; state.selQuoteId = null; shell(); } else selectionDetail(v);
  });
  const un = $('#unlockSel'); if (un) un.addEventListener('click', async () => { await api(`/selections/${state.selQuoteId}/unlock`, { method: 'POST' }); selectionDetail(v); });
}

// ---------------- PRICING ----------------
async function pricingSheet(v) {
  const sub = state.pricingSub || 'live';
  const [items, pending, sections] = await Promise.all([api('/price-list'), isAdmin() ? api('/quotes/pending/price-items') : Promise.resolve([]), isAdmin() ? api('/price-list/sections') : Promise.resolve([])]);
  const pendCount = (pending || []).length;
  v.innerHTML = `<div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
        <div><h2>Pricing</h2><div class="sub">Sell rates per package. Codes and descriptions flow through to the client link, contract and site PO.</div></div>
        ${isAdmin() && sub === 'live' ? '<button class="btn btn-blue" id="addPi">+ New deliverable</button>' : ''}
      </div>
      <div class="seg" id="priceSeg" style="margin:4px 0 10px;">
        <button data-v="live" class="${sub === 'live' ? 'on' : ''}">Deliverables <span style="opacity:.6;">${items.length}</span></button>
        ${pendCount ? `<button data-v="pending" class="${sub === 'pending' ? 'on' : ''}">Pending <span class="cnt">${pendCount}</span></button>` : ''}
      </div>
      <div class="rule"></div><div id="priceBody"></div></div><div id="piDetail"></div>`;
  $('#priceSeg').querySelectorAll('button').forEach(b => b.addEventListener('click', () => { state.pricingSub = b.dataset.v; pricingSheet(v); }));
  const body = $('#priceBody');

  if (sub === 'pending') {
    body.innerHTML = `<div class="sub" style="margin-bottom:8px;">Custom lines created on quotes. They already work on the quote they came from — this only decides whether they join the reusable list.</div>
      <table class="resp"><thead><tr><th>Code</th><th>Deliverable</th><th>Created on</th><th>Pricing</th><th class="right">Premium sell</th><th class="right">Our cost</th><th class="right">Margin</th><th></th></tr></thead><tbody>
      ${pending.map(p => `<tr><td data-l="Code"><b>${esc(p.code)}</b></td>
        <td data-l="Deliverable"><b>${esc(p.name)}</b>${p.description ? `<br><span class="muted" style="font-size:10.5px;">${esc(p.description.slice(0, 90))}</span>` : ''}</td>
        <td data-l="From">${esc(p.quoteNumber || '')} · ${esc(p.client || '')}</td>
        <td data-l="Pricing">${p.tiered ? 'Tiered' : 'Same all packages'}</td>
        <td data-l="Sell" class="right">${money(p.value.Standard || 0)}</td>
        <td data-l="Cost" class="right">${p.cost.Standard != null ? money(p.cost.Standard) : '<span class="muted">not set</span>'}</td>
        <td data-l="Margin" class="right"><b style="color:${(p.marginPct || 0) >= 25 ? 'var(--green)' : 'var(--red)'};">${p.marginPct != null ? p.marginPct + '%' : '—'}</b></td>
        <td class="right"><button class="btn btn-blue btn-sm" data-promote="${p.itemId}">Add to list</button> <button class="btn btn-ghost btn-sm" data-dismiss="${p.itemId}">Dismiss</button></td></tr>`).join('')}
      </tbody></table>`;
    body.querySelectorAll('[data-promote]').forEach(b => b.addEventListener('click', async () => {
      const r = await api('/quotes/pending/' + b.dataset.promote + '/promote', { method: 'POST' });
      if (r.error) return toast(r.error);
      state.pendingCheckedAt = 0; toast(r.code + ' added to Pricing — build its recipe when you\'re ready'); pricingSheet(v);
    }));
    body.querySelectorAll('[data-dismiss]').forEach(b => b.addEventListener('click', async () => {
      await api('/quotes/pending/' + b.dataset.dismiss + '/dismiss', { method: 'POST' });
      state.pendingCheckedAt = 0; toast('Dismissed — the quote is unchanged'); pricingSheet(v);
    }));
    return;
  }

  // Grouped by section, with a typed position number per row. Reordering 20 deliverables
  // with one-step-at-a-time arrows meant up to 19 clicks and a full reload each; typing the
  // numbers and pressing Apply once is a single round trip. Sections are admin-only — the
  // client link and contract are unchanged.
  const SEC = (sections || []);
  const groups = SEC.map(s => ({ id: s.id, name: s.name, items: items.filter(p => p.sectionId === s.id) }));
  const unsorted = items.filter(p => !p.sectionId || !SEC.some(s => s.id === p.sectionId));
  if (unsorted.length) groups.push({ id: '', name: 'Unsorted', items: unsorted });

  const secOpts = (selId) => `<option value="">Unsorted</option>` +
    SEC.map(s => `<option value="${s.id}" ${s.id === selId ? 'selected' : ''}>${esc(s.name)}</option>`).join('');

  const rowFor = (p, i) => `<tr data-row="${p.id}">
      ${isAdmin() ? `<td data-l="#" style="width:62px;"><input type="number" min="1" step="1" value="${i + 1}" data-pos="${p.id}" style="width:52px;text-align:center;"></td>` : ''}
      <td data-l="Code"><b>${esc(p.code)}</b></td>
      <td data-l="Deliverable">${esc(p.name)}${p.fromCustom ? ' <span class="tag t-cust">from custom</span>' : ''}${p.recipeStatus === 'pending' ? ' <span class="tag tag-incomplete">recipe pending</span>' : ''}
        ${p.description ? `<br><span class="muted" style="font-size:10.5px;">${esc(String(p.description).split(/\r?\n/)[0].slice(0, 80))}${String(p.description).includes('\n') ? ' …' : ''}</span>` : ''}</td>
      ${isAdmin() ? `<td data-l="Section"><select data-sec="${p.id}" style="font-size:11px;max-width:150px;">${secOpts(p.sectionId)}</select></td>` : ''}
      <td data-l="Unit">${esc(p.unit || '')}</td>
      <td data-l="Essential" class="right">${money((p.tiers && p.tiers.Basic) ? p.tiers.Basic.sell : 0)}</td>
      <td data-l="Premium" class="right">${money((p.tiers && p.tiers.Standard) ? p.tiers.Standard.sell : 0)}</td>
      <td data-l="Luxe" class="right">${money((p.tiers && p.tiers.Premium) ? p.tiers.Premium.sell : 0)}</td>
      <td class="right">${isAdmin() ? `<button class="btn btn-ghost btn-sm" data-pi="${p.id}">Edit</button>` : ''}</td></tr>`;

  const head = `<thead><tr>${isAdmin() ? '<th>#</th>' : ''}<th>Code</th><th>Deliverable</th>${isAdmin() ? '<th>Section</th>' : ''}<th>Unit</th><th class="right">Essential</th><th class="right">Premium</th><th class="right">Luxe</th><th></th></tr></thead>`;

  body.innerHTML = `
    ${isAdmin() ? `<div class="row" style="gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px;">
      <span class="muted" style="font-size:11.5px;">Type the position numbers, change a section, then Apply. Order flows through to the quote builder, client link and contract.</span>
      <span style="flex:1;"></span>
      <button class="btn btn-blue btn-sm" id="applyOrder">Apply order</button>
      <button class="btn btn-ghost btn-sm" id="manageSecs">Manage sections</button>
    </div><div id="secMgr"></div>` : ''}
    ${groups.map(g => `<div style="margin-bottom:14px;">
      <div class="wl" style="margin-bottom:4px;">${esc(g.name)} <span class="muted" style="font-weight:400;">· ${g.items.length}</span></div>
      ${g.items.length ? `<table class="resp">${head}<tbody>${g.items.map(rowFor).join('')}</tbody></table>`
        : '<p class="muted" style="font-size:11.5px;margin:0 0 6px;">Nothing in this section yet.</p>'}
    </div>`).join('')}`;

  const ap = $('#addPi'); if (ap) ap.addEventListener('click', () => editPriceItem(null, v, SEC));
  body.querySelectorAll('[data-pi]').forEach(b => b.addEventListener('click', () => editPriceItem(items.find(x => x.id === b.dataset.pi), v, SEC)));

  const applyBtn = $('#applyOrder');
  if (applyBtn) applyBtn.addEventListener('click', async () => {
    const payload = items.map(p => {
      const pos = body.querySelector(`[data-pos="${p.id}"]`);
      const sel = body.querySelector(`[data-sec="${p.id}"]`);
      return { id: p.id, sectionId: sel ? (sel.value || null) : p.sectionId, position: pos ? parseInt(pos.value) || 9999 : 9999 };
    });
    const r = await api('/price-list/arrange', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items: payload }) });
    if (r && r.error) return toast(r.error);
    toast('Order applied'); pricingSheet(v);
  });

  const mgr = $('#manageSecs');
  if (mgr) mgr.addEventListener('click', () => {
    const box = $('#secMgr');
    if (box.innerHTML) { box.innerHTML = ''; return; }
    box.innerHTML = `<div class="card" style="padding:11px 13px;margin-bottom:10px;">
      <div class="wl" style="margin:0 0 7px;">Sections</div>
      <table><tbody>${SEC.map(s => `<tr>
        <td><input value="${esc(s.name)}" data-sname="${s.id}" style="font-size:12px;"></td>
        <td style="width:70px;"><input type="number" min="1" value="${s.sortOrder}" data-sord="${s.id}" style="width:58px;text-align:center;"></td>
        <td class="right" style="width:40px;"><button class="btn btn-danger btn-sm" data-sdel="${s.id}">✕</button></td></tr>`).join('')}
      </tbody></table>
      <div class="row" style="gap:7px;margin-top:8px;flex-wrap:wrap;">
        <input id="newSecName" placeholder="New section name" style="max-width:220px;font-size:12px;">
        <button class="btn btn-ghost btn-sm" id="addSec">+ Add section</button>
      </div>
      <div class="muted" style="font-size:10.5px;margin-top:6px;">Deleting a section keeps its deliverables — they move to Unsorted.</div></div>`;
    $('#addSec').addEventListener('click', async () => {
      const name = $('#newSecName').value.trim();
      if (!name) return toast('Give the section a name');
      const r = await api('/price-list/sections', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
      if (r && r.error) return toast(r.error);
      toast('Section added'); pricingSheet(v);
    });
    box.querySelectorAll('[data-sname]').forEach(i => i.addEventListener('change', async () => {
      await api('/price-list/sections/' + i.dataset.sname, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: i.value }) });
      toast('Renamed'); pricingSheet(v);
    }));
    box.querySelectorAll('[data-sord]').forEach(i => i.addEventListener('change', async () => {
      await api('/price-list/sections/' + i.dataset.sord, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sortOrder: i.value }) });
      pricingSheet(v);
    }));
    box.querySelectorAll('[data-sdel]').forEach(b => b.addEventListener('click', async () => {
      const n = items.filter(x => x.sectionId === b.dataset.sdel).length;
      if (!confirm(n ? `Delete this section? Its ${n} deliverable(s) move to Unsorted — none are deleted.` : 'Delete this section?')) return;
      const r = await api('/price-list/sections/' + b.dataset.sdel, { method: 'DELETE' });
      toast(r && r.moved ? `Section deleted — ${r.moved} moved to Unsorted` : 'Section deleted');
      pricingSheet(v);
    }));
  });
}
function editPriceItem(item, v, sections) {
  const bg = document.createElement('div'); bg.className = 'modal-bg';
  const t = item ? item.tiers : { Basic: {}, Standard: {}, Premium: {} };
  const SEC = sections || [];
  bg.innerHTML = `<div class="modal"><h2 style="margin:0 0 12px;">${item ? 'Edit' : 'Add'} deliverable</h2>
    <div class="grid3"><div class="field"><label>Code</label><input id="p_code" value="${esc(item?.code || '')}"></div><div class="field"><label>Unit</label><input id="p_unit" value="${esc(item?.unit || 'ea')}"></div><div class="field"><label>Behaviour</label><select id="p_behav">${Object.entries(BEHAV).map(([k, val]) => `<option value="${k}" ${item?.behaviour === k ? 'selected' : ''}>${val || 'Standard'}</option>`).join('')}</select></div></div>
    <div class="field"><label>Name</label><input id="p_name" value="${esc(item?.name || '')}"></div>
    <div class="field"><label>Section <span class="muted" style="font-weight:400;">— organises the Pricing tab only, not shown to the client</span></label>
      <select id="p_sec"><option value="">Unsorted</option>${SEC.map(s => `<option value="${s.id}" ${item && item.sectionId === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select></div>
    <div class="field"><label>Scope description — shown to the client, on the contract and the site PO</label>
      <textarea id="p_desc" rows="3" placeholder="e.g. Supply and install turf to prepared areas including underlay sand, starter fertiliser and consolidation.">${esc(item?.description || '')}</textarea>
      <span class="muted" style="font-size:10px;">This is the default. It can be tailored per quote in the builder, and again at Selections for the site team.</span></div>
    ${TIERS.map(tt => `<div class="grid2"><div class="field"><label>${tl(tt)} spec</label><input id="p_${tt}_spec" value="${esc(t[tt].spec || '')}"></div><div class="field"><label>${tl(tt)} sell $</label><input id="p_${tt}_sell" type="number" value="${t[tt].sell || 0}"></div></div>`).join('')}
    <div style="display:flex;gap:8px;justify-content:space-between;margin-top:8px;">${item ? '<button class="btn btn-danger" id="p_del">Delete</button>' : '<span></span>'}<div style="display:flex;gap:8px;"><button class="btn btn-ghost" id="p_cancel">Cancel</button><button class="btn btn-blue" id="p_save">Save</button></div></div></div>`;
  document.body.appendChild(bg);
  $('#p_cancel').addEventListener('click', () => bg.remove());
  $('#p_save').addEventListener('click', async () => {
    const body = { code: $('#p_code').value, name: $('#p_name').value, unit: $('#p_unit').value, behaviour: $('#p_behav').value, description: $('#p_desc').value, sectionId: $('#p_sec').value || null, tiers: { Basic: { spec: $('#p_Basic_spec').value, sell: +$('#p_Basic_sell').value }, Standard: { spec: $('#p_Standard_spec').value, sell: +$('#p_Standard_sell').value }, Premium: { spec: $('#p_Premium_spec').value, sell: +$('#p_Premium_sell').value } } };
    if (item) await api('/price-list/' + item.id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); else await api('/price-list', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    bg.remove(); toast('Saved'); pricingSheet(v || $('#view'));
  });
  const del = $('#p_del'); if (del) del.addEventListener('click', async () => { if (confirm('Delete?')) { await api('/price-list/' + item.id, { method: 'DELETE' }); bg.remove(); pricingSheet(v || $('#view')); } });
}

// ---------------- SURCHARGES / CHECKLIST ----------------
async function surchargesTab(v) {
  const surs = await api('/price-list/surcharges/all');
  v.innerHTML = `<div class="card"><div style="display:flex;justify-content:space-between;align-items:center;"><div><h2>Site-Specific Surcharges</h2></div><button class="btn btn-blue" id="addSur">+ Add surcharge</button></div><div class="rule"></div>
    <table><thead><tr><th>Name</th><th>Trigger</th><th>Type</th><th>Rate</th><th></th></tr></thead><tbody>
    ${surs.map(s => `<tr><td><b>${esc(s.name)}</b></td><td class="muted">${esc(s.trigger_note || '')}</td><td>${s.kind === 'percent' ? '% of Scope 1' : 'Fixed $'}</td><td>${s.kind === 'percent' ? s.rate + '%' : money(s.rate)}</td><td class="right"><button class="btn btn-ghost btn-sm" data-es="${s.id}">Edit</button> <button class="btn btn-danger btn-sm" data-ds="${s.id}">✕</button></td></tr>`).join('')}</tbody></table></div>`;
  $('#addSur').addEventListener('click', () => editSur(null));
  v.querySelectorAll('[data-es]').forEach(b => b.addEventListener('click', () => editSur(surs.find(s => s.id === b.dataset.es))));
  v.querySelectorAll('[data-ds]').forEach(b => b.addEventListener('click', async () => { if (confirm('Delete?')) { await api('/price-list/surcharges/' + b.dataset.ds, { method: 'DELETE' }); surchargesTab(v); } }));
}
function editSur(s) {
  const bg = document.createElement('div'); bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal"><h2 style="margin:0 0 12px;">${s ? 'Edit' : 'Add'} surcharge</h2>
    <div class="field"><label>Name</label><input id="s_name" value="${esc(s?.name || '')}"></div><div class="field"><label>Trigger note</label><input id="s_note" value="${esc(s?.trigger_note || '')}"></div>
    <div class="grid2"><div class="field"><label>Type</label><select id="s_kind"><option value="percent" ${s?.kind === 'percent' ? 'selected' : ''}>% of Scope 1</option><option value="fixed" ${s?.kind === 'fixed' ? 'selected' : ''}>Fixed $</option></select></div><div class="field"><label>Rate</label><input id="s_rate" type="number" value="${s?.rate || 0}"></div></div>
    <div style="display:flex;gap:8px;justify-content:flex-end;"><button class="btn btn-ghost" id="s_cancel">Cancel</button><button class="btn btn-blue" id="s_save">Save</button></div></div>`;
  document.body.appendChild(bg);
  $('#s_cancel').addEventListener('click', () => bg.remove());
  $('#s_save').addEventListener('click', async () => {
    const body = { name: $('#s_name').value, triggerNote: $('#s_note').value, kind: $('#s_kind').value, rate: +$('#s_rate').value };
    if (s) await api('/price-list/surcharges/' + s.id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); else await api('/price-list/surcharges', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    bg.remove(); toast('Saved'); surchargesTab($('#edBody') || $('#view'));
  });
}
async function checklistTab(v) {
  const tpl = await api('/checklist/template');
  const cats = {}; tpl.forEach(i => { (cats[i.category] = cats[i.category] || []).push(i); });
  v.innerHTML = `<div class="card"><div style="display:flex;justify-content:space-between;align-items:center;"><div><h2>Structural Checklist Template</h2><div class="sub">Each new quote copies this.</div></div><button class="btn btn-blue" id="addChk">+ Add item</button></div><div class="rule"></div>
    ${Object.entries(cats).map(([cat, items]) => `<div style="margin-bottom:14px;"><div style="font-weight:800;font-size:12px;text-transform:uppercase;margin-bottom:6px;">${esc(cat)}</div>
      ${items.map(i => `<div class="check-row" style="justify-content:space-between;"><div>${esc(i.label)} ${i.critical ? '<span class="tag tag-rem">Critical</span>' : ''}</div><div><button class="btn btn-ghost btn-sm" data-ec="${i.id}">Edit</button> <button class="btn btn-danger btn-sm" data-dc="${i.id}">✕</button></div></div>`).join('')}</div>`).join('')}</div>`;
  $('#addChk').addEventListener('click', () => editChk(null));
  v.querySelectorAll('[data-ec]').forEach(b => b.addEventListener('click', () => editChk(tpl.find(i => i.id === b.dataset.ec))));
  v.querySelectorAll('[data-dc]').forEach(b => b.addEventListener('click', async () => { if (confirm('Delete item?')) { await api('/checklist/template/' + b.dataset.dc, { method: 'DELETE' }); checklistTab(v); } }));
}
function editChk(i) {
  const bg = document.createElement('div'); bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal"><h2 style="margin:0 0 12px;">${i ? 'Edit' : 'Add'} checklist item</h2>
    <div class="field"><label>Category</label><input id="c_cat" value="${esc(i?.category || 'General')}"></div>
    <div class="field"><label>Label</label><input id="c_label" value="${esc(i?.label || '')}"></div>
    <label style="font-size:12px;display:flex;align-items:center;gap:7px;margin-bottom:12px;"><input type="checkbox" id="c_crit" ${i?.critical ? 'checked' : ''} style="width:auto;"> Critical</label>
    <div style="display:flex;gap:8px;justify-content:flex-end;"><button class="btn btn-ghost" id="c_cancel">Cancel</button><button class="btn btn-blue" id="c_save">Save</button></div></div>`;
  document.body.appendChild(bg);
  $('#c_cancel').addEventListener('click', () => bg.remove());
  $('#c_save').addEventListener('click', async () => {
    const body = { category: $('#c_cat').value, label: $('#c_label').value, critical: $('#c_crit').checked };
    if (i) await api('/checklist/template/' + i.id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); else await api('/checklist/template', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    bg.remove(); toast('Saved'); checklistTab($('#edBody') || $('#view'));
  });
}

// ---------------- SETTINGS ----------------
async function settingsTab(v) {
  const [s, users] = await Promise.all([api('/settings'), api('/auth/users')]);
  v.innerHTML = `
  <div class="card"><h2>Current settings</h2><div class="sub">What the tool is using right now.</div><div class="rule"></div>
    <div class="grid3">
      <div class="stat"><div class="k">Customer tiers — target gross margin</div>
        <div style="font-size:12.5px;line-height:1.9;margin-top:4px;"><b>Bronze</b> ${esc(s.tier_bronze || '15')}% · <b>Silver</b> ${esc(s.tier_silver || '25')}% · <b>Gold</b> ${esc(s.tier_gold || '35')}%</div></div>

      <div class="stat"><div class="k">Quote ageing</div>
        <div style="font-size:12.5px;line-height:1.9;margin-top:4px;">Follow up <b>${esc(s.age_flag || '7')}d</b> · Chase <b>${esc(s.age_chase || '14')}d</b> · Dead <b>${esc(s.age_dead || '30')}d</b></div></div>
      <div class="stat"><div class="k">Labour &amp; crew</div>
        <div style="font-size:12.5px;line-height:1.9;margin-top:4px;"><b>${money(parseFloat(s.crew_day_rate || 1150))}</b>/day for <b>${esc(s.crew_people || '3')}</b> people · <b>${esc(s.hours_per_day || '8')}</b> hrs/day<br>
        <span class="muted">= ${money2((parseFloat(s.crew_day_rate || 1150) / Math.max(1, parseFloat(s.crew_people || 3)) / Math.max(1, parseFloat(s.hours_per_day || 8))))} per person-hour</span></div></div>
    </div></div>
  <div class="card"><h2>Email signature</h2>
    <div class="sub">Used on quote emails and signed-contract emails. First line is shown in bold as your name.</div><div class="rule"></div>
    <div class="grid2">
      <div class="field"><label>Signature</label><textarea id="set_email_signature" rows="6">${esc(s.email_signature || '')}</textarea></div>
      <div class="field"><label>Default quote email — subject</label><input id="set_quote_email_subject" value="${esc(s.quote_email_subject || '')}">
        <label style="margin-top:10px;">Default quote email — message</label><textarea id="set_quote_email_body" rows="6">${esc(s.quote_email_body || '')}</textarea>
        <span class="muted" style="font-size:10px;">{{firstname}}, {{client}}, {{number}} and {{address}} are filled in automatically. You can still edit every message before it sends.</span></div>
    </div>
    <button class="btn btn-blue" id="saveEmailSet">Save email settings</button></div>
  <div class="card"><h2>Customer tiers — target gross margin</h2><div class="sub">Warns on quotes below target, and drives the cost-plus guide price.</div><div class="rule"></div>
    <div class="grid3">${[['tier_bronze', 'Bronze %'], ['tier_silver', 'Silver %'], ['tier_gold', 'Gold %']].map(([k, l]) => `<div class="field"><label>${l}</label><input id="set_${k}" type="number" value="${esc(s[k] || '')}"></div>`).join('')}</div>
    <button class="btn btn-blue" id="saveTiers">Save tiers</button></div>
  
  <div class="card"><h2>Client-link signal</h2><div class="sub">When a quote link counts as hot, warm or cold on the pipeline and the activity feed. Hot fades to warm, then cold, when opens stop.</div><div class="rule"></div>
    <div class="grid4">${[['sig_hot_opens', 'Hot: opens within window'], ['sig_hot_window_h', 'Hot window (hours)'], ['sig_hot_active_min', 'Hot: reading minutes'], ['sig_hot_toggles', 'Hot: package comparisons'],
      ['sig_warm_days', 'Warm window (days)'], ['sig_warm_active_sec', 'Warm: reading seconds'], ['sig_warm_opens', 'Warm: opens in window'], ['sig_hot_fade_days', 'Hot fades after (days)'], ['sig_warm_fade_days', 'Warm fades after (days)'], ['events_rollup_days', 'Fold raw events after (days)']].map(([k, l]) => `<div class="field"><label>${l}</label><input id="set_${k}" type="number" value="${esc(s[k] || '')}"></div>`).join('')}</div>
    <div class="muted" style="font-size:11px;margin:6px 0 10px;">Hot = opens ≥ the count inside the window, <i>or</i> reached the Accept step, <i>or</i> reading minutes <i>and</i> comparisons both met within the warm window. Warm = opened inside the warm window with the reading seconds, or the opens count. Otherwise cold.</div>
    <button class="btn btn-blue" id="saveSig">Save signal rules</button></div>
  <div class="card"><h2>Forecast</h2><div class="sub">The three inputs behind the Forecast card on the Leads tab. Everything else there is worked from the quotes and leads themselves.</div><div class="rule"></div>
    <div class="grid3">${[['fy_target', 'FY target, ex GST ($)', 'e.g. 1600000'], ['fc_stale_days', 'Stale after (days since sending)', '14'], ['fc_stale_rate', 'Win rate assumed for stale quotes (%)', '5']].map(([k, l, ph]) => `<div class="field"><label>${l}</label><input id="set_${k}" type="number" value="${esc(s[k] || '')}" placeholder="${ph}"></div>`).join('')}</div>
    <button class="btn btn-blue" id="saveFc">Save forecast settings</button></div>
  <div class="card"><h2>Marketing</h2><div class="sub">Optional settings for the Marketing tab. Connections themselves are made on that tab.</div><div class="rule"></div>
    <div class="grid3">
      <div class="field"><label>Monthly marketing budget, ex GST ($)</label><input id="set_mkt_budget_month" type="number" value="${esc(s.mkt_budget_month || '')}" placeholder="e.g. 5000"></div>
      <div class="field"><label>hipages: monthly membership, ex GST ($), the whole hipages cost</label><input id="set_hip_monthly_fee" type="number" step="0.01" value="${esc(s.hip_monthly_fee || '')}" placeholder="749.00 (= $823.90 inc GST)"></div>
      <div class="field"><label>hipages: credits included each month</label><input id="set_hip_credits_included" type="number" step="1" value="${esc(s.hip_credits_included || '')}" placeholder="980"></div>
      <div class="field"><label>Meta lead ads — verify token</label><input id="set_meta_verify_token" value="${esc(s.meta_verify_token || '')}" placeholder="any word you choose"></div>
      <div class="field"><label>Meta app secret (checks webhook signatures)</label><input id="set_meta_app_secret" type="password" value="${esc(s.meta_app_secret || '')}" placeholder="from the app's Settings → Basic"></div>
    </div>
    <button class="btn btn-blue" id="saveMkt">Save marketing settings</button></div>
  <div id="smsCard"></div>
  <div class="card"><div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;"><h2>Online estimator</h2>
      <label style="display:flex;align-items:center;gap:8px;font-size:12px;font-weight:700;cursor:pointer;"><input type="checkbox" id="set_est_enabled_cb" ${s.est_enabled !== '0' ? 'checked' : ''} style="width:auto;"> Auto lead processing <span class="tag ${s.est_enabled !== '0' ? 'tag-accepted' : 'tag-superseded'}" id="estOnTag">${s.est_enabled !== '0' ? 'ON' : 'OFF'}</span></label></div>
    <div class="muted" style="font-size:11px;margin:4px 0 8px;">Off = no automatic code emails to new leads, the website estimator shows "paused", and the Send code button is disabled. Leads keep arriving exactly as before. Nothing is lost when it comes back on.</div>
    <input type="hidden" id="set_est_enabled" value="${s.est_enabled !== '0' ? '1' : '0'}">
    <div class="sub">The website's free estimate. Every residential lead with an email gets a 4-digit code (website, hipages and typed-in leads alike). The code works with that email address for the days below.</div><div class="rule"></div>
    <div class="grid2">
      <div class="field"><label>Estimator page URL</label><input id="set_est_url" value="${esc(s.est_url || '')}"></div>
      <div class="field"><label>This tool's public URL (for sample-quote links in emails)</label><input id="set_tool_url" value="${esc(s.tool_url || '')}" placeholder="https://quotes.estatelandscapers.com.au"></div>
      <div class="field"><label>Email open pixel (the "pixel" Worker)</label><input id="set_pixel_url" value="${esc(s.pixel_url || '')}" placeholder="https://track.estatelandscapers.com.au/"></div>
    </div>
    <div id="estSampleStatus" class="muted" style="font-size:11px;margin:0 0 10px;">Checking the sample-quote link…</div>
    <div class="field"><label>Intro email subject</label><input id="set_est_intro_subject" value="${esc(s.est_intro_subject || '')}"><span class="muted" style="font-size:10px;">{{first}} is the client's first name.</span></div>
    <div class="grid4">${[['est_invite_delay_min', 'Code email delay (minutes, 0 = instant)'], ['est_code_days', 'Code valid (days)'], ['est_lockout_tries', 'Wrong attempts before lockout'], ['est_lockout_min', 'Lockout (minutes)'], ['est_slots_per_half', 'Friday bookings per AM / PM'], ['est_warm_email_opens', 'Warm: code email opened N× (code unused)']].map(([k, l]) => `<div class="field"><label>${l}</label><input id="set_${k}" type="number" value="${esc(s[k] || '')}"></div>`).join('')}</div>
    <div class="alab" style="margin-top:6px;">Signal rules</div>
    <div class="grid4">${[['est_hot_sessions', 'Hot: sessions in window'], ['est_hot_window_h', 'Hot window (hours)'], ['est_hot_toggles', 'Hot: tier comparisons after ballpark'], ['est_warm_answer_pct', 'Warm: % of questions answered'], ['est_warm_active_sec', 'Warm: seconds in a session'], ['est_hot_fade_days', 'Hot fades after (days)'], ['est_warm_fade_days', 'Warm fades after (days)']].map(([k, l]) => `<div class="field"><label>${l}</label><input id="set_${k}" type="number" value="${esc(s[k] || '')}"></div>`).join('')}</div>
    <div class="muted" style="font-size:11px;margin:6px 0 10px;">Hot = booked a Friday, <i>or</i> reached the ballpark and compared tiers, <i>or</i> the session count inside the window. Warm = reached the ballpark without booking, or answered the percentage with the seconds in one session. "Out of budget" is always cold.</div>
    <button class="btn btn-blue" id="saveEst">Save estimator settings</button></div>
  <div class="card"><h2>Closing out enquiries</h2><div class="sub">When you close an enquiry, the reason is suggested from its online ballpark: "too small" under the first figure, "too large" over the second. The close-out email is editable before it sends.</div><div class="rule"></div>
    <div class="grid2">${[['close_small_under', 'Too small: ballpark high end under $'], ['close_large_over', 'Too large: ballpark low end over $']].map(([k, l]) => `<div class="field"><label>${l}</label><input id="set_${k}" type="number" value="${esc(s[k] || '')}"></div>`).join('')}</div>
    <button class="btn btn-blue" id="saveClose">Save</button></div>
  <div class="card"><h2>Quote ageing (days)</h2><div class="rule"></div>
    <div class="grid3">${[['age_flag', 'Follow up from'], ['age_chase', 'Chase from'], ['age_dead', 'Dead from']].map(([k, l]) => `<div class="field"><label>${l}</label><input id="set_${k}" type="number" value="${esc(s[k] || '')}"></div>`).join('')}</div>
    <button class="btn btn-blue" id="saveAge">Save ageing</button></div>
  <div class="card"><h2>Labour & crew rates</h2><div class="sub">Used by every recipe: crew day rate ÷ people ÷ hours = cost per person-hour. Site time uses crew size on each quote.</div><div class="rule"></div>
    <div class="grid4">${[['crew_day_rate', 'Crew day rate $'], ['crew_people', 'People in day rate'], ['extra_person_rate', 'Extra person $/day'], ['hours_per_day', 'Hours per day']].map(([k, l]) => `<div class="field"><label>${l}</label><input id="set_${k}" type="number" value="${esc(s[k] || '')}"></div>`).join('')}</div>
    <div class="legend" id="ratePreview">= <b>${money2((parseFloat(s.crew_day_rate || 1150)) / Math.max(1, parseFloat(s.crew_people || 3)) / Math.max(1, parseFloat(s.hours_per_day || 8)))}</b> per person-hour — this is what every recipe uses.<br>
      <span style="color:var(--red);">Changing the crew size without changing the day rate makes every quote cheaper. If a bigger crew costs more per day, update both together.</span></div>
    <button class="btn btn-blue" id="saveLab">Save rates</button></div>
  <div class="card"><h2>Logins</h2><div class="sub">Estimators see quotes, builder and cost totals only — no margin, vendors, recipes, surcharges, checklist or settings. Everyone signs in with a password plus a code on a new device, or a passkey. Each person manages their own in the account menu, under My login.</div><div class="rule"></div>
    <div style="overflow-x:auto;"><table><thead><tr><th>Name</th><th>Username</th><th>Role</th><th>Email (codes go here)</th><th>Mobile</th><th>Status</th><th></th></tr></thead><tbody>
    ${(users || []).map(u => `<tr><td>${esc(u.name)}</td><td>${esc(u.username)}</td><td><span class="tag ${u.role === 'admin' ? 'tag-accepted' : 'tag-draft'}">${u.role}</span></td>
      <td><input data-uemail="${u.id}" type="email" value="${esc(u.email || '')}" placeholder="not set" style="min-width:190px;"></td>
      <td><input data-umobile="${u.id}" type="tel" value="${esc(u.mobile || '')}" placeholder="04xx xxx xxx" style="width:130px;"></td>
      <td style="font-size:11.5px;white-space:nowrap;">${u.locked ? '<span class="tag tag-rem">Locked</span> ' : ''}${u.mustChange ? '<span class="tag tag-draft">Must set password</span> ' : ''}${!u.email ? '<span class="tag tag-rem">No email</span> ' : ''}${u.passkeys ? `<span class="tag tag-accepted">${u.passkeys} passkey${u.passkeys === 1 ? '' : 's'}</span> ` : ''}<div class="muted">${u.lastSignin ? 'Last in ' + esc(secWhen(u.lastSignin)) : 'No sign-in recorded yet'}</div></td>
      <td class="right" style="white-space:nowrap;"><button class="btn btn-ghost btn-sm" data-su="${u.id}">Save</button> ${u.locked ? `<button class="btn btn-ghost btn-sm" data-ul="${u.id}">Unlock</button> ` : ''}<button class="btn btn-ghost btn-sm" data-eu="${u.id}">Reset password</button> <button class="btn btn-ghost btn-sm" data-rs="${u.id}" title="For a lost phone: removes this person's passkeys, trusted devices and recovery codes, and signs them out everywhere">Reset sign-in</button> <button class="btn btn-danger btn-sm" data-du="${u.id}">✕</button></td></tr>`).join('')}</tbody></table></div>
    <div style="margin-top:10px;display:flex;gap:6px;flex-wrap:wrap;"><input id="nu_name" placeholder="Name" style="width:140px;"><input id="nu_user" placeholder="username" style="width:120px;"><input id="nu_email" type="email" placeholder="email" style="width:190px;"><input id="nu_mobile" type="tel" placeholder="mobile" style="width:130px;"><input id="nu_pass" placeholder="temporary password (10+)" style="width:190px;"><select id="nu_role" style="width:110px;"><option value="estimator">Estimator</option><option value="admin">Admin</option></select><button class="btn btn-blue btn-sm" id="addUser">+ Add login</button></div>
    <div class="muted" style="font-size:11.5px;margin-top:6px;">A password you set for someone is temporary: they choose their own the first time they sign in.</div>
    <details style="margin-top:12px;"><summary style="cursor:pointer;font-weight:700;font-size:12.5px;">Sign-in activity (last 60)</summary><div id="authLog" class="muted" style="margin-top:8px;">Loading…</div></details></div>
  <div class="card"><h2>Backup</h2><div class="sub">The tool copies its whole database to OneDrive every night. These are for the admin only; the old backup web links with a key in the address no longer work.</div><div class="rule"></div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;"><a class="btn btn-ghost btn-sm" href="/api/backup" id="bkDown">Download a backup now</a><button class="btn btn-ghost btn-sm" id="bkRun">Run the OneDrive backup now</button><a class="btn btn-ghost btn-sm" href="/api/restore" target="_blank" rel="noopener">Restore from a backup file…</a></div>
    <div class="muted" style="font-size:11.5px;margin-top:6px;">A backup file holds every client's details. Keep downloads off shared computers.</div></div>
  <div class="card"><h2>Company</h2><div class="rule"></div><div class="grid2">
      ${[['company_name', 'Company name'], ['company_abn', 'ABN'], ['company_lic', 'Licence'], ['company_phone', 'Phone'], ['company_email', 'Email (Zoho)'], ['association_line', 'Association line'], ['company_address', 'Address'], ['tagline', 'Tagline']].map(([k, l]) => `<div class="field"><label>${l}</label><input id="set_${k}" value="${esc(s[k])}"></div>`).join('')}
    </div>
    <div style="font-size:11.5px;margin:6px 0 10px;">Email provider: ${s.emailProvider ? `<span class="tag tag-accepted">${esc(s.emailProvider)}</span>` : '<span class="tag tag-superseded">none configured</span>'}</div>
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px;">
      <input id="testTo" placeholder="send test to…" value="${esc(s.company_email || '')}" style="max-width:250px;">
      <button class="btn btn-ghost btn-sm" id="testEmail">Send test email</button>
      <span id="testResult" style="font-size:11.5px;"></span>
    </div>
    <div id="mailHook" style="font-size:11.5px;margin:0 0 12px;"></div>
    <button class="btn btn-blue" id="saveCompany">Save company</button></div>
  <div class="card"><h2>Lead inbox (Gmail)</h2>
    <div class="sub">Watches the mailbox for hipages Job Details emails and turns each accepted lead into an enquiry automatically. Configured with IMAP_HOST / IMAP_USER / IMAP_PASS / IMAP_FROM in Railway.</div>
    <div class="rule"></div>
    <div id="ingestStatus" style="font-size:12px;margin-bottom:10px;"><span class="muted">Loading…</span></div>
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
      <button class="btn btn-ghost btn-sm" id="ingestTest">Test Gmail connection</button>
      <button class="btn btn-blue btn-sm" id="ingestRun">Pull last 2 weeks of jobs now</button>
      <span id="ingestResult" style="font-size:11.5px;"></span>
    </div></div>
  <div class="card"><h2>Package descriptions</h2><div class="rule"></div>${TIERS.map(t => `<div class="field"><label>${tl(t)}</label><textarea id="set_pkg_desc_${t.toLowerCase()}" rows="2">${esc(s['pkg_desc_' + t.toLowerCase()])}</textarea></div>`).join('')}<button class="btn btn-blue" id="savePkg">Save descriptions</button></div>
  <div class="card"><h2>Contract text</h2><div class="sub">Protections: one per line as "Title|Detail".</div><div class="rule"></div>
    <div class="field"><label>Default special clauses</label><textarea id="set_default_special_clauses" rows="3">${esc(s.default_special_clauses)}</textarea></div>
    <div class="field"><label>Warranty</label><textarea id="set_warranty_text" rows="4">${esc(s.warranty_text)}</textarea></div>
    <div class="field"><label>Your Protections</label><textarea id="set_protections_text" rows="5">${esc(s.protections_text)}</textarea></div>
    <div class="field"><label>Standard conditions</label><textarea id="set_standard_conditions" rows="6">${esc(s.standard_conditions)}</textarea></div>
    <button class="btn btn-blue" id="saveContract">Save contract text</button></div>`;
  const save = (keys, msg) => async () => { const body = {}; keys.forEach(k => body[k] = $('#set_' + k).value); await api('/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); toast(msg); };
  $('#saveEmailSet').addEventListener('click', save(['email_signature', 'quote_email_subject', 'quote_email_body'], 'Email settings saved'));
  if (typeof smsSettings === 'function') smsSettings($('#smsCard'));
  api('/settings/estimator-status').then(st => {
    const el = $('#estSampleStatus'); if (!el) return;
    el.innerHTML = st.ok ? `Sample-quote link in emails: <span class="tag tag-accepted">OK</span> quote ${esc(st.sampleNumber)} · <a href="${esc(st.link)}" target="_blank" style="color:var(--blue);font-weight:700;">${esc(st.link)}</a>`
      : `Sample-quote link in emails: <span class="tag tag-superseded">MISSING</span> ${esc(st.why || '')}`;
  }).catch(() => {});
  $('#set_est_enabled_cb').addEventListener('change', async function () {
    const on = this.checked; $('#set_est_enabled').value = on ? '1' : '0';
    await api('/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ est_enabled: on ? '1' : '0' }) });
    const t = $('#estOnTag'); t.textContent = on ? 'ON' : 'OFF'; t.className = 'tag ' + (on ? 'tag-accepted' : 'tag-superseded');
    toast(on ? 'Auto lead processing ON: new leads get a code, estimator live' : 'Auto lead processing OFF: no automatic emails, estimator paused');
  });
  $('#saveEst').addEventListener('click', save(['est_enabled', 'est_invite_delay_min', 'est_warm_email_opens', 'pixel_url', 'est_url', 'tool_url', 'est_intro_subject', 'est_code_days', 'est_lockout_tries', 'est_lockout_min', 'est_slots_per_half', 'est_hot_sessions', 'est_hot_window_h', 'est_hot_toggles', 'est_warm_answer_pct', 'est_warm_active_sec', 'est_hot_fade_days', 'est_warm_fade_days'], 'Estimator settings saved'));
  $('#saveClose').addEventListener('click', save(['close_small_under', 'close_large_over'], 'Saved'));
  $('#saveTiers').addEventListener('click', save(['tier_bronze', 'tier_silver', 'tier_gold'], 'Tiers saved'));
  $('#saveAge').addEventListener('click', save(['age_flag', 'age_chase', 'age_dead'], 'Ageing saved'));
  $('#saveMkt').addEventListener('click', save(['mkt_budget_month', 'hip_credits_included', 'hip_monthly_fee', 'meta_verify_token', 'meta_app_secret'], 'Marketing settings saved'));
  $('#saveFc').addEventListener('click', save(['fy_target', 'fc_stale_days', 'fc_stale_rate'], 'Forecast settings saved'));
  $('#saveSig').addEventListener('click', save(['sig_hot_opens', 'sig_hot_window_h', 'sig_hot_active_min', 'sig_hot_toggles', 'sig_warm_days', 'sig_warm_active_sec', 'sig_warm_opens', 'sig_hot_fade_days', 'sig_warm_fade_days', 'events_rollup_days'], 'Signal rules saved'));
  ['set_crew_day_rate', 'set_crew_people', 'set_hours_per_day'].forEach(id => {
    const el = $('#' + id); if (!el) return;
    el.addEventListener('input', () => {
      const d = parseFloat($('#set_crew_day_rate').value) || 0;
      const p = Math.max(1, parseFloat($('#set_crew_people').value) || 1);
      const hr = Math.max(1, parseFloat($('#set_hours_per_day').value) || 1);
      const out = $('#ratePreview');
      if (out) out.innerHTML = `= <b>${money2(d / p / hr)}</b> per person-hour — this is what every recipe uses.<br><span style="color:var(--red);">Changing crew size without the day rate makes every quote cheaper.</span>`;
    });
  });
  $('#saveLab').addEventListener('click', save(['crew_day_rate', 'crew_people', 'extra_person_rate', 'hours_per_day'], 'Rates saved'));
  if ($('#mailHook')) api('/settings/mail-hook').then(h => {
    if (!h || !h.url) return;
    $('#mailHook').innerHTML = `<div class="legend" style="margin:0;"><b>Bounce reports (ZeptoMail webhook)</b> ${h.last ? `<span class="tag tag-accepted">connected</span> last report ${esc(sydTime(String(h.last.at).slice(0, 19).replace('T', ' ')))}` : '<span class="tag tag-rem">not connected yet</span>'} · ${h.bounces30} bounce${h.bounces30 === 1 ? '' : 's'} in 30 days
      <br>In ZeptoMail: Agents → your agent → Webhooks → Add Webhook. Paste this address, tick <b>Soft bounced</b> and <b>Hard bounced</b>, then Add. Press Send Test there and this line turns to connected.
      <div style="display:flex;gap:6px;margin-top:6px;"><input id="mailHookUrl" readonly value="${esc(h.url)}" style="font-size:11px;"><button class="btn btn-ghost btn-sm" id="mailHookCopy">Copy</button></div>
      <span class="muted">Treat this address like a password: anyone who has it can report a bounce.</span>
      ${h.backfill ? `<br><span class="muted">History backfill on ${esc(sydTime(String(h.backfill.at).slice(0, 19).replace('T', ' ')))}: ${h.backfill.filled} quote email${h.backfill.filled === 1 ? '' : 's'} added${h.backfill.quotes && h.backfill.quotes.length ? ' (' + esc(h.backfill.quotes.join(', ')) + ')' : ''}; ${h.backfill.noLead} sent quote${h.backfill.noLead === 1 ? ' has' : 's have'} no lead to write to.</span>` : ''}</div>`;
    $('#mailHookCopy').addEventListener('click', async () => { try { await navigator.clipboard.writeText(h.url); toast('Copied'); } catch (e) { $('#mailHookUrl').select(); } });
  }).catch(() => {});
  $('#testEmail').addEventListener('click', async () => {
    const el = $('#testResult'); el.innerHTML = '<span class="muted">Testing…</span>';
    const r = await api('/settings/test-email', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to: $('#testTo').value }) });
    el.innerHTML = r.ok
      ? `<span style="color:var(--green);font-weight:700;">✓ Sent via ${esc(r.provider)} — check ${esc(r.to)}</span>`
      : `<span style="color:var(--red);font-weight:700;">✕ ${esc(r.error || 'failed')}</span><br><span class="muted">${esc(r.hint || '')}</span>`;
  });
  $('#saveCompany').addEventListener('click', save(['company_name', 'company_abn', 'company_lic', 'company_phone', 'company_email', 'association_line', 'company_address', 'tagline'], 'Company saved'));
  // Lead inbox: quick status (no IMAP login) on tab open; the live login runs on the button
  // because it takes seconds against Gmail.
  (async () => {
    const el = $('#ingestStatus'); if (!el) return;
    try {
      const st = await api('/leads/ingest/status');
      const byP = (st.byPlatform || []).map(x => `${esc(x.platform || 'other')}: ${x.n}`).join(' · ');
      el.innerHTML = st.configured
        ? `<span class="tag tag-accepted">CONFIGURED</span> watching <b>${esc(st.user)}</b> — ${st.instant ? '<b style="color:var(--green)">instant</b> (new mail arrives in seconds)' : 'instant listener reconnecting'}, safety-net check every ${st.pollMinutes} min` +
          (byP ? `<br><span class="muted">Leads created so far — ${byP}</span>` : '') +
          (st.needsReview ? `<br><span style="color:var(--red);font-weight:700;">${st.needsReview} lead(s) flagged for review</span>` : '')
        : `<span class="tag tag-superseded">NOT CONFIGURED</span> <span class="muted">set the four IMAP variables in Railway, then redeploy</span>`;
    } catch (e) { el.innerHTML = '<span class="muted">Status unavailable</span>'; }
  })();
  $('#ingestTest').addEventListener('click', async () => {
    const el = $('#ingestResult'); el.innerHTML = '<span class="muted">Connecting to Gmail…</span>';
    const r = await api('/leads/ingest/test');
    el.innerHTML = r.ok
      ? `<span style="color:var(--green);font-weight:700;">✓ Connected as ${esc(r.user)}</span> — ${r.matching} hipages email(s) in the last ${r.windowDays || 14} days`
      : `<span style="color:var(--red);font-weight:700;">✕ ${esc(r.error || 'failed')}</span>${r.hint ? `<br><span class="muted">${esc(r.hint)}</span>` : ''}`;
  });
  $('#ingestRun').addEventListener('click', async () => {
    const el = $('#ingestResult'); el.innerHTML = '<span class="muted">Reading mailbox…</span>';
    const r = await api('/leads/ingest/run', { method: 'POST' });
    el.innerHTML = r.ok
      ? `<span style="color:var(--green);font-weight:700;">✓ ${r.created} new lead(s) created</span>, ${r.skipped} already in — see the Leads tab`
      : `<span style="color:var(--red);font-weight:700;">✕ ${esc(r.reason || 'failed')}</span>`;
  });
  $('#savePkg').addEventListener('click', save(['pkg_desc_basic', 'pkg_desc_standard', 'pkg_desc_premium'], 'Descriptions saved'));
  $('#saveContract').addEventListener('click', save(['default_special_clauses', 'warranty_text', 'protections_text', 'standard_conditions'], 'Contract text saved'));
  $('#addUser').addEventListener('click', async () => {
    const r = await api('/auth/users', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: $('#nu_name').value, username: $('#nu_user').value, email: $('#nu_email').value, mobile: $('#nu_mobile').value, password: $('#nu_pass').value, role: $('#nu_role').value }) });
    if (r.error) toast(r.error); else { toast('Login added'); settingsTab(v); }
  });
  v.querySelectorAll('[data-eu]').forEach(b => b.addEventListener('click', async () => {
    const p = prompt('Temporary password for this person (10 or more characters). They choose their own at their next sign-in, and are signed out everywhere now:'); if (!p) return;
    const r = await api('/auth/users/' + b.dataset.eu, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: p }) });
    if (r.error) return toast(r.error);
    toast('Password reset'); settingsTab(v);
  }));
  const putUser = (id, body) => api('/auth/users/' + id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  v.querySelectorAll('[data-su]').forEach(b => b.addEventListener('click', async () => {
    const id = b.dataset.su, r = await putUser(id, { email: v.querySelector(`[data-uemail="${id}"]`).value, mobile: v.querySelector(`[data-umobile="${id}"]`).value });
    if (r.error) return toast(r.error); toast('Saved'); settingsTab(v);
  }));
  v.querySelectorAll('[data-ul]').forEach(b => b.addEventListener('click', async () => { const r = await putUser(b.dataset.ul, { unlock: true }); if (r.error) return toast(r.error); toast('Unlocked'); settingsTab(v); }));
  v.querySelectorAll('[data-rs]').forEach(b => b.addEventListener('click', async () => {
    if (!confirm('Reset this person\'s sign-in? Their passkeys, trusted devices and recovery codes are removed and they are signed out everywhere. Their password stays the same.')) return;
    const r = await putUser(b.dataset.rs, { resetSecurity: true }); if (r.error) return toast(r.error); toast('Sign-in reset'); settingsTab(v);
  }));
  const bkRun = $('#bkRun');
  if (bkRun) bkRun.addEventListener('click', async () => { bkRun.disabled = true; bkRun.textContent = 'Backing up…'; const r = await api('/backup/onedrive/run', { method: 'POST' }); bkRun.disabled = false; bkRun.textContent = 'Run the OneDrive backup now'; toast(r && r.ok !== false && !r.error ? 'Backup sent to OneDrive' : (r.error || 'Backup did not complete')); });
  api('/auth/log').then(rows => { const h = $('#authLog'); if (!h) return; h.innerHTML = Array.isArray(rows) && rows.length ? `<table>${rows.map(r => `<tr><td style="white-space:nowrap;">${esc(secWhen(r.at))}</td><td>${esc(r.username || '')}</td><td>${esc(SEC_EVENT[r.event] || r.event)}${r.detail ? ' · ' + esc(r.detail) : ''}</td><td>${esc(r.ip || '')}</td></tr>`).join('')}</table>` : 'Nothing yet.'; });
  v.querySelectorAll('[data-du]').forEach(b => b.addEventListener('click', async () => { if (confirm('Delete this login?')) { const r = await api('/auth/users/' + b.dataset.du, { method: 'DELETE' }); if (r.error) toast(r.error); settingsTab(v); } }));
}

boot();


/* ---- v52: a lead's photos and files, kept in OneDrive, shown here ---- */
const lfSize = n => n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
// Used on the lead screen (one grid, each file labelled with its revision) and on the quote
// page (grouped by revision, newest first, so what came in at each round is easy to follow).
async function leadFilesPanel(leadId, opts) {
  opts = opts || {};
  const box = opts.box || document.getElementById('filesPanel'); if (!box) return;
  const again = () => leadFilesPanel(leadId, opts);
  const head = (n, extra) => `<div class="lfhead"><h2>Photos &amp; files${n ? ` <span class="lfn">${n}</span>` : ''}</h2>${extra || ''}</div>`;
  box.innerHTML = `<div class="card lfcard">${head(0)}<p class="muted" style="margin:6px 0 0;">Loading…</p></div>`;
  const d = await api(opts.quoteId ? `/quotes/${opts.quoteId}/files` : `/leads/${leadId}/files`);
  if (!document.body.contains(box)) return;
  if (opts.quoteId) { leadId = d.leadId; if (!leadId && !d.error) { box.innerHTML = `<div class="card lfcard">${head(0)}<p class="muted" style="margin:6px 0 0;">This quote is not linked to a lead, so it has no photos or files. Create the quote from a lead to keep them together.</p></div>`; return; } }
  if (d.error) { box.innerHTML = `<div class="card lfcard">${head(0)}<p class="muted" style="margin:6px 0 0;">${esc(d.error)} <a href="#" class="lf_retry">Try again</a></p></div>`; $('.lf_retry', box).addEventListener('click', e => { e.preventDefault(); again(); }); return; }
  if (d.configured === false) { box.innerHTML = `<div class="card lfcard">${head(0)}<p class="muted" style="margin:6px 0 0;">OneDrive is not connected, so files cannot be shown here yet.</p></div>`; return; }
  const base = `/api/leads/${leadId}/files`;
  const files = d.files || [], revs = d.revisions || [];
  const cur = opts.quoteId ? d.current : (revs.length ? revs[revs.length - 1].number : '');
  const revName = r => r ? 'Quote ' + r : 'Before the first quote';
  const tile = (f, i) => `<button type="button" class="lft" data-i="${i}" title="${esc(f.name)}">
      <span class="lfpic">${f.thumb ? `<img loading="lazy" alt="" data-ext="${esc((f.name.split('.').pop() || 'file').slice(0, 4).toUpperCase())}" src="${base}/${encodeURIComponent(f.id)}/thumb">` : `<span class="lfext">${esc((f.name.split('.').pop() || 'file').slice(0, 4).toUpperCase())}</span>`}${f.kind === 'video' ? '<span class="lfplay">▶</span>' : ''}${!opts.quoteId && revs.length ? `<span class="lfrev">${f.rev ? esc(f.rev) : 'pre-quote'}</span>` : ''}</span>
      <span class="lfname">${esc(f.name)}</span><span class="lffrom">${esc(f.from)} · ${lfSize(f.size)}</span></button>`;
  let grid;
  if (opts.quoteId) {
    // Newest revision first; a revision with nothing added still shows, so gaps are visible.
    const order = [...revs].reverse().map(r => r.number).concat(['']);
    grid = order.map(rn => {
      const r = revs.find(x => x.number === rn), list = files.map((f, i) => [f, i]).filter(x => (x[0].rev || '') === rn);
      if (!rn && !list.length) return '';
      return `<div class="lfgroup ${rn === cur ? 'cur' : ''}"><div class="lfgh"><b>${esc(revName(rn))}</b>${rn === cur ? '<span class="tag tag-sent">this revision</span>' : ''}
          <span class="muted">${r ? esc(new Date(r.date + 'T00:00:00').toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' })) + (r.status === 'accepted' ? ' · accepted' : r.sent ? ' · sent' : ' · not sent') : 'website, hipages and early site photos'} · ${list.length} file${list.length === 1 ? '' : 's'}</span></div>
        ${list.length ? `<div class="lfgrid">${list.map(x => tile(x[0], x[1])).join('')}</div>` : '<p class="muted lfnone" style="margin:6px 0 0;">Nothing added under this revision.</p>'}</div>`;
    }).join('') || '<p class="muted lfnone" style="margin-top:10px;">Nothing here yet.</p>';
  } else grid = `<div class="lfgrid">${files.map(tile).join('') || '<p class="muted lfnone">Nothing here yet. Add site photos, drawings or anything the client sent, or drop them on this box.</p>'}</div>`;
  box.innerHTML = `<div class="card lfcard">
    ${head(files.length, `<div class="lfadd"><select class="lf_where" title="Which sub-folder of the enquiry folder the files go into"><option value="">Auto: photos to Site photos, documents to From client</option>${(d.subs || []).map(x => `<option value="${esc(x.id)}">${esc(x.label)}</option>`).join('')}</select>
      <input type="file" class="lf_in" multiple hidden><button class="btn btn-ghost btn-sm lf_add">＋ Add photos or files${cur ? ' to ' + esc(cur) : ''}</button></div>`)}
    ${d.ref ? `<div class="lfenq"><span class="tag enqtag">${esc(d.ref)}</span>${d.folderUrl ? `<a href="${esc(d.folderUrl)}" target="_blank" rel="noopener">Open the folder in OneDrive ↗</a>` : '<span class="muted">folder being set up</span>'}<span class="muted">${d.closedFolder ? 'In the Closed folder. ' : ''}Anything dropped into the folder in OneDrive shows here too.</span></div>` : ''}
    ${opts.quoteId ? `<div class="sub" style="margin-top:2px;">Shared with the lead${d.leadName ? ' (' + esc(d.leadName) + ')' : ''}. Each file sits under the revision that was current when it was added. Internal only: the client never sees these.</div>` : ''}
    ${grid}
    <div class="lfnote" hidden></div></div>`;
  const card = $('.lfcard', box), note = $('.lfnote', box);
  $$('.lft', box).forEach(b => b.addEventListener('click', () => lfViewer(leadId, files, +b.dataset.i, d.canDelete, { revs, again })));
  // A file OneDrive has no thumbnail for yet shows its type instead of a broken picture.
  $$('.lft img', box).forEach(im => im.addEventListener('error', () => { const sp = document.createElement('span'); sp.className = 'lfext'; sp.textContent = im.dataset.ext; im.replaceWith(sp); }));
  // Straight from this browser to OneDrive, in 5 MB pieces, the same way the website form does it.
  const send = async list => {
    const fl = [...list].filter(f => f && f.size); if (!fl.length) return;
    note.hidden = false; let done = 0, bad = [];
    for (const f of fl) {
      note.textContent = `Adding ${done + 1} of ${fl.length}: ${f.name}`;
      try {
        const s = await api(`/leads/${leadId}/files/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: f.name, size: f.size, where: ($('.lf_where', box) || {}).value || '' }) });
        if (s.error || !s.uploadUrl) throw new Error(s.error || 'no upload address');
        const CH = 327680 * 16; let item = null;
        for (let o = 0; o < f.size; o += CH) {
          const end = Math.min(f.size, o + CH);
          const r = await fetch(s.uploadUrl, { method: 'PUT', headers: { 'Content-Range': `bytes ${o}-${end - 1}/${f.size}` }, body: f.slice(o, end) });
          if (!r.ok) throw new Error('upload stopped (' + r.status + ')');
          if (end === f.size) item = await r.json().catch(() => null);
          note.textContent = `Adding ${done + 1} of ${fl.length}: ${f.name} · ${Math.round(end / f.size * 100)}%`;
        }
        // Added from an older revision's quote page: file it under that revision, not the latest.
        if (opts.quoteId && cur && item && item.id) await api(`/leads/${leadId}/files/${encodeURIComponent(item.id)}/rev`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rev: cur }) });
        done++;
      } catch (e) { bad.push(f.name + ' — ' + e.message); }
    }
    if (bad.length) toast('Not added: ' + bad.join('; ')); else toast(done === 1 ? 'File added' : done + ' files added');
    again();
  };
  $('.lf_add', box).addEventListener('click', () => $('.lf_in', box).click());
  $('.lf_in', box).addEventListener('change', e => send(e.target.files));
  ['dragenter', 'dragover'].forEach(ev => card.addEventListener(ev, e => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) { e.preventDefault(); card.classList.add('lfover'); } }));
  ['dragleave', 'drop'].forEach(ev => card.addEventListener(ev, e => { if (ev === 'drop' && e.dataTransfer && e.dataTransfer.files.length) { e.preventDefault(); send(e.dataTransfer.files); } card.classList.remove('lfover'); }));
}
// Full-size viewer: photos, PDFs and video open here; anything else offers a download.
function lfViewer(leadId, files, at, canDelete, ctx) {
  ctx = ctx || {}; const revs = ctx.revs || [], again = ctx.again || (() => leadFilesPanel(leadId));
  const base = `/api/leads/${leadId}/files`;
  const bg = document.createElement('div'); bg.className = 'lfview'; document.body.appendChild(bg);
  let dirty = false;
  const close = () => { document.removeEventListener('keydown', key, true); bg.remove(); if (dirty) again(); };
  const go = n => { at = (at + n + files.length) % files.length; paint(); };
  const key = e => { if (e.target && e.target.tagName === 'SELECT') return; if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); close(); } else if (e.key === 'ArrowRight') go(1); else if (e.key === 'ArrowLeft') go(-1); };
  const paint = () => {
    const f = files[at], src = `${base}/${encodeURIComponent(f.id)}/view`;
    bg.innerHTML = `<div class="lfvbar"><div class="lfvt"><b>${esc(f.name)}</b><span>${esc(f.from)} · ${lfSize(f.size)}${files.length > 1 ? ` · ${at + 1} of ${files.length}` : ''}</span></div>
        <div class="lfvb">${revs.length ? `<select class="lfv_rev" title="The quote revision this file sits under"><option value="">Before the first quote</option>${revs.map(r => `<option value="${esc(r.number)}" ${r.number === f.rev ? 'selected' : ''}>Quote ${esc(r.number)}</option>`).join('')}</select>` : ''}
          <a class="btn btn-ghost btn-sm" href="${src}?dl=1">Download</a>${canDelete ? '<button class="btn btn-ghost btn-sm" id="lfv_del">Delete</button>' : ''}<button class="btn btn-blue btn-sm" id="lfv_x">Close</button></div></div>
      <div class="lfvbody">${files.length > 1 ? '<button class="lfnav prev" aria-label="Previous">‹</button><button class="lfnav next" aria-label="Next">›</button>' : ''}
        ${f.kind === 'image' ? `<img src="${src}" alt="${esc(f.name)}">` : f.kind === 'pdf' ? `<iframe src="${src}" title="${esc(f.name)}"></iframe>`
          : f.kind === 'video' ? `<video src="${src}" controls playsinline></video>`
          : `<div class="lfvnone"><b>${esc(f.name)}</b><p>This kind of file cannot be shown here.</p><a class="btn btn-blue" href="${src}?dl=1">Download it</a></div>`}</div>`;
    bg.querySelector('#lfv_x').addEventListener('click', close);
    const p = bg.querySelector('.prev'), n = bg.querySelector('.next'); if (p) { p.addEventListener('click', () => go(-1)); n.addEventListener('click', () => go(1)); }
    bg.querySelector('.lfvbody').addEventListener('mousedown', e => { if (e.target.classList.contains('lfvbody')) close(); });
    const rv = bg.querySelector('.lfv_rev');
    if (rv) rv.addEventListener('change', async () => {
      const r = await api(`/leads/${leadId}/files/${encodeURIComponent(f.id)}/rev`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rev: rv.value }) });
      if (r.error) { toast(r.error); rv.value = f.rev || ''; return; }
      f.rev = rv.value; dirty = true; toast(rv.value ? 'Moved to quote ' + rv.value : 'Moved to before the first quote');
    });
    const del = bg.querySelector('#lfv_del');
    if (del) del.addEventListener('click', async () => {
      if (!del.dataset.sure) { del.dataset.sure = 1; del.textContent = 'Delete this file?'; del.classList.add('danger'); return; }
      del.disabled = true; const r = await api(`/leads/${leadId}/files/${encodeURIComponent(f.id)}`, { method: 'DELETE' });
      if (r.error) { toast(r.error); del.disabled = false; return; }
      toast('Deleted. It stays in the OneDrive recycle bin for a while.'); dirty = true; close();
    });
  };
  document.addEventListener('keydown', key, true); paint();
}

/* ---- v54: lock in the arrival times for a visit day ---- */
// Shown above the calendar. Critical (red) from midday the day before; available earlier
// so the route can be set as soon as the day is full.
function lockinPanel(box, L, done) {
  if (!box) return;
  if (!L || !L.date || !L.visits.length) { box.innerHTML = ''; return; }
  const allSent = L.open === 0;
  const opt = cur => `<option value="">Set time</option>` + L.times.map(t => `<option ${t === cur ? 'selected' : ''}>${t}</option>`).join('');
  box.innerHTML = `<div class="card lockcard ${L.due ? 'due' : ''} ${allSent ? 'ok' : ''}">
    <div class="lockhead"><div><h2>${allSent ? 'Arrival windows sent' : (L.due ? 'Critical: lock in the times' : 'Lock in the times')} · ${esc(L.label)}</h2>
      <div class="sub">${allSent ? `All ${L.total} client${L.total === 1 ? ' has' : 's have'} their arrival window.`
        : `Put the visits in route order and give each a start time. Each client gets a ${L.windowMinutes}-minute arrival window by email and text. ${L.due ? '' : 'Due from ' + esc(L.dueFrom) + '.'}`}</div></div>
      ${allSent ? '' : `<span class="lockcount">${L.open} to send</span>`}</div>
    <div class="lockrows">${L.visits.map(x => `<div class="lockrow" data-id="${esc(x.id)}">
        <div class="lockwho"><b>${esc(x.name || '—')}</b><span>${esc(x.suburb || 'No address')}</span></div>
        <span class="chip ${x.pref === 'AM' ? 'pam' : x.pref === 'PM' ? 'ppm' : ''}">${x.pref ? 'prefers ' + esc(x.prefLabel) : 'no preference'}</span>
        <select class="lockt" aria-label="Arrival from, ${esc(x.name || '')}">${opt(x.from)}</select>
        <span class="lockto">${x.from ? 'to ' + esc(x.to) : ''}</span>
        <span class="lockst ${x.sentAt ? 'sent' : ''}">${x.sentAt ? '✓ client told' : (!x.email && !x.phone ? 'no email or mobile' : 'not sent')}</span>
      </div>`).join('')}</div>
    <div class="lockfoot"><span class="muted" id="lockMsg">Sorted by preference. A time that clashes with a preference is flagged, not blocked.</span>
      <div style="display:flex;gap:8px;flex-wrap:wrap;"><button class="btn btn-ghost btn-sm" id="lockSave">Save times only</button>
      <button class="btn btn-blue btn-sm" id="lockSend">Send arrival windows</button></div></div></div>`;
  const key = t => { const m = String(t).match(/^(\d+):(\d+)(am|pm)$/); return m ? ((+m[1] % 12) + (m[3] === 'pm' ? 12 : 0)) * 60 + +m[2] : -1; };
  const check = () => {
    const taken = {}; let warn = [];
    box.querySelectorAll('.lockrow').forEach(r => {
      const x = L.visits.find(y => y.id === r.dataset.id), t = r.querySelector('.lockt').value, k = key(t);
      r.classList.remove('clash'); if (k < 0) return;
      if ((x.pref === 'AM' && k >= 720) || (x.pref === 'PM' && k < 720)) { r.classList.add('clash'); warn.push(`${x.name} prefers the ${x.prefLabel}`); }
      if (taken[t]) warn.push(`${x.name} and ${taken[t]} both start at ${t}`); taken[t] = x.name;
    });
    const m = box.querySelector('#lockMsg'); m.textContent = warn.length ? 'Check: ' + warn.join('; ') + '.' : 'Sorted by preference. A time that clashes with a preference is flagged, not blocked.'; m.classList.toggle('warnt', !!warn.length);
  };
  box.querySelectorAll('.lockt').forEach(sel => sel.addEventListener('change', check)); check();
  const go = async send => {
    const items = [...box.querySelectorAll('.lockrow')].map(r => ({ id: r.dataset.id, from: r.querySelector('.lockt').value }));
    if (send && !items.some(i => i.from)) return toast('Set at least one time first');
    const b = box.querySelector(send ? '#lockSend' : '#lockSave'); b.disabled = true; b.textContent = send ? 'Sending…' : 'Saving…';
    const r = await api('/leads/visits/lockin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items, send }) });
    if (r.error) { toast(r.error); b.disabled = false; return; }
    if (send) {
      const bad = (r.results || []).filter(x => !x.ok), ok = (r.results || []).filter(x => x.ok && !x.nothing).length;
      toast(bad.length ? `${ok} sent. Not sent: ${bad.map(x => (x.name || 'a visit') + ' (' + (x.error || (x.sent || []).map(s => s.channel + ' ' + (s.error || s.status || 'failed')).join(', ')) + ')').join('; ')}` : `${ok} arrival window${ok === 1 ? '' : 's'} sent`);
    } else toast('Times saved. Clients have not been told yet.');
    done ? done() : lockinPanel(box, r.lockin);
  };
  box.querySelector('#lockSave').addEventListener('click', () => go(false));
  box.querySelector('#lockSend').addEventListener('click', () => go(true));
}
