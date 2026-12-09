# Repeat enquiries: one client, one card (v61)

Code: `server/utils/leadDedupe.js`, called wherever an enquiry arrives (website form, online
estimator, Google lead forms, Meta lead ads, hipages and other emailed leads, the Zoho Leads folder).

## When is it the same enquiry?

All three must hold:

1. The first name **or** the last name matches.
2. The address matches. Street number and street name when both enquiries have a street
   address; otherwise the suburb or postcode. An enquiry with no location at all cannot be
   shown to be a different place, so it matches on 1 and 3.
3. The email **or** the phone matches (phone compared on its last nine digits, so 0412…,
   +61 412… and 61412… are the same number).

A client with two properties therefore keeps two cards.

## What happens

| The earlier enquiry is… | Result |
|---|---|
| open | The new message is added to its notes and history. Follow-up is set to today, the card shows "↻ Enquired again", and a notification is sent. No second card, same ENQ reference. |
| closed (lost) in the last 90 days | Reopened to the step it had reached, then as above. |
| closed more than 90 days ago, or won | A fresh enquiry is created, with a history note pointing at the earlier one. |

- Gaps are filled (a phone, email or street address the card did not have); nothing the team
  typed is overwritten.
- The client still gets the usual acknowledgement. The estimator invitation is not sent twice.
- The channel stays the one the client first came through. Each repeat is recorded in
  `lead_repeats` with the source it came from.
- A repeat through hipages still costs its credits; the cost shows in the Marketing tab.
- Leads typed in by the team are not checked, and duplicates already on the board were left alone.
