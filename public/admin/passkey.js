// Passkeys in the browser: used by the sign-in page and by "My login" inside the tool.
// A passkey is unlocked by the device (face, fingerprint or screen lock) and only works on
// this site's own address.
const PK = (() => {
  const enc = buf => { let s = ''; new Uint8Array(buf).forEach(b => { s += String.fromCharCode(b); }); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
  const dec = str => { const s = atob(String(str).replace(/-/g, '+').replace(/_/g, '/')); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u.buffer; };
  const supported = () => !!(window.PublicKeyCredential && navigator.credentials && navigator.credentials.create);
  const post = (p, body) => fetch('/api/auth' + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })
    .then(async r => { let j = {}; try { j = await r.json(); } catch (e) {} if (!r.ok && !j.error) j.error = 'Request failed (' + r.status + ')'; return j; });
  const deviceName = () => { const u = navigator.userAgent; return /iPhone/.test(u) ? 'iPhone' : /iPad/.test(u) ? 'iPad' : /Android/.test(u) ? 'Android phone' : /Mac/.test(u) ? 'Mac' : /Windows/.test(u) ? 'Windows PC' : 'This device'; };
  // The person closed the prompt, or the device refused: say so plainly.
  const plain = e => (e && (e.name === 'NotAllowedError' || e.name === 'AbortError')) ? 'Cancelled. Nothing was changed.' : (e && e.name === 'InvalidStateError') ? 'This device already has a passkey for your login.' : (e && e.message) || 'The passkey did not work.';

  async function register(password, name) {
    const o = await post('/passkey/register/options', { password });
    if (o.error) throw new Error(o.error);
    const pk = o.options;
    let cred;
    try {
      cred = await navigator.credentials.create({ publicKey: Object.assign({}, pk, { challenge: dec(pk.challenge), user: Object.assign({}, pk.user, { id: dec(pk.user.id) }),
        excludeCredentials: (pk.excludeCredentials || []).map(c => Object.assign({}, c, { id: dec(c.id) })) }) });
    } catch (e) { throw new Error(plain(e)); }
    const r = cred.response;
    const response = { id: cred.id, rawId: enc(cred.rawId), type: cred.type, authenticatorAttachment: cred.authenticatorAttachment || undefined,
      clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
      response: { clientDataJSON: enc(r.clientDataJSON), attestationObject: enc(r.attestationObject), transports: r.getTransports ? r.getTransports() : undefined } };
    const v = await post('/passkey/register/verify', { ticket: o.ticket, response, name: name || deviceName() });
    if (v.error) throw new Error(v.error);
    return true;
  }
  async function signin(remember) {
    const o = await post('/passkey/login/options');
    if (o.error) throw new Error(o.error);
    const pk = o.options;
    let cred;
    try { cred = await navigator.credentials.get({ publicKey: Object.assign({}, pk, { challenge: dec(pk.challenge), allowCredentials: [] }) }); }
    catch (e) { throw new Error(plain(e)); }
    const r = cred.response;
    const response = { id: cred.id, rawId: enc(cred.rawId), type: cred.type, authenticatorAttachment: cred.authenticatorAttachment || undefined,
      clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
      response: { clientDataJSON: enc(r.clientDataJSON), authenticatorData: enc(r.authenticatorData), signature: enc(r.signature), userHandle: r.userHandle ? enc(r.userHandle) : undefined } };
    const v = await post('/passkey/login/verify', { ticket: o.ticket, response, remember });
    if (v.error) throw new Error(v.error);
    return v;
  }
  return { supported, register, signin, deviceName };
})();
