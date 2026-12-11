# Job budgets and release to site (v62)

Code: `server/utils/budget.js`, `server/routes/budgets.js`, the gate in `server/routes/purchaseOrders.js`,
`release` / `siteBudget` / `PUT /jobs/:id/site` in `server/routes/service.js`, `budgetDialog` in
`public/admin/app.js`. The Site Management Tool's half is its `server/utils/jobSync.js`.

## The flow

1. **Signed.** A budget is drafted from that quote's own costing (the signed package, with the
   client's choices and any locked selections): materials, plant, labour, subcontractors, delivery,
   site overheads. Each is the costed figure **less the target saving (10%)**. Crew days are the
   costed hours less 10%, in half days. The office gets a notification, and the Site Management
   Tool makes the job's site, on hold.
2. **Not released.** Until an admin approves, the job shows "Not released": its purchase order
   cannot be printed for site or a supplier, and its site cannot be opened.
3. **Approve.** In Projects → Budget an admin adjusts any amount or the crew days, sets the
   **start date** (required) and approves. The budget locks. "Reopen to change" unlocks it and
   un-releases the job (a site that is already live stays live).
4. **Start date.** The site opens by itself that morning.

Applies to quotes signed from the day v62 went in (`budget_required_from`). Older jobs are not
held; a budget can still be added to any of them from Projects.

## Two copies

- **Office copy** (admin only): costed, budget, saving, contract value, margin as costed and at budget, scope with cost.
- **Site copy** (anyone signed in; also what the site tool receives): start date, crew size, crew
  days, subcontractor days, scope with quantities and days per item, notes. No price anywhere,
  including prices written inside an item's description.

## Small jobs

A job of **2 crew days or less** (crew + subcontractor days) is a small job: the site runs the daily
steps only, with no weekly safety or environmental inspection and no toolbox talk. The admin can
set "Short" or "Full" by hand when approving.

## Alarms

- Board and Projects show a red "not ready for site" box listing: signed jobs with no approved
  budget; and released jobs starting within 2 days (or already started) whose site does not exist,
  has no supervisor, or is not live.
- One phone notification each morning at 8 am Sydney while anything is listed, and one the moment a
  quote is signed.

## Settings

`budget_saving_pct` (default 10), `budget_required_from` (set once, at first start).

## Not in this stage

Actual labour hours and supplier invoices against the budget, variations, and a close-out report
(stages 2 and 3). The Projects register already compares the quote with the purchase-order plan
(forecast, committed, cost to date) for jobs whose Selections are locked.
