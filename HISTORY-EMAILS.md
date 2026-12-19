# Emails and texts on the lead History (v66)

Every message to a client is written to the lead's History, whether it went or not.

## What writes a History row

| Message | Before v66 | v66 |
|---|---|---|
| Quote email from the quote page (first send, resend, revision) | No row, no open tracking | Email sent row: subject, full message and link, sender, time, open tracking |
| Quote email refused by the mail service | Nothing | FAILED row with the reason; quote not marked sent, lead not moved (as before) |
| Signed-contract email to the client | No row | Row, sent or failed, with open tracking |
| Website enquiry acknowledgement email | No row | Row, sent or failed, with open tracking |
| Email from the lead page (step, chase, check-in) | Row when sent; nothing when refused | Same, plus a FAILED row when refused |
| Close-out email | Row when sent; nothing when refused | Same, plus a FAILED row when refused (lead stays open, as before) |
| Close-out text | Row, sent or failed | Unchanged |
| Estimate access-code email, reminders, 48-hour nudge, ballpark emails | Row, sent or failed | Unchanged |
| Site visit confirmation email and text | Row, sent or failed | Unchanged |
| On-hold check-in email and text | Row, sent or failed | Unchanged |
| Automatic texts (enquiry, estimate invite, quote sent, quote follow-up, signed) | Row when sent or when the provider refused it; nothing when held or no mobile | Same, plus a NOT SENT row (once) when held by trial mode or the daily limit, or when the lead has no mobile |
| Text sent by hand from the lead page | Row when sent; nothing when it did not go | Same, plus a FAILED row |
| WhatsApp from the lead page | Row ("opened WhatsApp, logged") | Unchanged. The tool opens WhatsApp; it cannot know the message was pressed Send |
| Calls and notes | Row | Unchanged |

Not on a lead History by design (they are not to a client): office copy of the quote, "SIGNED" email to the office, sign-in codes, lock alerts, backup alerts, missing-file alerts to the office, test email and test text.

## Bounces
ZeptoMail reports hard and soft bounces to `/api/public/mail-events/<key>`. The full address is in Editor → Settings (admin only).
- Hard bounce: the History row turns to BOUNCED with the reason, a note is added, the office is notified. For a quote email the quote shows EMAIL BOUNCED and the lead goes back to the step it was on with a follow-up due today, unless a later quote email went through or the lead has moved on.
- Soft bounce: shown as "delayed" with the reason and notified. The lead does not move; ZeptoMail may still deliver it.
- Each email carries its History row id as ZeptoMail's `client_reference`. A report without one is matched to the latest email to that address.

## The check
A quote marked sent with no email row in the lead History shows NOT IN LEAD HISTORY on the quote and a red bar above the lead's History, each with a button that adds the row from the quote's sent record.

## Backfill
On the first start of v66 every sent quote that has a lead and no email row gets one, dated at its sent time and marked "opens not tracked" (those emails carried no tracking image). The count is in the server log and in Editor → Settings.
