# Buying predictability

<!-- Read AGENTS.md first. Requirement 12. -->

**Buying predictability (12).** `engines/buying-predictability.ts` is the one
place. Measure = coefficient of variation (population standard deviation of the
gaps between consecutive INVOICED order dates / their mean). Config:
`buyingPredictability.minOrders` (4), `.predictableMaxPct` (25), `.variableMaxPct`
(50); checkConsistency requires 25 < 50. Fewer than 4 invoiced orders (or fewer
than 2 distinct-day gaps) = NO label, never a guess. Direct customers only. It is
a derived cache (`customers.cycle_predictability`, `cycle_variation_pct`) written
by `recomputeBuyingCycle` and the nightly `recomputeAllBuyingCycles` from
`invoicedOrderInstants` (the same invoiced definition as conversion), never typed.
It rides the handset wire as OPTIONAL `cyclePredictability` / `cycleVariationPct`
(old apps ignore them). The cache is rebuilt when an order changes and nightly:
an invoice raised later moves it at the next rebuild.
