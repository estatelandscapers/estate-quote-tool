const express = require('express');
const path = require('node:path');

const app = express();

// Railway terminates HTTPS at its edge and forwards the request to this app as plain
// HTTP, adding X-Forwarded-Proto: https. Without trusting that header, req.protocol is
// 'http' — so every quote link the tool emailed to clients was http://, and clients opened
// their quote and signed their contract on a page Chrome marks "Not secure".
app.set('trust proxy', 1);

// Anyone arriving over plain HTTP — including every http:// link already sitting in
// clients' inboxes — is sent to the HTTPS address. Only fires when the proxy explicitly
// says the visit was http, so local development and Railway health checks are unaffected.
app.use((req, res, next) => {
  if (req.get('x-forwarded-proto') === 'http') {
    return res.redirect(301, 'https://' + req.get('host') + req.originalUrl);
  }
  next();
});
const SEC = require('./utils/security');
app.disable('x-powered-by');
app.use(SEC.headers);
app.use(SEC.sameOrigin);
app.use(express.json({ limit: '15mb', verify: (req, res, buf) => { if (req.originalUrl.startsWith('/api/public/marketing/')) req.rawBody = buf; } })); // large limit so base64 site-plan drawings upload cleanly

// simple request logger (helps a developer see traffic in dev; swap for pino/morgan later)
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    console.log(`${req.method} ${SEC.redact(req.originalUrl)} -> ${res.statusCode} (${Date.now() - start}ms)`);
  });
  next();
});

// auth: sessions required for all admin APIs (public quote links + login + backup stay open)
const { requireAuth } = require('./utils/auth');
app.use(requireAuth);
app.use('/api/auth', require('./routes/auth'));
app.use('/api/leads', require('./routes/leads'));
app.use('/api/materials', require('./routes/materials'));
app.use('/api/selections', require('./routes/selections'));
app.use('/api/vendors', require('./routes/vendors'));
app.use('/api/recipes', require('./routes/recipes'));
app.use('/api/jobs', require('./routes/jobs'));
app.use('/api/price-list', require('./routes/priceList'));
app.use('/api/quotes', require('./routes/quotes'));
app.use('/api/checklist', require('./routes/checklist'));
app.use('/api/settings', require('./routes/settings'));
app.use('/api/public/quote', require('./routes/publicQuote'));
app.use('/api/public/estimate', require('./routes/publicEstimate')); // website online estimator
app.use('/api/public', require('./routes/publicEnquiry')); // website enquiry form
app.use('/api/dashboard', require('./routes/dashboard'));
app.use('/api/marketing', require('./routes/marketing'));
app.use('/api/search', require('./routes/search'));
app.use('/api/sms', require('./routes/sms'));
app.use('/api/holds', require('./routes/holds'));                   // on hold until a date                       // text messages: settings, test, log                 // universal search (read-only)
app.use('/api/timeline', require('./routes/timeline'));            // works timeline (admin)          // Meta / Google Ads performance (admin)
// v66: ZeptoMail reports bounces here. The key in the address is the only way in; it is shown to admins in Editor → Settings.
app.post('/api/public/mail-events/:key', (req, res) => {
  const ML = require('./utils/mailLog'); const crypto = require('crypto');
  const a = Buffer.from(String(req.params.key || '')), b = Buffer.from(ML.hookKey());
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(404).json({ error: 'not found' });
  let out = {}; try { out = ML.handleHook(req.body || {}); } catch (e) { console.error('[mail] hook:', e.message); }
  res.json({ ok: true, ...out });
});
app.use('/api/public/hipages', require('./routes/publicHipages'));     // hipages bot pushes job photos (key-guarded)
app.use('/api/public/marketing', require('./routes/publicMarketing')); // Google Ads script push + Meta webhooks (key-guarded)
app.use('/api/budgets', require('./routes/budgets'));                 // job budgets and the release gate (BUDGETS.md)
app.use('/api/purchase-orders', require('./routes/purchaseOrders').router);
app.use('/api/inventory', require('./routes/inventory'));               // equipment register + photo-on-use log
// Machine-to-machine API for the Site Management Tool (keyed, no session).
app.use('/api/service', require('./routes/service'));
console.log(process.env.SERVICE_API_KEY
  ? '[service] API enabled at /api/service (Bearer key)'
  : '[service] API present but disabled — set SERVICE_API_KEY to enable');

