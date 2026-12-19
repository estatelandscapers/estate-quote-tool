# Client quote page layout (v67)

The client quote page (`/q/<token>`) now uses the full screen and shows every package's price at once.

- **Wide screens (1000 px and up):** a header card (logo, title, client, site address, badges including ABN, company address; quote number, validity and the site drawing on the right), a slim selection bar with the total and Accept, and a compare table. Each deliverable is a row with Essential, Premium and Luxe side by side. A deliverable that is the same in every package shows its price once. Full scope is always shown. Quantities show only on remeasurable items. Totals for all three packages sit under the table.
- **Phones and narrow screens:** swipe cards. "Your selection" comes first when the office has set a mixed selection; otherwise the quote's default package comes first. Scope sits behind "Show full scope" per item. The six commitments are tiles that open on tap.
- **Mixed selection set by the office:** packages are shown for comparison only, with no Choose buttons; the client accepts the selection, as before. The "How to read this quote" box is hidden once a selection is made.
- **Unchanged:** signing flow, tracking events (`package_select`, `accept_open`, section and line dwell), sample, earlier-version, accepted and expired states, watermark and view-only protection, trust bar, Value / Precision / Integrity strip, payment schedule.
- Nothing is rebuilt when a package is chosen; only the highlight, totals and button wording change.
