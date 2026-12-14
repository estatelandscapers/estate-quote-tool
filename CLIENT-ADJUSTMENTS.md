# Client surcharge or discount (v65)

A percentage added to, or taken off, a quote for one client.

- **Where**: quote editor, card "Client surcharge or discount", directly above Site surcharges.
- **How**: type a percentage against any deliverable (+50 = 50% more, -10 = 10% off) and/or one for the whole quote. Both can apply together; they compound (+50% then -10% = x1.35).
- **Client view**: nothing is shown as a surcharge or discount. The rate and price the client sees are simply the adjusted ones. Site surcharges are worked out on the adjusted prices.
- **Who**: admin only. Estimators see the percentages that are applied but cannot change them and see no cost.
- **Profit**: the cost panel shows sell before adjustments, client surcharges, client discounts and the net effect as separate figures. Cost never changes.
- **Below cost**: if a discount takes a deliverable (or the whole quote) below our cost, it is flagged red as soon as it is entered, and again on the send screen, where a box must be ticked before it will send. A confirmed below-cost send is written to the audit log (`sent-below-cost`).
- **Limits**: -95% to +500%. A signed quote cannot be changed; make a revision. A revision keeps the adjustments; a copy to another job starts with none on its lines.
- **Data**: `quote_items.client_adj_pct`, `quotes.client_adj_pct`; `PUT /api/quotes/:id/client-adjust`.