app.use('/assets', express.static(path.join(__dirname, '..', 'public', 'assets')));
app.use('/admin', express.static(path.join(__dirname, '..', 'public', 'admin')));
// The service worker is served from the site root so its scope covers the whole tool
// (a worker's scope cannot exceed the path it is served from). Cache-Control: no-cache
// matters: browsers re-check this file on every load, and a cached worker would pin
// the app to an old version — the opposite of what the worker is for.
app.get('/sw.js', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Service-Worker-Allowed', '/');
  res.sendFile(path.join(__dirname, '..', 'public', 'admin', 'sw.js'));
});

app.use('/q/static', express.static(path.join(__dirname, '..', 'public', 'quote')));
app.get('/q/:token', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'quote', 'index.html'));
});

app.get('/', (req, res) => res.redirect('/admin'));


// Nightly backup pull (used by the Synology scheduled task). Protect with BACKUP_KEY env var.
const path2 = require('node:path');
app.get('/api/backup', (req, res) => {
  if (!SEC.backupAllowed(req)) return res.status(403).send('forbidden');
  const fsb = require('node:fs');
  const dbPath = process.env.DB_PATH || path2.join(process.env.DATA_DIR || path2.join(__dirname,'..','data'),'estate.db');
  // Copying estate.db on its own can miss anything still sitting in the -wal file.
  // VACUUM INTO writes a consistent, self-contained point-in-time snapshot instead.
  const snap = path2.join(require('node:os').tmpdir(), `estate-snap-${Date.now()}.db`);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  try {
    const { db: liveDb } = require('./db');
    liveDb.exec(`VACUUM INTO '${snap.replace(/'/g, "''")}'`);
    res.download(snap, `estate-backup-${stamp}.db`, err => {
      fsb.unlink(snap, () => {});
      if (err) console.error('[backup] send failed:', err.message);
      else console.log(`[backup] snapshot sent (${stamp})`);
    });
  } catch (e) {
    console.error('[backup] snapshot failed, falling back to raw file:', e.message);
    res.download(dbPath, `estate-backup-${stamp}.db`);
  }
});

// One-off cleanup: drop site plan copies that are duplicated from the quote, then
// VACUUM to actually give the space back. Safe to run any time.
async function runCompact(req, res) {
  if (!SEC.backupAllowed(req)) return res.status(403).json({ error: 'forbidden' });
  const { db: liveDb } = require('./db');
  const fsc = require('node:fs');
  const dbPath = process.env.DB_PATH || path2.join(process.env.DATA_DIR || path2.join(__dirname, '..', 'data'), 'estate.db');
  const before = (() => { try { return fsc.statSync(dbPath).size; } catch (e) { return 0; } })();
  let freedRows = 0;
  try {
    // A PO whose photo is byte-identical to its quote's is pure duplication.
    const dupes = liveDb.prepare(`SELECT po.id FROM purchase_orders po JOIN quotes q ON q.id=po.quote_id
      WHERE po.siteplan_data IS NOT NULL AND po.siteplan_data = q.siteplan_data`).all();
    const clr = liveDb.prepare('UPDATE purchase_orders SET siteplan_data=NULL, siteplan_mime=NULL WHERE id=?');
    dupes.forEach(r => { clr.run(r.id); freedRows++; });
  } catch (e) { console.error('[compact]', e.message); }
  // Compress every image already stored, then reclaim the space.
  let img = null;
  try { img = await require('./utils/images').compressExisting({ db: liveDb }); }
  catch (e) { console.error('[compact] image pass failed:', e.message); }
  try { liveDb.exec('VACUUM'); } catch (e) { console.error('[compact] vacuum', e.message); }
  const after = (() => { try { return fsc.statSync(dbPath).size; } catch (e) { return 0; } })();
  console.log(`[compact] cleared ${freedRows} duplicate site plan(s); ${Math.round(before / 1048576)}MB -> ${Math.round(after / 1048576)}MB`);
  res.json({ ok: true, duplicatesCleared: freedRows,
    imagesCompressed: img ? img.rows - img.skipped : 0,
    imageSavingMB: img ? img.savedMB : 0,
    beforeMB: Math.round(before / 104857.6) / 10, afterMB: Math.round(after / 104857.6) / 10 });
}
// Both verbs: POST from the app, GET so it can be run from a browser address bar.
app.post('/api/maintenance/compact', runCompact);
app.get('/api/maintenance/compact', runCompact);

