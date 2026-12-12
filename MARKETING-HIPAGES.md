# hipages cost in the Marketing tab (v61)

Code: `server/utils/hipCost.js`, `POST /api/public/hipages/cost` (same key as the photo sync),
`server/utils/marketing.js`; in the bot, `hipagesbot/costs.py` and the nightly sweep.

- **hipages costs the membership and nothing else**: $823.90 inc GST a month ($749.00 ex GST),
  which includes **980 credits**. Spread evenly by day. (Corrected 12 Dec 2026: v61 had added
  credits on top of the membership.)
- **Value of a credit** = membership ÷ credits included, about $0.76 ex GST. A lead's cost is its
  credits at that value, which is its share of the membership. Credits not used in the period show
  as "unused", so the list adds up to the membership.
- A calendar month that uses more than 980 credits is flagged in the tile but not costed, since
  hipages only charges more if top-up credits are bought.
- Both numbers are in Editor → Settings → Marketing.
- The bot reports every lead it accepts within about 10 minutes, and sent its whole history
  the first time. Leads accepted by hand in hipages are picked up by the 2:30 am sweep; their
  price is the one the bot saw while the lead was open. If it never saw one, 48 credits is
  assumed and the lead is marked "estimated".
- hipages is included in Marketing spend, Cost per lead, Cost per quote, Cost per won job and
  Return on marketing spend, and has its own row in the By channel table. The monthly budget
  bar counts it too.
- All figures are ex GST, like the Google and Meta figures.
