// v60 — everything about a person's own login: the "finish securing your login" screen,
// and My login (password, where codes go, passkeys, recovery codes, recent sign-ins).
// Rules are enforced by the server (server/utils/auth.js); this is only the screen.
const secPost = (p, body, method) => api('/auth' + p, { method: method || 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
const secWhen = at => { try { return new Date(String(at).replace(' ', 'T') + 'Z').toLocaleString('en-AU', { timeZone: 'Australia/Sydney', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }); } catch (e) { return at || ''; } };
const SEC_EVENT = { signin: 'Signed in', fail: 'Wrong attempt', locked: 'Locked', password: 'Password changed', passkey: 'Passkey', recovery: 'Recovery codes', contact: 'Contact details', users: 'Logins' };

// ---- the gate: shown instead of the tool until the login is safe to use ------------------
function secGate(user) {
  const needPw = !!user.mustChange, needMail = !!user.needsEmail;
  document.getElementById('app').innerHTML = `<div class="secgate"><div class="modal" role="dialog" aria-modal="true" aria-labelledby="sgT">
    <h2 id="sgT" style="margin:0 0 4px;">Finish securing your login</h2>
    <div class="sub">${needPw ? 'This login is on a temporary or starter password. Choose your own before going any further.' : ''} ${needMail ? 'Add the email your sign-in codes will go to.' : ''} This takes a minute and is asked once.</div>
    <div style="height:12px"></div>
    ${needMail ? `<div class="field"><label for="sg_email">Your email <span class="reqmark">required</span></label><input id="sg_email" type="email" autocomplete="email" value="${esc(user.email || '')}" placeholder="you@estatelandscapers.com.au"></div>
    <div class="field"><label for="sg_mobile">Your mobile</label><input id="sg_mobile" type="tel" autocomplete="tel" value="${esc(user.mobile || '')}" placeholder="04xx xxx xxx"><div class="muted" style="font-size:11.5px;margin-top:4px;">Used only to text you a sign-in code if the email does not arrive.</div></div>` : ''}
    ${needPw ? `<div class="field"><label for="sg_cur">Current password</label><input id="sg_cur" type="password" autocomplete="current-password"></div>
    <div class="field"><label for="sg_new">New password</label><input id="sg_new" type="password" autocomplete="new-password"><div class="muted" style="font-size:11.5px;margin-top:4px;">At least 10 characters. A short sentence is strong and easy to remember.</div></div>
    <div class="field"><label for="sg_new2">New password again</label><input id="sg_new2" type="password" autocomplete="new-password"></div>` : ''}
    <div class="secerr" id="sg_err" role="alert"></div>
    <div style="display:flex;gap:8px;justify-content:space-between;margin-top:6px;"><button class="btn btn-ghost" id="sg_out">Sign out</button><button class="btn btn-blue" id="sg_go">Save and continue</button></div>
  </div></div>`;
  const err = m => { const e = $('#sg_err'); e.textContent = m || ''; e.style.display = m ? 'block' : 'none'; };
  $('#sg_out').addEventListener('click', async () => { await secPost('/logout'); location.href = '/admin/login.html'; });
  $('#sg_go').addEventListener('click', async () => {
    err(''); const b = $('#sg_go'); b.disabled = true;
    try {
      if (needPw) {
        if ($('#sg_new').value !== $('#sg_new2').value) { err('The two new passwords do not match.'); return; }
        const r = await secPost('/password', { current: $('#sg_cur').value, next: $('#sg_new').value });
        if (r.error) { err(r.error); return; }
      }
      if (needMail) {
        const r = await secPost('/me', { email: $('#sg_email').value, mobile: $('#sg_mobile').value }, 'PUT');
        if (r.error) { err(r.error); return; }
      }
      try { sessionStorage.setItem('estate-sec-nudge', '1'); } catch (e) {}
      location.reload();
    } finally { b.disabled = false; }
  });
}

// ---- My login ----------------------------------------------------------------------------
async function secPanel() {
  document.querySelectorAll('.modal-bg.secbg').forEach(x => x.remove());
  const bg = document.createElement('div'); bg.className = 'modal-bg secbg';
  bg.innerHTML = `<div class="modal" style="max-width:620px;" role="dialog" aria-modal="true"><div class="loading">Loading…</div></div>`;
  document.body.appendChild(bg);
  bg.addEventListener('click', e => { if (e.target === bg) bg.remove(); });
  const box = $('.modal', bg);
  const draw = async (note) => {
    const s = await api('/auth/security');
    if (!s || s.error) { box.innerHTML = `<p>${esc((s && s.error) || 'Could not load.')}</p>`; return; }
    box.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;"><div><h2 style="margin:0 0 3px;">My login</h2><div class="sub">${esc(USER.name)} · ${esc(USER.username)}</div></div><button class="btn btn-ghost btn-sm" id="sp_x">Close</button></div>
      ${note ? `<div class="secnote">${note}</div>` : ''}
      <div class="secsec"><h3>Passkeys</h3>
        <div class="muted">Sign in with your face, fingerprint or screen lock: no password and no code. The safest way in, and the quickest on a phone. Add one on each device you use.</div>
        ${s.passkeys.length ? `<table class="sectab">${s.passkeys.map(k => `<tr><td><b>${esc(k.name || 'Passkey')}</b></td><td class="muted">added ${esc(secWhen(k.created_at))}${k.last_used ? ' · last used ' + esc(secWhen(k.last_used)) : ''}</td><td class="right"><button class="btn btn-ghost btn-sm" data-pkdel="${esc(k.id)}">Remove</button></td></tr>`).join('')}</table>` : ''}
        ${PK.supported() ? `<div class="secrow"><input id="sp_pkname" maxlength="40" value="${esc(PK.deviceName())}" aria-label="Name for this device" style="max-width:180px;"><button class="btn btn-blue btn-sm" id="sp_pkadd">Add a passkey on this device</button></div>` : `<div class="muted" style="margin-top:6px;">This browser cannot create passkeys.</div>`}
      </div>
      <div class="secsec"><h3>Sign-in codes</h3>
        <div class="muted">On a device the tool has not seen, a correct password is followed by a 6-digit code. It goes to your email; you can ask for a text instead.</div>
        <div class="grid2" style="margin-top:8px;"><div class="field"><label for="sp_email">Email</label><input id="sp_email" type="email" value="${esc(s.email || '')}"></div>
        <div class="field"><label for="sp_mobile">Mobile</label><input id="sp_mobile" type="tel" value="${esc(s.mobile || '')}" placeholder="04xx xxx xxx"></div></div>
        <div class="secrow"><button class="btn btn-ghost btn-sm" id="sp_savec">Save email and mobile</button><span class="muted">${s.devices} trusted device${s.devices === 1 ? '' : 's'}</span>${s.devices ? `<button class="btn btn-ghost btn-sm" id="sp_forget">Forget all devices</button>` : ''}</div>
      </div>
      <div class="secsec"><h3>Recovery codes</h3>
        <div class="muted">Ten one-time codes for the day you have neither your phone nor your email. Print them and keep them somewhere safe. ${s.recoveryLeft ? `<b>${s.recoveryLeft} unused.</b>` : '<b>None yet.</b>'} Making new ones cancels the old ones.</div>
        <div class="secrow"><button class="btn btn-ghost btn-sm" id="sp_rec">${s.recoveryLeft ? 'Make new recovery codes' : 'Make recovery codes'}</button></div>
        <div id="sp_codes"></div>
      </div>
      <div class="secsec"><h3>Password</h3>
        <div class="grid2"><div class="field"><label for="sp_new">New password</label><input id="sp_new" type="password" autocomplete="new-password"></div>
        <div class="field"><label for="sp_new2">New password again</label><input id="sp_new2" type="password" autocomplete="new-password"></div></div>
        <div class="secrow"><button class="btn btn-ghost btn-sm" id="sp_pw">Change password</button><span class="muted">At least 10 characters. Every other device is signed out.</span></div>
      </div>
      <div class="secsec"><h3>Recent activity on this login</h3>
        <table class="sectab">${(s.recent || []).map(r => `<tr><td class="muted" style="white-space:nowrap;">${esc(secWhen(r.at))}</td><td>${esc(SEC_EVENT[r.event] || r.event)}${r.detail ? ` <span class="muted">· ${esc(r.detail)}</span>` : ''}</td><td class="muted right">${esc(r.ip || '')}</td></tr>`).join('') || '<tr><td class="muted">Nothing yet.</td></tr>'}</table>
      </div>`;
    $('#sp_x', box).addEventListener('click', () => bg.remove());
    // Every change to how this login works is confirmed with the current password.
    const askPw = why => new Promise(resolve => {
      const d = document.createElement('div'); d.className = 'modal-bg'; d.style.zIndex = 130;
      d.innerHTML = `<div class="modal" style="max-width:380px;" role="dialog" aria-modal="true"><h2 style="margin:0 0 4px;">Confirm it is you</h2><div class="sub">${esc(why)}</div><div style="height:10px"></div>
        <div class="field"><label for="ap_pw">Your current password</label><input id="ap_pw" type="password" autocomplete="current-password"></div>
        <div style="display:flex;gap:8px;justify-content:flex-end;"><button class="btn btn-ghost" id="ap_no">Cancel</button><button class="btn btn-blue" id="ap_ok">Continue</button></div></div>`;
      document.body.appendChild(d); const i = $('#ap_pw', d); i.focus();
      const fin = v => { d.remove(); resolve(v); };
      $('#ap_no', d).addEventListener('click', () => fin(null));
      $('#ap_ok', d).addEventListener('click', () => fin(i.value || null));
      i.addEventListener('keydown', e => { if (e.key === 'Enter') fin(i.value || null); if (e.key === 'Escape') fin(null); });
    });
    const add = $('#sp_pkadd', box);
    if (add) add.addEventListener('click', async () => {
      const pw = await askPw('Adding a passkey lets this device sign in without a password.'); if (!pw) return;
      add.disabled = true;
      try { await PK.register(pw, $('#sp_pkname', box).value); draw('Passkey added. Next time, tap <b>Sign in with a passkey</b> on the sign-in page.'); }
      catch (e) { toast(e.message); add.disabled = false; }
    });
    box.querySelectorAll('[data-pkdel]').forEach(b => b.addEventListener('click', async () => {
      if (!confirm('Remove this passkey? That device will need your password and a code again.')) return;
      await api('/auth/passkey/' + encodeURIComponent(b.dataset.pkdel), { method: 'DELETE' }); draw();
    }));
    $('#sp_savec', box).addEventListener('click', async () => {
      const email = $('#sp_email', box).value.trim(), mobile = $('#sp_mobile', box).value.trim();
      const changed = email.toLowerCase() !== String(s.email || '').toLowerCase() || mobile.replace(/\s/g, '') !== String(s.mobile || '').replace(/\s/g, '');
      if (!changed) return toast('Nothing changed');
      const pw = await askPw('Changing where your sign-in codes go.'); if (!pw) return;
      const r = await secPost('/me', { email, mobile, password: pw }, 'PUT');
      if (r.error) return toast(r.error);
      USER.email = email; USER.mobile = mobile; draw('Saved.');
    });
    const fg = $('#sp_forget', box);
    if (fg) fg.addEventListener('click', async () => { if (!confirm('Forget every trusted device? Each one will be asked for a code at its next sign-in.')) return; await secPost('/devices/forget'); draw('Trusted devices forgotten.'); });
    $('#sp_rec', box).addEventListener('click', async () => {
      const pw = await askPw('Making recovery codes. Any older codes stop working.'); if (!pw) return;
      const r = await secPost('/recovery', { password: pw });
      if (r.error) return toast(r.error);
      await draw();
      $('#sp_codes', box).innerHTML = `<div class="seccodes"><div class="muted" style="margin-bottom:6px;"><b>Shown once.</b> Copy or print them now. Each code works one time.</div><div class="codes">${r.codes.map(c => `<code>${esc(c)}</code>`).join('')}</div>
        <div class="secrow"><button class="btn btn-blue btn-sm" id="sp_copy">Copy all</button></div></div>`;
      $('#sp_copy', box).addEventListener('click', async () => {
        const text = 'Estate Landscapers tool: recovery codes for ' + USER.username + '\n' + r.codes.join('\n');
        try { await navigator.clipboard.writeText(text); toast('Copied'); } catch (e) { const rg = document.createRange(); rg.selectNodeContents($('.codes', box)); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(rg); toast('Selected: copy with Ctrl C'); }
      });
    });
    $('#sp_pw', box).addEventListener('click', async () => {
      const a = $('#sp_new', box).value, b2 = $('#sp_new2', box).value;
      if (!a) return toast('Type a new password');
      if (a !== b2) return toast('The two new passwords do not match');
      const pw = await askPw('Changing your password signs out every other device.'); if (!pw) return;
      const r = await secPost('/password', { current: pw, next: a });
      if (r.error) return toast(r.error);
      draw('Password changed. Other devices have been signed out.');
    });
  };
  await draw();
}

// After the gate, and whenever a recovery code was just used, point at the next step once.
function secNudge() {
  let nudge = false, left = null;
  try { nudge = sessionStorage.getItem('estate-sec-nudge') === '1'; sessionStorage.removeItem('estate-sec-nudge'); left = sessionStorage.getItem('estate-recovery-left'); sessionStorage.removeItem('estate-recovery-left'); } catch (e) {}
  if (left !== null) { secPanel().then(() => toast(`Recovery code used. ${left} left.`)); return; }
  if (nudge) secPanel();
}