// Lightweight check for the backup script: confirms the key works and reports size,
// so a scheduled task can verify without downloading the whole database.
// Run a backup right now, and check the OneDrive connection. Both are key-protected the
// same way as /api/backup so they can be used before any admin login exists on a new deploy.
app.get('/api/backup/onedrive/test', async (req, res) => {
  if (!SEC.backupAllowed(req)) return res.status(403).json({ error: 'forbidden' });
  try {
    const od = require('./utils/onedrive');
    const bk = require('./utils/backupOneDrive');
    const conn = await od.selfTest();
    const hint = !conn.ok
      ? (conn.configured === false
          ? 'OneDrive credentials are not set on this service. Add GRAPH_TENANT_ID, GRAPH_CLIENT_ID, GRAPH_CLIENT_SECRET and ONEDRIVE_USER in Railway.'
          : 'Credentials are set but Graph rejected them — check the client secret has not expired and that Files.ReadWrite.All is granted with admin consent.')
      : (bk.enabled() ? undefined : 'Connection works. The daily job is still off — set ONEDRIVE_BACKUP=1 in Railway to turn it on.');
    res.json({ connection: conn, scheduleOn: bk.enabled(), folder: bk.FOLDER, hint });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
// Both GET and POST. POST is the correct verb for something that acts rather than reads,
// but a browser address bar can only send GET — and a backup you can trigger from a
// bookmark is a backup that actually gets tested. Key-protected, and it only ever creates
// a file, so the practical risk of the looser verb is small.
const runOneDriveBackup = async (req, res) => {
  if (!SEC.backupAllowed(req)) return res.status(403).json({ error: 'forbidden' });
  try { res.json(await require('./utils/backupOneDrive').runBackup(req.method === 'GET' ? 'manual-browser' : 'manual')); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
};
app.get('/api/backup/onedrive/run', runOneDriveBackup);
// Archive the running source to OneDrive on demand (same key as backups).
const runReleaseArchive = async (req, res) => {
  if (!SEC.backupAllowed(req)) return res.status(403).json({ error: 'forbidden' });
  try {
    // ?force=1 re-archives the current version even if it was uploaded before.
    if (req.query.force === '1') require('./db').settingSet2('last_release_archived', '');
    res.json(await require('./utils/releaseArchive').maybeArchive('manual'));
  } catch (e) { res.status(500).json({ error: e.message }); }
};
app.get('/api/backup/release/run', runReleaseArchive);
app.post('/api/backup/release/run', runReleaseArchive);
app.post('/api/backup/onedrive/run', runOneDriveBackup);

// ---- push notifications (team devices) ----
const PUSH = require('./utils/push');
const requireUser = (req, res) => { if (!req.user) { res.status(401).json({ error: 'login' }); return false; } return true; };
app.get('/api/push/vapid', (req, res) => { if (!requireUser(req, res)) return; res.json({ key: PUSH.keys().pub, devices: PUSH.count() }); });
app.post('/api/push/subscribe', (req, res) => {
  if (!requireUser(req, res)) return;
  try { PUSH.subscribe(req.user.username || req.user.name, req.body && req.body.subscription, req.get('user-agent')); res.json({ ok: true, devices: PUSH.count() }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/push/unsubscribe', (req, res) => { if (!requireUser(req, res)) return; PUSH.unsubscribe(req.body && req.body.endpoint); res.json({ ok: true }); });
app.post('/api/push/test', async (req, res) => {
  if (!requireUser(req, res)) return;
  res.json(await PUSH.notify({ title: 'Estate Landscapers', body: 'Test notification — new leads will arrive like this.', url: '/admin/', tag: 'test' }));
});

app.get('/api/backup/status', (req, res) => {
  if (!SEC.backupAllowed(req)) return res.status(403).json({ error: 'forbidden' });
  const fsb = require('node:fs');
  const dbPath = process.env.DB_PATH || path2.join(process.env.DATA_DIR || path2.join(__dirname,'..','data'),'estate.db');
  let size = null; try { size = fsb.statSync(dbPath).size; } catch (e) {}
  const { db: liveDb } = require('./db');
  const counts = {};
  ['quotes', 'quote_items', 'price_items', 'materials', 'vendors', 'leads'].forEach(t => {
    try { counts[t] = liveDb.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c; } catch (e) { counts[t] = null; }
  });
  // Where the space is actually going. Site plan photos are stored as base64 text
  // inside the database, so a handful of phone photos dwarfs everything else.
  const space = {};
  try {
    space.sitePlanBytes = liveDb.prepare("SELECT COALESCE(SUM(LENGTH(siteplan_data)),0) s FROM quotes").get().s;
    space.sitePlanCount = liveDb.prepare('SELECT COUNT(*) c FROM quotes WHERE siteplan_data IS NOT NULL').get().c;
    space.poSitePlanBytes = liveDb.prepare("SELECT COALESCE(SUM(LENGTH(siteplan_data)),0) s FROM purchase_orders").get().s;
    space.signatureBytes = liveDb.prepare("SELECT COALESCE(SUM(LENGTH(signed_sig)),0) s FROM quotes").get().s;
    space.eventRows = liveDb.prepare('SELECT COUNT(*) c FROM quote_events').get().c;
  } catch (e) {}
  res.json({ ok: true, dbBytes: size, at: new Date().toISOString(), counts, space });
});

// Simple restore page + upload. Protected by the same key. Lets you re-load a
// downloaded estate-backup.db after moving to a persistent volume, WITHOUT
// re-entering anything. The uploaded file replaces the live DB; the app then
// re-runs migrations on next boot so old data gains any new columns.
const fs2 = require('node:fs');
app.get('/api/restore', (req, res) => {
  if (!SEC.backupAllowed(req)) return res.status(403).send('Sign in to the tool as the admin first, then open this page again.');
  res.type('html').send(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
  <body style="font-family:system-ui;max-width:520px;margin:40px auto;padding:0 16px;color:#111">
  <h2 style="color:#1E5BFF">Restore data</h2>
  <p>Upload your saved <b>estate-backup.db</b> file to load your data back in. This replaces the current database.</p>
  <form method="post" action="/api/restore" enctype="multipart/form-data">
    <input type="file" name="f" accept=".db" required style="margin:12px 0">
    <br><button style="background:#1E5BFF;color:#fff;border:0;border-radius:8px;padding:10px 18px;font-weight:700;cursor:pointer">Restore</button>
  </form>
  <p style="color:#888;font-size:13px">After it says success, restart the app in Railway (Deployments → Redeploy) so it loads the restored data.</p></body>`);
});
app.post('/api/restore', express.raw({ type: () => true, limit: '80mb' }), (req, res) => {
  if (!SEC.backupAllowed(req)) return res.status(403).send('forbidden');
  try {
    const buf = req.body;
    // extract the file bytes out of the multipart body (single-file, minimal parser)
    const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
    const marker = Buffer.from('\r\n\r\n');
    const start = raw.indexOf(marker);
    let fileData = start >= 0 ? raw.slice(start + marker.length) : raw;
    // strip trailing multipart boundary line
    const tail = fileData.lastIndexOf(Buffer.from('\r\n------'));
    if (tail >= 0) fileData = fileData.slice(0, tail);
    if (fileData.length < 100 || fileData.slice(0, 16).toString().indexOf('SQLite') !== 0) {
      return res.status(400).send('That does not look like a valid estate-backup.db file.');
    }
    const dbPath = process.env.DB_PATH || path2.join(process.env.DATA_DIR || path2.join(__dirname, '..', 'data'), 'estate.db');
    // clear WAL side-files then write the restored DB
    ['', '-wal', '-shm'].forEach(s => { try { fs2.unlinkSync(dbPath + s); } catch {} });
    fs2.writeFileSync(dbPath, fileData);
    res.type('html').send('<body style="font-family:system-ui;max-width:520px;margin:40px auto;padding:0 16px"><h2 style="color:#2E7D46">Restored ✓</h2><p>Your data has been loaded. Now go to Railway → Deployments → <b>Redeploy</b> so the app restarts with your data.</p></body>');
  } catch (e) {
    console.error('restore failed', e);
    res.status(500).send('Restore failed: ' + e.message);
  }
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

const PORT = process.env.PORT || 3000;
// Watch the enquiry mailbox, if one is configured.
try { require('./utils/mailIngest').startPolling(); } catch (e) { console.error('[mail] not started:', e.message); }
try { require('./utils/mailIngest').startZoho(); } catch (e) { console.error('[mail] Zoho not started:', e.message); }

try { require('./utils/estimator').seedDefaults(); } catch (e) { console.error('[estimator] defaults:', e.message); }
try { require('./utils/estimator').startScheduler(); } catch (e) { console.error('[estimator] scheduler:', e.message); }
app.listen(PORT, () => {
  console.log(`Estate Landscapers quote tool running on http://localhost:${PORT}`);
  console.log(`  Admin:  http://localhost:${PORT}/admin`);
  console.log(`  Public quotes: http://localhost:${PORT}/q/<token>`);
  // Dormant unless ONEDRIVE_BACKUP=1, so deploying this cannot change behaviour by itself.
  try { require('./utils/backupOneDrive').start(); } catch (e) { console.error('[backup] scheduler failed to start:', e.message); }
  // Each deploy archives its own source zip to OneDrive (version + ISO date).
  try { require('./utils/linkAnalytics').start(); } catch (e) { console.error('[links] failed to start:', e.message); }
  try { require('./utils/releaseArchive').start(); } catch (e) { console.error('[release] failed to start:', e.message); }
  try { require('./utils/marketing').start(); } catch (e) { console.error('[marketing] failed to start:', e.message); }
  try { require('./utils/contractValue').backfill(); } catch (e) { console.error('[contract] backfill failed:', e.message); }
  try { require('./utils/holds').start(); } catch (e) { console.error('[hold] failed to start:', e.message); }
  try { require('./utils/budget').start(); } catch (e) { console.error('[budget] failed to start:', e.message); }
try { const LF = require('./utils/leadFiles'); LF.numberAll(); LF.startEnq(); } catch (e) { console.error('[enq] not started:', e.message); }
try { require('./utils/visits').start(); } catch (e) { console.error('[visits] not started:', e.message); }
  try { require('./utils/sms').start(); } catch (e) { console.error('[sms] failed to start:', e.message); }
  try { require('./utils/mailLog').backfillOnce(); } catch (e) { console.error('[history] backfill failed:', e.message); }
  try { require('./utils/timeline').start(); } catch (e) { console.error('[timeline] failed to start:', e.message); }
});
