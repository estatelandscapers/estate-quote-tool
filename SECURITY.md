# Security (v60)

What protects the tool and the client data in it. Code: `server/utils/auth.js`,
`server/utils/security.js`, `server/routes/auth.js`, `public/admin/security.js`,
`public/admin/passkey.js`, `public/admin/login.html`.

## Signing in

- **Password + code.** A correct password on a device the tool has not seen is followed by a
  6-digit code, emailed to the address on the login (10 minutes, one use). "Text me the code
  instead" sends a new code to the login's mobile. Ticking "Trust this device" skips the code
  on that device for 30 days.
- **Passkey.** Face, fingerprint or screen lock. Signs in on its own, with no password or code.
  Added per device under the account menu → My login.
- **Recovery codes.** Ten one-time codes, made under My login and shown once. Each can stand
  in for the 6-digit code.
- **Lockout.** 5 wrong tries on one login inside 15 minutes locks it for 15 minutes; the admin
  is emailed and notified. 30 wrong tries from one internet address blocks that address for
  15 minutes. A passkey still works while a login is locked. The admin can unlock in Setup.
- **Passwords.** At least 10 characters. Stored with scrypt (salted, slow); old-style hashes
  are upgraded at the owner's next sign-in. A password set by the admin for someone else is
  temporary and must be replaced at first sign-in. Changing a password signs out every other
  device.
- **First use after v60.** A login on a starter password, or with no email, sees one screen
  ("Finish securing your login") and nothing else until it is done.
- Changing the email, mobile, password, passkeys or recovery codes asks for the current
  password again.
- Every sign-in, refusal and change is recorded (Setup → Logins → Sign-in activity, 180 days).

## Lost phone or locked out

- Someone else: Setup → Logins → **Reset sign-in** (removes their passkeys, trusted devices
  and recovery codes, signs them out everywhere), and **Reset password** if needed.
- The admin: use a recovery code. With none left, a second admin login can reset it.

## Around every request

- Sessions and trusted-device tokens are stored hashed: a backup file cannot be used to sign in.
- Cookies are HttpOnly, SameSite=Lax and HTTPS-only.
- Security headers on every response: content security policy, HSTS, no framing by other
  sites, no content-type sniffing, limited referrer.
- Staff actions must come from the tool's own pages (origin check). Public forms and the
  machine links (hipages bot, Site Management Tool, ads) keep their own keys and limits.
- The request log never records keys, codes or whole client-link tokens.

## Backup and restore

Signed-in admin only (Setup → Backup), or the `BACKUP_KEY` sent as the header
`x-backup-key` (at least 16 characters). A key in the web address is refused. With no
`BACKUP_KEY` set there is no key access at all.

    curl -H "x-backup-key: $BACKUP_KEY" https://quotes.estatelandscapers.com.au/api/backup -o estate.db

## Texts

No more than `sms_daily_cap` texts (default 150) in any 24 hours; the rest are held and
listed. Sign-in codes are exempt. Change it in Editor → Settings → Text messages.

## Known gaps

- The spreadsheet import library (`xlsx`) has known weaknesses with no fix published on npm.
  It only reads files an admin uploads on the Costs page.
- The content security policy still allows inline scripts, because the pages use them.
- Client data is not encrypted inside the database file; protection is by access to
  Railway, GitHub and the OneDrive account. Turn on two-step sign-in on all three.
