# Earlier versions of a quote (v59)

- Every revision keeps its own client link for good.
- A link turns into an "earlier version" only once a newer revision has reached the client
  (sent, opened or signed). While the newer revision is still a draft, the client's link is
  unchanged and can still be signed.
- An earlier version opens read-only: a banner at the top links to the current quote, there is
  no accept button, and the server refuses a signature on it.
- Staff: the quote page lists every version. Tap a number to open it in the tool, or
  "as client" to see exactly what the client sees on that link.

## v65
Client surcharge or discount per deliverable and per quote, hidden from the client, admin only, separate profit lines, below-cost flag and send confirmation. See CLIENT-ADJUSTMENTS.md.

## v66
Every quote email is on the lead History with open tracking; failed and bounced sends show as failed with the reason; ZeptoMail bounce reports; check for sent quotes missing from History; one-off backfill. See HISTORY-EMAILS.md.

## v67
Client quote page rebuilt: full-width compare table on wide screens, swipe cards on phones, all package totals visible at once. See QUOTE-PAGE-V67.md.

## v68
Quote page: a tick ("I have read the full content of this quote, including the site-specific notes") above every Accept button, required before Accept and saved with the signing acknowledgements; quote number beside the title; member badge on the second row.
