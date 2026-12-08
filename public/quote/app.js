(function () {
  const token = location.pathname.split('/q/')[1];
  const root = document.getElementById('root');
  const api = (p, opts) => fetch(`/api/public/quote/${token}${p}`, opts).then(r => r.json());
  const money = n => '$' + Math.round(n).toLocaleString('en-AU');
  const esc = s => (s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  // Scope descriptions are written one inclusion per line. HTML collapses newlines, so the
  // whole scope arrived as one unreadable paragraph however carefully it was laid out.
  // Each line becomes a bullet. Any leading "-" or "*" the owner typed is stripped so it
  // doesn't sit next to the bullet we add.
  const scopeHtml = txt => {
    const lines = String(txt || '').split(/\r?\n/)
      .map(s => s.replace(/^\s*[-–—*•]\s*/, '').trim())
      .filter(Boolean);
    if (!lines.length) return '';
    if (lines.length === 1) return `<div class="desc-line">${esc(lines[0])}</div>`;
    return `<ul class="desc-list">${lines.map(l => `<li>${esc(l)}</li>`).join('')}</ul>`;
  };
  const TIERS = ['Basic', 'Standard', 'Premium'];
  const TIER_LABEL = { Basic: 'Essential', Standard: 'Premium', Premium: 'Luxe' }; const tl = t => TIER_LABEL[t] || t;   // names shown; the keys stay Basic/Standard/Premium
  let D = null, tier = 'Standard';

  function track(type, payload) { api('/event', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type, payload }) }).catch(() => {}); }

  api('').then(d => {
    if (d.error) { root.innerHTML = smsg('Quote not found', 'This link may be incorrect. Please contact us on the number in your email.'); return; }
    D = d; tier = d.defaultPackage || 'Standard';
    if (d.linkOff) { root.innerHTML = offPage(d); return; }
    // An earlier version stays readable, without the accept step, and points to the current quote.
    if (d.superseded) { render(); startTracking(); return; }
    if (d.expired) { root.innerHTML = smsg('This quote has expired', `This proposal was valid for ${d.validityDays} days. Contact us and we'll be happy to refresh it for you.`, true); return; }
    render();
    startTracking();
  });

  // ---- behaviour tracking -------------------------------------------------------------
  // What the office sees on the quote's behaviour record: which sections and which deliverable
  // lines the client actually spent time on, which packages they compared, how far into Accept
  // they got, and on what device. Only time with the page in front of them counts — a tab left
  // open in the background accumulates nothing. Dwell is sent in 15-second heartbeats so a
  // 10-minute visit is a few dozen small events, not a stream.
  const dwell = { sections: {}, lines: {} };
  let maxScroll = 0, trackingOn = false;
  function deviceInfo() {
    const ua = navigator.userAgent || '';
    return { ua: ua.slice(0, 200), platform: navigator.platform || '', lang: navigator.language || '',
      screen: (screen && screen.width ? screen.width + 'x' + screen.height : ''), touch: 'ontouchstart' in window,
      tz: (Intl.DateTimeFormat().resolvedOptions().timeZone || ''), ref: (document.referrer || '').slice(0, 120) };
  }
  function watchSections() {
    // Every tracked region carries data-track; deliverable lines also carry data-line.
    document.querySelectorAll('.hero').forEach(e => e.dataset.track = 'hero');
    document.querySelectorAll('.siteplan-wrap').forEach(e => e.dataset.track = 'siteplan');
    document.querySelectorAll('.howto').forEach(e => e.dataset.track = 'howto');
    document.querySelectorAll('.pkg-row, .mixed-box').forEach(e => e.dataset.track = 'packages');
    document.querySelectorAll('.deliv-box').forEach(e => e.dataset.track = 'scope1');
    document.querySelectorAll('.box.s2').forEach(e => e.dataset.track = 'scope2');
    document.querySelectorAll('.notes-box').forEach(e => e.dataset.track = 'notes');
    document.querySelectorAll('.estd').forEach(e => e.dataset.track = 'estate_standard');
    document.querySelectorAll('#totalCard').forEach(e => e.dataset.track = 'totals');
    document.querySelectorAll('.pay').forEach(e => e.dataset.track = 'payment');
    document.querySelectorAll('.cta-wrap').forEach(e => e.dataset.track = 'accept');
    const visible = new Set();
    if (!('IntersectionObserver' in window)) return;
    const io = new IntersectionObserver(entries => entries.forEach(en => {
      const key = en.target.dataset.line ? 'L:' + en.target.dataset.line : en.target.dataset.track;
      if (!key) return;
      if (en.isIntersecting && en.intersectionRatio >= 0.4) visible.add(key); else visible.delete(key);
    }), { threshold: [0, 0.4, 1] });
    document.querySelectorAll('[data-track], [data-line]').forEach(el => io.observe(el));
    // One tick a second: credit each visible region. Lines sit inside scope1, so a client
    // reading the retaining-wall line is credited to both — the record shows both views.
    setInterval(() => {
      if (document.hidden) return;
      visible.forEach(k => { if (k.startsWith('L:')) dwell.lines[k.slice(2)] = (dwell.lines[k.slice(2)] || 0) + 1; else dwell.sections[k] = (dwell.sections[k] || 0) + 1; });
      const sc = document.documentElement; const pct = Math.round((window.scrollY + window.innerHeight) / Math.max(1, sc.scrollHeight) * 100);
      if (pct > maxScroll) maxScroll = Math.min(100, pct);
    }, 1000);
  }
  function flush(seconds) {
    const payload = { seconds, sections: dwell.sections, lines: dwell.lines, maxScroll };
    dwell.sections = {}; dwell.lines = {};
    track('heartbeat', payload);
  }
  function startTracking() {
    if (trackingOn) return; trackingOn = true;
    track('view', deviceInfo());
    watchSections();
    setInterval(() => { if (!document.hidden) flush(15); }, 15000);
    // Send what's accumulated when they leave, so a short last look isn't lost.
    document.addEventListener('visibilitychange', () => { if (document.hidden && (Object.keys(dwell.sections).length || Object.keys(dwell.lines).length)) flush(0); });
    // Attempts to take the quote elsewhere are recorded, and the content is protected: the
    // print view is blank (CSS), text can't be selected or copied, and the context menu is off.
    window.addEventListener('beforeprint', () => track('print_attempt', {}));
    document.addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && (e.key === 'p' || e.key === 'P')) { e.preventDefault(); track('print_attempt', { via: 'shortcut' }); printNotice(); } });
    document.addEventListener('copy', e => { if (e.target && /^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return; e.preventDefault(); track('copy_attempt', {}); });
    document.addEventListener('contextmenu', e => { if (e.target && /^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return; e.preventDefault(); });
  }
  function printNotice() {
    let n = document.getElementById('printNotice'); if (n) return;
    n = document.createElement('div'); n.id = 'printNotice'; n.className = 'print-notice';
    n.textContent = 'This quote is view-only on this link. For a printed copy, please call us and we will send one.';
    document.body.appendChild(n); setTimeout(() => n.remove(), 4000);
  }

  function smsg(h, p, warn) { return `<div class="state-msg ${warn ? 'warn' : ''}"><h2>${esc(h)}</h2><p class="muted">${esc(p)}</p></div>`; }

  function eoFor(t) {
    const base = D.tierTotals.Basic + (D.surchargePerTier ? D.surchargePerTier.Basic : 0);
    const val = D.tierTotals[t] + (D.surchargePerTier ? D.surchargePerTier[t] : 0);
    return val - base;
  }

  // The quote has been switched off. Show the client something that gets them to ring,
  // not an error — and keep the credentials visible so trust survives the call.
  function offPage(d) {
    const c = d.company || {};
    const cr = d.credentials || {};
    return `<div class="frame">
      <div class="hero">
        <img class="logo-full" src="/assets/logo-full.png" alt="Estate Landscapers">
        <div class="eyebrow">${esc(d.quoteNumber ? 'Quote ' + d.quoteNumber : 'Your proposal')}</div>
        <div class="who">${esc(d.clientName || '')}</div>
      </div>
      <div class="box" style="text-align:center;">
        <div class="box-title" style="justify-content:center;">Your quote is ready to discuss</div>
        <div style="font-size:13.5px;line-height:1.8;white-space:pre-wrap;color:#333;margin:10px 0 4px;">${esc(d.message || '')}</div>
        <div class="offcall">
          <div class="offnum">${esc(c.phone || '')}</div>
          <div class="offmail">${esc(c.email || '')}</div>
        </div>
      </div>
      ${estateStandardHtml(d)}
      ${trustBarHtml(d)}
      <footer>${esc(c.tagline || 'Integrity. Precision. Value.')}</footer>
    </div>`;
  }

  // THE ESTATE STANDARD — the six commitments, shown immediately before the price.
  function estateStandardHtml(d) {
    if (!d.estateStandard || !d.estateStandard.length) return '';
    return `<div class="estd">
      <div class="estd-head">
        <div class="estd-t">THE ESTATE STANDARD</div>
        <div class="estd-s">Built with Value. Delivered with Precision. Backed by Integrity.</div>
      </div>
      <div class="estd-intro">Choosing a landscaping contractor is about more than comparing a number at the bottom of a quotation. Every Estate Landscapers project is guided by six commitments that define how we work and how we look after our clients.</div>
      ${d.estateStandard.map(e => `<div class="estd-i">
        <div class="estd-n">${esc(e.n)}</div>
        <div class="estd-b">
          <div class="estd-ti">${esc(e.title)}</div>
          <div class="estd-p">${esc(e.body)}</div>
          <div class="estd-c">${esc(e.commit)}</div>
        </div></div>`).join('')}
      <div class="estd-vpi">
        <div><b>VALUE</b><span>Investing where it makes the greatest difference — not simply the cheapest price.</span></div>
        <div><b>PRECISION</b><span>From set-out to the final edge, level and planting position.</span></div>
        <div><b>INTEGRITY</b><span>Doing what we say we will do, and standing behind it.</span></div>
      </div>
    </div>`;
  }

  // The last thing read before the number.
  function trustBarHtml(d) {
    const cr = d.credentials || {};
    const bits = ['LICENSED CONTRACTOR'];
    if (cr.projects) bits.push(esc(cr.projects) + ' PROJECTS DELIVERED');
    if (cr.stars) bits.push('&#9733;&#9733;&#9733;&#9733;&#9733; ' + esc(cr.stars) + ' CLIENT RATING' + (cr.ratingCount ? ' (' + esc(cr.ratingCount) + ' REVIEWS)' : ''));
    bits.push('DETAILED SCOPE');
    bits.push('WORKMANSHIP ACCOUNTABILITY');
    return `<div class="trustbar">${bits.join(' &nbsp;&bull;&nbsp; ')}</div>`;
  }

  function render() {
    const c = D.company;
    const accepted = D.status === 'accepted';
    const badges = [];
    if (c.lic) badges.push(`<span class="badge green">&#10003; Licensed &mdash; ${esc(c.lic)}</span>`);
    if (c.association) badges.push(`<span class="badge green">&#10003; ${esc(c.association)}</span>`);
    if (D.credentials && D.credentials.projects) badges.push(`<span class="badge green">&#10003; ${esc(D.credentials.projects)} projects delivered</span>`);
    if (D.credentials && D.credentials.stars) badges.push(`<span class="badge green">&#9733; ${esc(D.credentials.stars)} client rating</span>`);
    badges.push(`<span class="badge amber">Valid ${D.validityDays} days &mdash; until ${esc(D.validUntil)}</span>`);
    const heading = `${esc(D.projectTitle || 'Landscape Works')} Fee Proposal</div><div class="eyebrow">Quote ${esc(D.quoteNumber)}`;

    const sampleBanner = D.isSample ? `<div style="background:#FFF4E5;border-bottom:2px solid #E08600;color:#5a3a00;padding:12px 16px;font-size:14px;line-height:1.45;">
        <b>Sample quote — for illustration.</b> This is an example job, not your quote. Prices are indicative only. Try the Essential, Premium and Luxe packages to see how the scope and price change — your own quote will arrive the same way.</div>` : '';
    const earlierBanner = D.superseded ? `<div class="earlier-bar"><div>${D.status === 'accepted' ? `<b>This is the version you signed.</b> ${D.current ? `Quote ${esc(D.current.quoteNumber)} has been issued since.` : 'A newer version has been issued since.'} This one is shown here for reference.` : `<b>This is an earlier version of your quote.</b> ${D.current ? `Quote ${esc(D.current.quoteNumber)} has replaced it.` : 'A newer version has replaced it.'} It is shown here for reference only and cannot be accepted.`}</div>${D.current ? `<a class="btn btn-blue" href="${esc(D.current.url)}">View your current quote &rarr;</a>` : ''}</div>` : '';
    root.innerHTML = `
    <div class="frame" oncontextmenu="return false">
      ${sampleBanner}${earlierBanner}
      <div class="hero">
        <img class="logo-full" src="/assets/logo-full.png" alt="Estate Landscapers">
        <div class="eyebrow">${heading}</div>
        <div class="who">${esc(D.client || '')}</div>
        <div class="addr">${esc(D.address || '')}</div>
        <div class="badges">${badges.join('')}</div>
        <div class="company-addr">${esc(c.name || 'Estate Landscapers')} &middot; ${esc(c.address || '')}${c.abn ? ' &middot; ' + esc(c.abn) : ''}</div>
      </div>
      ${accepted ? `<div class="accepted-banner">&#10003; Accepted &mdash; ${esc(tl(D.acceptedPackage))} package. Thank you! A signed copy has been emailed to you.</div>` : ''}
      ${D.hasSiteplan ? `<div class="siteplan-wrap top"><img id="siteplan" src="/api/public/quote/${token}/siteplan" alt="Site plan" draggable="false"><div class="siteplan-cap">Your site &mdash; tap to enlarge</div></div>` : ''}
      ${accepted ? '' : `<div class="howto">
        <div class="ht-t">How to read this quote</div>
        <div class="ht-b">Tap <b>Essential</b>, <b>Premium</b> or <b>Luxe</b> to compare three levels of finish &mdash; the prices and specifications below update instantly. Items marked <span class="chg-badge">changes with package</span> are the ones that differ; everything else stays the same whichever you choose. When you're happy, tap <b>Accept</b> at the bottom to review the full contract and sign. Nothing is locked in until you sign.</div>
      </div>`}
      ${D.mixed ? `<div class="mixed-box">
        <div class="mb-t">Your selection</div>
        <div class="mb-h">${esc(tl(D.mixed.base))} package, with ${D.mixed.changes.length} change${D.mixed.changes.length > 1 ? 's' : ''}</div>
        ${D.mixed.changes.map(c => `<div class="mb-line"><span>${c.up ? '&uarr;' : '&darr;'} ${esc(c.code)} ${esc(c.name)} &mdash; <b>${esc(tl(c.to))}</b></span><span class="${c.up ? 'mb-up' : 'mb-down'}">${c.delta >= 0 ? '+' : '&minus;'}$${Math.abs(c.delta).toLocaleString('en-AU')}</span></div>`).join('')}
      </div><div class="pkg-desc" id="pkgDesc" style="display:none;"></div>` : `<div class="pkg-row" id="pkgRow">
        ${TIERS.map(t => `<div class="pkg ${t === tier ? 'on' : ''}" data-t="${t}"><b>${tl(t)}</b><div class="eo">${t === 'Basic' ? 'Entry spec' : '+' + money(eoFor(t)) + ' vs Essential'}</div></div>`).join('')}
      </div>
      <div class="pkg-desc" id="pkgDesc"></div>`}
      <div class="box deliv-box"><div class="box-title">Scope 1 &mdash; Landscaping Works Deliverables</div><div id="delivs"></div></div>
      ${D.scope2 && D.scope2.length ? `<div class="box s2"><div class="box-title">Scope 2 &mdash; Disposal of Construction Waste</div>
        <div style="font-size:12.5px;color:var(--grey);line-height:1.6;">Estimated ${esc(String(D.scope2[0].qty))} m&sup3; at <b style="color:var(--ink)">${money(D.scope2[0].perTier.Standard.rate)}/m&sup3; &mdash; remeasurable</b>. Completed at cost + 15%, substantiated by disposal invoices. Final cost adjusted on actual quantities removed.</div></div>` : ''}
      ${D.siteNotes ? `<div class="notes-box"><div class="nt">Site-specific notes from our team</div><div class="nb">${esc(D.siteNotes)}</div></div>` : ''}
      ${estateStandardHtml(D)}
      ${trustBarHtml(D)}
      <div class="total-card" id="totalCard"></div>
      <div class="pay"><b>Payment schedule</b><br>${esc(D.paymentScheduleText || '')}</div>
      ${accepted ? '' : D.superseded ? `<div class="cta-wrap"><div class="cta-sub" style="font-size:14px;"><b>This earlier version is for reference only.</b> To go ahead, accept your current quote.</div>${D.current ? `<a class="btn btn-blue" style="margin-top:10px;display:inline-block;text-decoration:none;" href="${esc(D.current.url)}">View quote ${esc(D.current.quoteNumber)} &rarr;</a>` : ''}</div>` : D.isSample ? `<div class="cta-wrap"><div class="cta-sub" style="font-size:14px;"><b>This sample can't be accepted.</b> When your own quote arrives, this is where you'll choose a package and sign.</div></div>`
        : `<div class="cta-wrap"><button class="btn btn-blue" id="acceptBtn">Accept <span id="acceptTier">${tl(tier)}</span> package &amp; review contract &rarr;</button>
        <div class="cta-sub">You'll review the full contract, warranty and your protections before signing.</div></div>`}
      <footer>${esc(c.tagline || 'Integrity. Precision. Value.')}</footer>
      <div class="wm" aria-hidden="true">${Array.from({ length: 24 }).map(() => `<span>Prepared by Estate Landscapers &middot; Quote ${esc(D.quoteNumber || '')} &middot; Not for distribution</span>`).join('')}</div>
      <div class="view-only">This proposal is personal to you. Your use of this link is recorded to help us serve you better.</div>
    </div>`;

    if (D.mixed) tier = D.mixed.base; // price shown = base package with per-line overrides already applied server-side
    document.querySelectorAll('.pkg').forEach(p => {
      p.addEventListener('click', () => { tier = p.dataset.t; track('package_select', { tier }); renderDynamic(); });
      p.addEventListener('mouseenter', () => { document.getElementById('pkgDesc').innerHTML = descHtml(p.dataset.t); });
      p.addEventListener('mouseleave', () => { document.getElementById('pkgDesc').innerHTML = descHtml(tier); });
    });
    protectDrawing();
    const ab = document.getElementById('acceptBtn');
    if (ab) ab.addEventListener('click', () => { track('accept_open', { tier }); openEsign(); });
    renderDynamic();
  }

  function protectDrawing() {
    const sp = document.getElementById('siteplan');
    if (!sp) return;
    sp.addEventListener('contextmenu', e => e.preventDefault());
    sp.addEventListener('dragstart', e => e.preventDefault());
    sp.addEventListener('click', () => {
      const lb = document.createElement('div'); lb.className = 'lightbox';
      lb.innerHTML = `<img src="/api/public/quote/${token}/siteplan" draggable="false" oncontextmenu="return false">`;
      lb.addEventListener('click', () => lb.remove());
      lb.addEventListener('contextmenu', e => e.preventDefault());
      document.body.appendChild(lb);
    });
  }

  function descHtml(t) { return `<b>${tl(t)}:</b> ${esc(D.pkgDesc[t] || '')}`; }

  function renderDynamic() {
    document.querySelectorAll('.pkg').forEach(p => p.classList.toggle('on', p.dataset.t === tier));
    if (!D.mixed) document.getElementById('pkgDesc').innerHTML = descHtml(tier);
    const at = document.getElementById('acceptTier'); if (at) at.textContent = tl(tier);
    document.getElementById('delivs').innerHTML = D.scope1.map(d => {
      const lineTier = (D.mixed && d.tierOverride) ? d.tierOverride : tier;
      const pt = d.perTier[lineTier];
      const eo = pt.price - d.perTier.Basic.price;
      const isRem = d.behaviour === 'remeasurable';
      const shared = d.sharedEnabled ? ` &middot; shared ${d.sharedPct}% with neighbour` : '';
      const alts = d.changes ? TIERS.filter(t => t !== lineTier && d.alternates[t] && d.alternates[t] !== pt.spec)
        .map(t => `${tl(t)}: ${d.alternates[t]}`).join(' \u00B7 ') : '';
      return `<div class="deliv${d.changes ? ' varies' : ''}" data-line="${esc(d.code)}">
        <div class="t"><span class="code">${esc(d.code)}</span>${esc(d.name)}${d.changes ? '<span class="chg-badge">changes with package</span>' : ''}</div>
        <div class="spec-line"><div class="n">${esc(pt.spec || d.name)}</div><div class="p">${money(pt.price)}</div></div>
        ${alts ? `<div class="alt-line">Other packages &mdash; ${esc(alts)}</div>` : ''}
        ${scopeHtml(d.description)}
        ${isRem ? `<div class="rem-line">&#9878; ${esc(String(d.qty))} ${esc(d.unit)} @ ${money(pt.rate)}/${esc(d.unit)} &mdash; remeasurable: final quantity measured on site${shared}</div>` : ''}
        ${eo > 0 ? `<div class="eo-line">+${money(eo)} over the Essential spec for this item</div>` : ''}</div>`;
    }).join('');
    // Total = (Scope 1 + Scope 2) x (1 + % surcharges) + fixed surcharges, then GST
    const sub = D.mixed ? D.mixed.sellExGst : D.tierTotals[tier];
    const s2 = D.scope2Total || 0;
    const works = sub + s2;
    const sur = D.surchargePerTier ? D.surchargePerTier[tier] : 0;
    const exGst = works + sur;
    let rows = `<div class="r"><span>Scope 1 subtotal &mdash; ${D.mixed ? tl(D.mixed.base) + ' + changes' : tl(tier)}</span><span>${money(sub)}</span></div>`;
    if (s2 > 0) rows += `<div class="r"><span>Scope 2 disposal (est. &mdash; remeasurable)</span><span>${money(s2)}</span></div>`;
    if (sur > 0 && D.surcharges && D.surcharges.length)
      rows += `<div class="r"><span>Site-specific surcharges &mdash; ${D.surcharges.map(s => esc(s.code) + ' ' + esc(s.name) + (s.kind === 'percent' ? ` (+${s.rate}%)` : '')).join(', ')}</span><span>${money(sur)}</span></div>`;
    rows += `<div class="r"><span>GST (10%)</span><span>${money(exGst * 0.1)}</span></div>`;
    rows += `<div class="r g"><span>Total inc. GST</span><span>${money(exGst * 1.1)}</span></div>`;
    document.getElementById('totalCard').innerHTML = rows;
  }

  function openEsign() {
    let step = 1, reviewed = false, sigMode = 'type', sigDrawn = false;
    const overlay = document.createElement('div');
    overlay.className = 'modal-bg';
    document.body.appendChild(overlay);
    const cc = D.contract;
    const autofill = s => `<span class="autofill">${esc(s)}</span>`;
    function stepsBar() {
      const s = [['1', 'Review contract'], ['2', 'Sign'], ['3', 'Done']];
      return `<div class="steps">${s.map((x, i) => { const n = i + 1; const cls = n < step ? 'done' : (n === step ? 'on' : ''); return `<div class="step ${cls}"><div class="dot">${n < step ? '&#10003;' : x[0]}</div> ${x[1]}</div>`; }).join('')}</div>`;
    }
    function draw(res) {
      track('sign_step', { step });
      if (step === 1) {
        overlay.querySelector('.modal').innerHTML = stepsBar() + `
          <h2 style="margin:0 0 4px;font-size:16px;text-transform:uppercase;letter-spacing:.5px;">Review before signing</h2>
          <p class="muted" style="margin:0 0 14px;">Please read all four parts. They form your contract with us.</p>
          <div class="doc-tabs"><div class="doc-tab on" data-d="std">Standard Conditions</div><div class="doc-tab" data-d="spec">Special Clauses</div><div class="doc-tab" data-d="warranty">Warranty</div><div class="doc-tab" data-d="protect">Your Protections</div></div>
          <div class="contract-box" id="docbox"></div>
          <label class="gate"><input type="checkbox" id="gate"> <span>I confirm I have reviewed the <b>Standard Conditions, Special Clauses, Warranty and Your Protections</b> in full.</span></label>
          <div style="display:flex;gap:8px;justify-content:space-between;"><button class="btn btn-ghost" id="cancel">Cancel</button><button class="btn btn-blue" id="next1" ${reviewed ? '' : 'disabled style="opacity:.5;cursor:not-allowed"'}>Agree &amp; continue</button></div>`;
        const docs = {
          std: `<b>STANDARD CONTRACT TERMS &amp; CONDITIONS</b>\n\nBetween ${autofill(D.company.name + ' (' + D.company.abn + ', ' + D.company.lic + ')')} and ${autofill(D.client)}, ${autofill(D.address)}.\nPackage: ${autofill(tl(tier))} &middot; Quote ${autofill(D.quoteNumber)}\n\n${esc(cc.standardConditions || '')}`,
          spec: `<b>SPECIAL CLAUSES &mdash; Quote ${esc(D.quoteNumber)}</b>\n\n${esc(cc.specialClauses || 'None for this quote.')}`,
          warranty: `<b>WARRANTY</b>\n\n${esc(cc.warranty || '')}`,
          protect: `<div style="font-weight:800;margin-bottom:8px;">WHY YOU'RE IN SAFE HANDS</div>` + (cc.protections || []).map(p => `<div class="protect"><div class="ic">&#10003;</div><div><b>${esc(p.title)}</b><span>${esc(p.detail)}</span></div></div>`).join('')
        };
        const box = overlay.querySelector('#docbox');
        const setDoc = k => { box.innerHTML = docs[k]; };
        setDoc('std');
        overlay.querySelectorAll('.doc-tab').forEach(t => t.addEventListener('click', () => { overlay.querySelectorAll('.doc-tab').forEach(x => x.classList.toggle('on', x === t)); setDoc(t.dataset.d); }));
        overlay.querySelector('#gate').checked = reviewed;
        overlay.querySelector('#gate').addEventListener('change', e => { reviewed = e.target.checked; const b = overlay.querySelector('#next1'); b.disabled = !reviewed; b.style.opacity = reviewed ? '1' : '.5'; b.style.cursor = reviewed ? 'pointer' : 'not-allowed'; });
        overlay.querySelector('#cancel').addEventListener('click', () => overlay.remove());
        overlay.querySelector('#next1').addEventListener('click', () => { if (reviewed) { step = 2; draw(); } });
      } else if (step === 2) {
        overlay.querySelector('.modal').innerHTML = stepsBar() + `
          <h2 style="margin:0 0 14px;font-size:16px;text-transform:uppercase;letter-spacing:.5px;">Your details &amp; signature</h2>
          <div class="field"><label>Full name</label><input id="fname" value="${esc(D.client || '')}" placeholder="Your full name"></div>
          <div class="field"><label>Email (for your signed copy)</label><input id="femail" type="email" value="${esc(D.clientEmail || '')}" placeholder="you@example.com"></div>
          <div class="field"><label>Signature</label><div class="sig-tabs"><div class="sig-tab on" data-m="type">Type</div><div class="sig-tab" data-m="draw">Draw</div></div><div id="sigArea"></div></div>
          <label class="gate"><input type="checkbox" id="c1"> <span id="c1t">I agree to sign this contract electronically, and I understand that applying my signature creates a legally binding contract with Estate Landscapers for the ${esc(tl(tier))} package.</span></label>
          <label class="gate"><input type="checkbox" id="c2"> <span id="c2t">I confirm that I am ${esc(D.client || 'the client named on this quote')} (or am authorised to sign on their behalf), and that a copy of the signed contract may be sent to the email address above.</span></label>
          <div class="err" id="err" style="display:none;"></div>
          <div style="display:flex;gap:8px;justify-content:space-between;"><button class="btn btn-ghost" id="back2">Back</button><button class="btn btn-blue" id="signBtn">Apply signature &amp; accept</button></div>`;
        const sigArea = overlay.querySelector('#sigArea');
        function renderSig() {
          if (sigMode === 'type') sigArea.innerHTML = `<div class="sig-type" id="sigType" contenteditable="true">${esc(D.client || '')}</div>`;
          else { sigArea.innerHTML = `<canvas class="sig-pad" id="sigCanvas"></canvas><div style="text-align:right;margin-top:4px;"><button class="btn btn-ghost" id="clearSig" style="padding:5px 10px;font-size:10px;">Clear</button></div>`; initCanvas(); }
        }
        function initCanvas() {
          const cv = overlay.querySelector('#sigCanvas'); const ctx = cv.getContext('2d');
          const dpr = window.devicePixelRatio || 1; const rect = cv.getBoundingClientRect();
          cv.width = rect.width * dpr; cv.height = 150 * dpr; ctx.scale(dpr, dpr);
          ctx.strokeStyle = '#000'; ctx.lineWidth = 2; ctx.lineCap = 'round';
          let drawing = false, last = null;
          const pos = e => { const r = cv.getBoundingClientRect(); const p = e.touches ? e.touches[0] : e; return { x: p.clientX - r.left, y: p.clientY - r.top }; };
          const start = e => { drawing = true; last = pos(e); e.preventDefault(); };
          const move = e => { if (!drawing) return; const p = pos(e); ctx.beginPath(); ctx.moveTo(last.x, last.y); ctx.lineTo(p.x, p.y); ctx.stroke(); last = p; sigDrawn = true; e.preventDefault(); };
          const end = () => { drawing = false; };
          cv.addEventListener('mousedown', start); cv.addEventListener('mousemove', move); window.addEventListener('mouseup', end);
          cv.addEventListener('touchstart', start); cv.addEventListener('touchmove', move); cv.addEventListener('touchend', end);
          overlay.querySelector('#clearSig').addEventListener('click', () => { ctx.clearRect(0, 0, cv.width, cv.height); sigDrawn = false; });
        }
        renderSig();
        overlay.querySelectorAll('.sig-tab').forEach(t => t.addEventListener('click', () => { overlay.querySelectorAll('.sig-tab').forEach(x => x.classList.toggle('on', x === t)); sigMode = t.dataset.m; renderSig(); }));
        overlay.querySelector('#back2').addEventListener('click', () => { step = 1; draw(); });
        overlay.querySelector('#signBtn').addEventListener('click', () => {
          const name = overlay.querySelector('#fname').value.trim();
          const email = overlay.querySelector('#femail').value.trim();
          const errEl = overlay.querySelector('#err');
          if (!name) { errEl.textContent = 'Please enter your full name.'; errEl.style.display = 'block'; return; }
          let signature = name;
          if (sigMode === 'type') signature = overlay.querySelector('#sigType').textContent.trim() || name;
          else { if (!sigDrawn) { errEl.textContent = 'Please draw your signature, or switch to Type.'; errEl.style.display = 'block'; return; } signature = overlay.querySelector('#sigCanvas').toDataURL('image/png'); }
          if (!overlay.querySelector('#c1').checked || !overlay.querySelector('#c2').checked) { errEl.textContent = 'Please tick both boxes to confirm you agree to sign electronically.'; errEl.style.display = 'block'; return; }
          // The exact sentences ticked go with the signature and onto the signed record.
          const consent = [overlay.querySelector('#c1t').textContent.trim(), overlay.querySelector('#c2t').textContent.trim()];
          errEl.style.display = 'none';
          const btn = overlay.querySelector('#signBtn'); btn.disabled = true; btn.textContent = 'Submitting...';
          api('/sign', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tier, name, signature, email, consent }) })
            .then(r => { if (r.ok) { step = 3; draw(r); } else { errEl.textContent = r.error || 'Something went wrong.'; errEl.style.display = 'block'; btn.disabled = false; btn.textContent = 'Apply signature & accept'; } })
            .catch(() => { errEl.textContent = 'Network error - please try again.'; errEl.style.display = 'block'; btn.disabled = false; btn.textContent = 'Apply signature & accept'; });
        });
      } else if (step === 3) {
        const emailedClient = res && res.emailed && res.emailed.client;
        overlay.querySelector('.modal').innerHTML = stepsBar() + `
          <div class="done-box">&#10003; Signed &amp; accepted &mdash; ${tl(tier)} package<br>
          <span class="muted">${emailedClient ? 'A signed copy has been emailed to you and to our office.' : 'Your acceptance is recorded. We\'ll be in touch shortly with your signed copy.'}</span></div>
          <div style="text-align:center;margin-top:16px;"><button class="btn btn-ghost" id="closeDone">Close</button></div>`;
        overlay.querySelector('#closeDone').addEventListener('click', () => { overlay.remove(); location.reload(); });
      }
    }
    overlay.innerHTML = `<div class="modal"></div>`;
    draw();
  }
})();
