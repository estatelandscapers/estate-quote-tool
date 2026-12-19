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
  let ackAt = null;   // v68: when the client ticked "I have read the full quote"; needed before Accept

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
      <div class="estd-grid">${d.estateStandard.map(e => `<details class="estd-i" open>
        <summary><span class="estd-n">${esc(e.n)}</span><span class="estd-ti">${esc(e.title)}</span></summary>
        <div class="estd-b">
          <div class="estd-p">${esc(e.body)}</div>
          <div class="estd-c">${esc(e.commit)}</div>
        </div></details>`).join('')}</div>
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
    // ---- v67: the page uses the whole screen and shows every package's price at once. ----
    // Wide screens get a compare table; phones get swipe cards. Both are in the page and CSS
    // shows the one that fits, so turning a tablet or resizing a window just works.
    const canChoose = !accepted && !D.superseded && !D.mixed;       // a selection set by the office is compared, not switched
    const canAccept = !accepted && !D.superseded && !D.isSample;
    const s2 = D.scope2Total || 0;
    const surOf = t => (D.surchargePerTier ? D.surchargePerTier[t] || 0 : 0);
    const exOf = t => D.tierTotals[t] + s2 + surOf(t);
    const mineEx = D.mixed ? D.mixed.sellExGst + s2 + surOf(D.mixed.base) : 0;
    const lineTierOf = d => (D.mixed ? (d.tierOverride || D.mixed.base) : null);
    const sameAll = d => TIERS.every(t => d.perTier[t].price === d.perTier.Basic.price && (d.perTier[t].spec || '') === (d.perTier.Basic.spec || ''));
    const remLine = d => d.behaviour === 'remeasurable' ? `<div class="rem-line">&#9878; ${esc(String(d.qty))} ${esc(d.unit)} @ ${money(d.perTier.Basic.rate)}/${esc(d.unit)} &mdash; remeasurable: final quantity measured on site${d.sharedEnabled ? ` &middot; shared ${d.sharedPct}% with neighbour` : ''}</div>` : (d.sharedEnabled ? `<div class="rem-line">Shared ${d.sharedPct}% with neighbour</div>` : '');
    const diffTxt = t => t === 'Basic' ? 'Entry specification' : (eoFor(t) >= 0 ? '+' : '&minus;') + money(Math.abs(eoFor(t)) * 1.1) + ' vs Essential';
    const surNames = (D.surcharges || []).map(s => esc(s.code) + ' ' + esc(s.name) + (s.kind === 'percent' ? ` (+${s.rate}%)` : '')).join(', ');
    const anySur = TIERS.some(t => surOf(t) > 0) && D.surcharges && D.surcharges.length;
    const validBadge = `<span class="badge amber">Valid ${D.validityDays} days &mdash; until ${esc(D.validUntil)}</span>`;
    const greenBadges = badges.filter(b => b.includes('badge green'));
    const sitePlan = cap => D.hasSiteplan ? `<div class="siteplan-wrap"><img class="siteplan-img" src="/api/public/quote/${token}/siteplan" alt="Site plan" draggable="false"><div class="siteplan-cap">Your site &mdash; ${cap} to enlarge</div></div>` : '';
    const mixedLines = D.mixed ? D.mixed.changes.map(c => `${esc(c.code)} ${esc(c.name)}: <b>${esc(tl(c.to))}</b>, ${c.delta >= 0 ? '+' : '&minus;'}$${Math.abs(c.delta).toLocaleString('en-AU')}`) : [];

    // v68: the client confirms they have read the whole quote before any Accept button works.
    const ackText = D.siteNotes
      ? 'I have read the full content of this quote, including the site-specific notes from the Estate Landscapers team. I understand they form part of the contract.'
      : 'I have read the full content of this quote, including the scope, inclusions and exclusions. I understand it forms part of the contract.';
    const ackHtml = `<label class="ack"><input type="checkbox" class="ack-box"><span class="ack-t">${ackText}</span></label><div class="ack-err">Please tick the box to confirm before accepting.</div>`;
    // ---- wide: compare table ----
    const cmpRow = d => {
      const same = sameAll(d), lt = lineTierOf(d);
      const cells = same
        ? `<td colspan="3" class="c-same"><div class="c-in">${d.perTier.Basic.spec && d.perTier.Basic.spec !== d.name ? `<div class="c-spec">${esc(d.perTier.Basic.spec)}</div>` : ''}<div class="c-price">${money(d.perTier.Basic.price)}</div><span class="same-tag">Same in every package</span></div></td>`
        : TIERS.map(t => `<td class="c-${t}${lt === t ? ' mine' : ''}"><div class="c-in"><div class="c-spec">${esc(d.perTier[t].spec || d.name)}</div><div class="c-price">${money(d.perTier[t].price)}</div>${lt === t ? '<span class="mine-tag">Your choice</span>' : ''}</div></td>`).join('');
      return `<tr data-line="${esc(d.code)}"><th scope="row"><div class="r-name"><span class="code">${esc(d.code)}</span>${esc(d.name)}</div>${remLine(d)}${scopeHtml(d.description)}</th>${cells}</tr>`;
    };
    const footRow = (label, f, cls) => `<tr class="${cls || ''}"><th scope="row">${label}</th>${TIERS.map(t => `<td class="c-${t}">${money(f(t))}</td>`).join('')}</tr>`;
    const cmpTable = `<div class="cmp-wrap deliv-box only-wide"><table class="cmp" id="cmp">
      <thead><tr><th scope="col" class="cmp-lead"><div class="cmp-t">Compare packages</div><div class="cmp-s">Totals include ${[s2 > 0 ? 'Scope 2 disposal' : '', anySur ? 'site surcharges' : '', 'GST'].filter(Boolean).join(', ').replace(/, GST$/, ' and GST')}.</div></th>
        ${TIERS.map(t => `<th scope="col" class="c-${t}"><div class="h-name">${tl(t)}<span class="h-sel">Selected</span></div><div class="h-total">${money(exOf(t) * 1.1)}</div><div class="h-diff">inc. GST<br>${diffTxt(t)}</div><div class="h-desc">${esc(D.pkgDesc[t] || '')}</div></th>`).join('')}</tr></thead>
      <tbody>
        <tr class="choose-row"><th scope="row"><div class="cmp-t">Scope 1 &mdash; Landscaping Works Deliverables</div><div class="cmp-s">Where a deliverable changes with the package, all three options are shown${D.mixed ? ' and yours is in blue' : ''}. Where it does not, the price is shown once.</div></th>
          ${TIERS.map(t => `<td class="c-${t}">${canChoose ? `<button class="btn-choose" data-t="${t}">Choose ${tl(t)}</button>` : ''}</td>`).join('')}</tr>
        ${D.scope1.map(cmpRow).join('')}
      </tbody>
      <tfoot>
        ${footRow('Scope 1 subtotal', t => D.tierTotals[t])}
        ${s2 > 0 ? footRow(`Scope 2 &mdash; disposal of construction waste, est. ${esc(String(D.scope2[0].qty))} m&sup3; at ${money(D.scope2[0].perTier.Standard.rate)}/m&sup3; (remeasurable)`, () => s2) : ''}
        ${anySur ? footRow('Site-specific surcharges &mdash; ' + surNames, surOf) : ''}
        ${footRow('GST (10%)', t => exOf(t) * 0.1)}
        ${footRow('Total inc. GST', t => exOf(t) * 1.1, 'grand')}
      </tfoot></table></div>`;

    // ---- narrow: swipe cards ----
    const vary = D.scope1.filter(d => !sameAll(d)), fixed = D.scope1.filter(sameAll);
    const cardLines = t => vary.map(d => { const lt = t === 'mine' ? lineTierOf(d) : t; const up = t === 'mine' ? !!d.tierOverride && d.tierOverride !== D.mixed.base : lineTierOf(d) === t;
      return `<div class="pc-line${up ? ' hi' : ''}"><div><span>${esc(d.name)}${t === 'mine' ? ' &middot; ' + tl(lt) + (up ? ' (changed)' : '') : ''}</span><b>${esc(d.perTier[lt].spec || d.name)}</b></div><em>${money(d.perTier[lt].price)}</em></div>`; }).join('');
    const order = D.mixed ? TIERS : [tier, ...TIERS.filter(t => t !== tier)];
    const pkgCard = t => `<section class="pcard" data-t="${t}"><h3>${tl(t)}<span class="h-sel">Selected</span></h3><div class="pc-total">${money(exOf(t) * 1.1)}</div><div class="pc-sub">inc. GST &middot; ${diffTxt(t)}</div><div class="pc-desc">${esc(D.pkgDesc[t] || '')}</div>${cardLines(t)}
      ${canChoose ? `<button class="btn-choose" data-t="${t}">Choose ${tl(t)}</button>${canAccept ? `<div class="pc-acc">${ackHtml}<button class="btn btn-blue btn-acc" data-acc="1">Accept ${tl(t)} &amp; review contract</button></div>` : ''}` : ''}</section>`;
    const mineCard = D.mixed ? `<section class="pcard mine"><h3>Your selection</h3><div class="pc-total">${money(mineEx * 1.1)}</div><div class="pc-sub">inc. GST &middot; ${esc(tl(D.mixed.base))} with ${D.mixed.changes.length} change${D.mixed.changes.length > 1 ? 's' : ''}</div>${cardLines('mine')}
      ${canAccept ? `<div class="pc-acc">${ackHtml}<button class="btn btn-blue btn-acc" data-acc="1">Accept your selection</button></div>` : ''}</section>` : '';
    const nCards = order.length + (D.mixed ? 1 : 0);
    const itemRow = (d, showSpec) => { const lt = lineTierOf(d) || tier; return `<div class="irow" data-line="${esc(d.code)}"><div class="irow-top"><span>${esc(d.name)}</span>${showSpec ? '' : `<b>${money(d.perTier.Basic.price)}</b>`}</div>${remLine(d)}${d.description ? `<details class="iscope"><summary>Show full scope</summary>${scopeHtml(d.description)}</details>` : ''}</div>`; };
    const cards = `<div class="only-narrow">
      <div class="swipe-hint">${D.mixed ? 'Your selection first &middot; swipe to compare packages' : 'Swipe to compare packages'}</div>
      <div class="pkg-row pcards" id="pcards">${mineCard}${order.map(pkgCard).join('')}</div>
      <div class="pdots" id="pdots">${Array.from({ length: nCards }).map((_, i) => `<span class="${i === 0 ? 'on' : ''}"></span>`).join('')}<small>${(D.mixed ? ['Yours'] : []).concat(order.map(tl)).join(' &middot; ')}</small></div>
      ${vary.length ? `<div class="list-t">Changes with your package &mdash; scope</div><div class="ilist">${vary.map(d => itemRow(d, true)).join('')}</div>` : ''}
      ${fixed.length ? `<div class="list-t">Included in every package</div><div class="ilist deliv-box">${fixed.map(d => itemRow(d, false)).join('')}</div>` : ''}
    </div>`;

    const selBar = (D.mixed || canChoose || accepted) ? `<div class="selbar mixed-box only-wide" id="selBar">
        <div class="sb-main"><div class="sb-t">${D.mixed ? 'Your selection' : accepted ? 'Accepted package' : 'Selected package'}</div>
          <div class="sb-h" id="sbHead">${D.mixed ? `${esc(tl(D.mixed.base))} package, with ${D.mixed.changes.length} change${D.mixed.changes.length > 1 ? 's' : ''}` : ''}</div>
          ${D.mixed ? `<div class="sb-s">${mixedLines.join(' &middot; ')}</div>` : '<div class="sb-s" id="sbSub"></div>'}</div>
        <div class="sb-total"><b id="sbTotal"></b><span>Total inc. GST</span></div>
        ${canAccept ? `<div class="sb-acc">${ackHtml}<button class="btn btn-blue btn-acc" data-acc="1">Accept and review contract</button></div>` : ''}
      </div>` : '';

    root.innerHTML = `
    <div class="frame q2" oncontextmenu="return false">
      ${sampleBanner}${earlierBanner}
      <div class="hero only-narrow">
        <img class="logo-full" src="/assets/logo-full.png" alt="Estate Landscapers">
        <div class="eyebrow">${heading}</div>
        <div class="who">${esc(D.client || '')}</div>
        <div class="addr">${esc(D.address || '')}</div>
        <div class="badges">${badges.join('')}</div>
        <div class="company-addr">${esc(c.name || 'Estate Landscapers')} &middot; ${esc(c.address || '')}${c.abn ? ' &middot; ' + esc(c.abn) : ''}</div>
      </div>
      <div class="hero hero-wide only-wide">
        <div class="hw-left">
          <img class="hw-logo" src="/assets/logo-full.png" alt="Estate Landscapers">
          <div><div class="hw-title">${esc(D.projectTitle || 'Landscape Works')} Fee Proposal <span class="hw-qn">&middot; Quote ${esc(D.quoteNumber)}</span></div>
            <div class="hw-who">${esc(D.client || '')}</div>
            <div class="hw-addr">${esc(D.address || '')}</div></div>
          <div class="badges">${greenBadges[0] || ''}${c.abn ? `<span class="badge green">&#10003; ${esc(c.abn)}</span>` : ''}<span class="brk"></span>${greenBadges.slice(1).filter(b => !/projects delivered|client rating/.test(b)).join('')}<span class="brk"></span>${greenBadges.slice(1).filter(b => /projects delivered|client rating/.test(b)).join('')}</div>
          <div class="hw-co">${esc(c.address || '')}</div>
        </div>
        <div class="hw-right">
          <div class="hw-q">${validBadge}</div>
          ${sitePlan('click')}
        </div>
      </div>
      ${accepted ? `<div class="accepted-banner">&#10003; Accepted &mdash; ${esc(tl(D.acceptedPackage))} package. Thank you! A signed copy has been emailed to you.</div>` : ''}
      ${D.hasSiteplan ? `<div class="only-narrow">${sitePlan('tap').replace('siteplan-wrap', 'siteplan-wrap top')}</div>` : ''}
      ${accepted || D.mixed ? '' : `<div class="howto">
        <div class="ht-t">How to read this quote</div>
        <div class="ht-b"><b>Essential</b>, <b>Premium</b> and <b>Luxe</b> are three levels of finish, shown side by side with their totals. Items that change with the package show all three options; everything else is the same whichever you choose and is priced once. Choose a package, then tap <b>Accept</b> to review the full contract and sign. Nothing is locked in until you sign.</div>
      </div>`}
      ${selBar}
      ${cmpTable}
      ${cards}
      <div class="pkg-desc" id="pkgDesc" style="display:none;"></div>
      ${D.scope2 && D.scope2.length ? `<div class="box s2"><div class="box-title">Scope 2 &mdash; Disposal of Construction Waste</div>
        <div style="font-size:12.5px;color:var(--grey);line-height:1.6;">Estimated ${esc(String(D.scope2[0].qty))} m&sup3; at <b style="color:var(--ink)">${money(D.scope2[0].perTier.Standard.rate)}/m&sup3; &mdash; remeasurable</b>. Completed at cost + 15%, substantiated by disposal invoices. Final cost adjusted on actual quantities removed.</div></div>` : ''}
      ${D.siteNotes ? `<div class="notes-box"><div class="nt">Site-specific notes from our team</div><div class="nb">${esc(D.siteNotes)}</div></div>` : ''}
      ${estateStandardHtml(D)}
      ${trustBarHtml(D)}
      <div class="total-card" id="totalCard"></div>
      <div class="pay"><b>Payment schedule</b><br>${esc(D.paymentScheduleText || '')}</div>
      ${accepted ? '' : D.superseded ? `<div class="cta-wrap"><div class="cta-sub" style="font-size:14px;"><b>This earlier version is for reference only.</b> To go ahead, accept your current quote.</div>${D.current ? `<a class="btn btn-blue" style="margin-top:10px;display:inline-block;text-decoration:none;" href="${esc(D.current.url)}">View quote ${esc(D.current.quoteNumber)} &rarr;</a>` : ''}</div>` : D.isSample ? `<div class="cta-wrap"><div class="cta-sub" style="font-size:14px;"><b>This sample can't be accepted.</b> When your own quote arrives, this is where you'll choose a package and sign.</div></div>`
        : `<div class="cta-wrap"><div class="cta-ack">${ackHtml}</div><button class="btn btn-blue" id="acceptBtn">Accept <span id="acceptTier">${tl(tier)}</span> ${D.mixed ? '' : 'package '}&amp; review contract &rarr;</button>
        <div class="cta-sub">You'll review the full contract, warranty and your protections before signing.</div></div>`}
      <footer>${esc(c.tagline || 'Integrity. Precision. Value.')}</footer>
      <div class="wm" aria-hidden="true">${Array.from({ length: 24 }).map(() => `<span>Prepared by Estate Landscapers &middot; Quote ${esc(D.quoteNumber || '')} &middot; Not for distribution</span>`).join('')}</div>
      <div class="view-only">This proposal is personal to you. Your use of this link is recorded to help us serve you better.</div>
    </div>`;

    if (D.mixed) tier = D.mixed.base; // price shown = base package with per-line overrides already applied server-side
    if (accepted && D.acceptedPackage && TIERS.includes(D.acceptedPackage)) tier = D.acceptedPackage;
    document.querySelectorAll('.btn-choose').forEach(p => p.addEventListener('click', () => { tier = p.dataset.t; track('package_select', { tier }); renderDynamic(); }));
    // Every Accept button waits for the tick. The ticks stay in step: tick one and all are ticked.
    const setAck = on => { ackAt = on ? new Date().toISOString() : null;
      document.querySelectorAll('.ack-box').forEach(x => { x.checked = on; });
      document.querySelectorAll('[data-acc], #acceptBtn').forEach(b => b.classList.toggle('needs-ack', !on));
      if (on) document.querySelectorAll('.ack.miss').forEach(x => x.classList.remove('miss'));
      track('read_ack', { on }); };
    document.querySelectorAll('.ack-box').forEach(x => x.addEventListener('change', () => setAck(x.checked)));
    document.querySelectorAll('[data-acc], #acceptBtn').forEach(b => b.classList.add('needs-ack'));
    const tryAccept = b => { if (!ackAt) { const wrap = b.parentElement; const a = wrap && wrap.querySelector('.ack'); if (a) { a.classList.add('miss'); a.scrollIntoView({ block: 'center', behavior: 'smooth' }); } track('accept_blocked', { why: 'not_ticked' }); return; }
      track('accept_open', { tier }); openEsign(); };
    window.__ackText = ackText;
    document.querySelectorAll('[data-acc]').forEach(b => b.addEventListener('click', () => tryAccept(b)));
    // Dots under the swipe cards follow the card in view.
    const pc = document.getElementById('pcards'), pd = document.getElementById('pdots');
    if (pc && pd) pc.addEventListener('scroll', () => { const w = pc.firstElementChild ? pc.firstElementChild.offsetWidth + 12 : 1; const i = Math.round(pc.scrollLeft / w); pd.querySelectorAll('span').forEach((s, k) => s.classList.toggle('on', k === i)); }, { passive: true });
    // The six commitments are open on a wide screen and tap-to-open on a phone.
    const wideMq = window.matchMedia('(min-width:1000px)');
    const syncWide = () => document.querySelectorAll('.estd details').forEach(dt => { dt.open = wideMq.matches; });
    syncWide(); if (wideMq.addEventListener) wideMq.addEventListener('change', syncWide);
    protectDrawing();
    const ab = document.getElementById('acceptBtn');
    if (ab) ab.addEventListener('click', () => { if (!ackAt) { const a = document.querySelector('.cta-ack .ack'); if (a) { a.classList.add('miss'); a.scrollIntoView({ block: 'center', behavior: 'smooth' }); } track('accept_blocked', { why: 'not_ticked' }); return; } track('accept_open', { tier }); openEsign(); });
    renderDynamic();
  }

  function protectDrawing() {
    document.querySelectorAll('.siteplan-img').forEach(sp => {
      sp.addEventListener('contextmenu', e => e.preventDefault());
      sp.addEventListener('dragstart', e => e.preventDefault());
      sp.addEventListener('click', () => {
        const lb = document.createElement('div'); lb.className = 'lightbox';
        lb.innerHTML = `<img src="/api/public/quote/${token}/siteplan" draggable="false" oncontextmenu="return false">`;
        lb.addEventListener('click', () => lb.remove());
        lb.addEventListener('contextmenu', e => e.preventDefault());
        document.body.appendChild(lb);
      });
    });
  }

  function descHtml(t) { return `<b>${tl(t)}:</b> ${esc(D.pkgDesc[t] || '')}`; }

  // Nothing is rebuilt when the client picks a package: the table and cards stay as they are
  // and only the highlight, the totals and the button wording change.
  function renderDynamic() {
    const mixed = !!D.mixed;
    const cmp = document.getElementById('cmp');
    if (cmp) { TIERS.forEach(t => cmp.classList.toggle('sel-' + t, !mixed && t === tier)); }
    document.querySelectorAll('.pcard[data-t]').forEach(c => c.classList.toggle('on', !mixed && c.dataset.t === tier));
    const at = document.getElementById('acceptTier'); if (at) at.textContent = mixed ? 'your selection' : tl(tier);
    // Total = (Scope 1 + Scope 2) x (1 + % surcharges) + fixed surcharges, then GST
    const sub = D.mixed ? D.mixed.sellExGst : D.tierTotals[tier];
    const s2 = D.scope2Total || 0;
    const works = sub + s2;
    const sur = D.surchargePerTier ? D.surchargePerTier[tier] : 0;
    const exGst = works + sur;
    const sh = document.getElementById('sbHead'), ss = document.getElementById('sbSub'), st = document.getElementById('sbTotal');
    if (sh && !mixed) sh.textContent = tl(tier) + ' package';
    if (ss && !mixed) ss.textContent = D.pkgDesc[tier] || '';
    if (st) st.textContent = money(exGst * 1.1);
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
          api('/sign', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tier, name, signature, email, consent, readAck: ackAt ? { text: window.__ackText || '', at: ackAt } : null }) })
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
