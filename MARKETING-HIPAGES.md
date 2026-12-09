# hipages cost in the Marketing tab (v61)

Code: `server/utils/hipCost.js`, `POST /api/public/hipages/cost` (same key as the photo sync),
`server/utils/marketing.js`; in the bot, `hipagesbot/costs.py` and the nightly sweep.

- **Cost of a lead** = the credits hipages charged to accept it × the value of a credit
  (default $1.00 ex GST).
- **Cost of a period** = those lead costs + the membership for the days in the period
  (default $754.45 a month ex GST, which is $829.90 inc GST; spread evenly by day).
- Both numbers are in Editor → Settings → Marketing.
- The bot reports every lead it accepts within about 10 minutes, and sent its whole history
  the first time. Leads accepted by hand in hipages are picked up by the 2:30 am sweep; their
  price is the one the bot saw while the lead was open. If it never saw one, 48 credits is
  assumed and the lead is marked "estimated".
- hipages is included in Marketing spend, Cost per lead, Cost per quote, Cost per won job and
  Return on marketing spend, and has its own row in the By channel table. The monthly budget
  bar counts it too.
- All figures are ex GST, like the Google and Meta figures.
