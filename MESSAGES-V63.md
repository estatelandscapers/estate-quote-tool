# v63: late enquiries, the barely-started estimate reminder, close-out texts

## Enquiries after 4 pm

`todoDay()` in `server/utils/refs.js`. A new enquiry is listed for follow-up:

- before 4 pm, Monday to Saturday: today
- from 4 pm, or any time on Sunday: the next working day (Monday to Saturday)

Used by every door an enquiry comes through (website form, online estimator, Google and Meta
lead forms, hipages and other emailed leads) and by a repeat enquiry added to an existing card.
The phone notification still goes at once. Sydney time.

## Estimate reminder: barely started

`nudgeState` / `sendNudge` / `runNudges` in `server/utils/estimator.js`.

- Who: invited to the online estimator, not finished, **25% or less** of the questions answered
  (never opened counts as 0%), enquiry still open and not on hold.
- When: **48 hours** after they first opened the estimator; if they never opened it, 48 hours
  after the invitation (the enquiry). Sent between 9 am and 6 pm Sydney. Once only.
- What: one email (template `estnudge` in `server/utils/leadTemplates.js`) and one text
  ("Estimate reminder: barely started" in Editor → Settings → Text messages, where it is also
  switched on or off and the 2 days can be changed). Both carry the estimator link and, while
  it is still valid, the client's code.
- Clients past 25% keep the existing "Estimate reminder" text. Nobody gets both.
- Only for enquiries from the day v63 went in.
- Lead page → Online estimator → "48-hour reminder" shows scheduled / due / sent / not needed
  with the reason, the exact message, and "Send it now". Sent messages are in the lead history.

## Close-out text

- Six wordings, one per close reason, in Editor → Settings → Text messages (no on/off switch:
  they are only ever sent from the close screen).
- The close screen shows the text for the chosen reason, ticked by default, editable for that
  lead. Unticked, or no mobile on the lead, nothing is texted. The enquiry closes either way,
  and a text that fails is reported and written on the lead.
