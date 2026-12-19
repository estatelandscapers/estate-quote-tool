// Site-wide protections that sit in front of every request. See SECURITY.md.
const crypto = require('node:crypto');

// Browser instructions sent with every page and API answer.
//   · the tool can only be framed by itself (stops click-jacking)
//   · scripts, styles, fonts and connections are limited to this site plus the few outside
//     services it really uses (Google Fonts; OneDrive for direct photo uploads)
//   · browsers are told to use HTTPS only for the next year
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob: https:",
  "connect-src 'self' https://graph.microsoft.com https://*.sharepoint.com https://*.1drv.com https://*.onedrive.com https://*.live.net",
  "frame-src 'self' blob:",
  "worker-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ');
function headers(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), payment=(), usb=(), interest-cohort=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', CSP);
  if (req.secure || req.get('x-forwarded-proto') === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.removeHeader('X-Powered-By');
  next();
}

// A signed-in browser must be acting from the tool's own pages. Stops another website
// from making a staff member's browser change things here behind their back.
// Public forms (the website posts to those) and machine links carry their own checks.
function sameOrigin(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const p = req.path;
  if (!p.startsWith('/api/') || p.startsWith('/api/public/') || p.startsWith('/api/service/')) return next();
  const origin = req.get('origin'), site = req.get('sec-fetch-site');
  if (origin) {
    let host = ''; try { host = new URL(origin).host; } catch (e) {}
    if (host !== req.get('host')) return res.status(403).json({ error: 'Request refused: it did not come from the tool.' });
  } else if (site && site === 'cross-site') return res.status(403).json({ error: 'Request refused: it did not come from the tool.' });
  next();
}

// What goes in the request log: never a key, a code, or a whole client link.
function redact(url) {
  return String(url || '')
    .replace(/([?&](?:key|token|code|k|t|sig|password)=)[^&]*/gi, '$1***')
    .replace(/(\/(?:q|api\/public\/quote|api\/public\/estimate\/s|api\/public\/mail-events)\/)([A-Za-z0-9_-]{4})[A-Za-z0-9_-]{8,}/g, '$1$2***');
}

// Backup, restore and maintenance: a signed-in admin, or the BACKUP_KEY sent as a header
// (never in the address, where it ends up in logs and browser history). No key set = no
// key access at all.
function backupAllowed(req) {
  try { const u = require('./auth').getUser(req); if (u && u.role === 'admin' && !u.mustChange && !u.needsEmail) return true; } catch (e) {}
  const want = (process.env.BACKUP_KEY || '').trim(), given = String(req.get('x-backup-key') || '').trim();
  if (want.length < 16 || !given) return false;
  const a = Buffer.from(given), b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
module.exports = { headers, sameOrigin, redact, backupAllowed, CSP };
