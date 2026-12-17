# HQ → Cost calculator

The owner's what-if on a product's recipe, packing and selling price (PRD "Mahek ONE — Cost Calculator", 14 Dec 2026). Desk at `/hq/cost-calculator`, section key `costing`, module `founder.cost-calculator`. Canvas: https://claude.ai/artifact/MeZaGN9R4zJ7FH6xifU5a2

**Owner-only means HQ admin.** `founderAccess` leaves `costing` out of `allowed` unless the person's HQ level is `admin`, whatever modules they hold — "no module rows means the whole app" would otherwise open it to every delegate. Every service entry point calls `requireSection("costing")`, so the actions refuse before reading a cost.

**Read-only on the ERP; the one write is a version.** `cost_calculations` (the group, one product) and `cost_calculation_versions` (0432). A version is inserted, never updated; the group row is locked `for update` while the next number is taken. The snapshot stores every input (ERP and simulated side, the rates' purchase dates) and the SERVER's outputs from `calculate()` — never the browser's.

**A product is a formulation; its recipe is per batch, not percent.** `erp_recipes.qty_per_batch` in the raw material's unit. Kg → litres by the Raw Material master's density; Unit lines add cost, no litres. BOM ₹/L = Σ cost ÷ Σ litres (`lib/engines/cost-calculator.ts`). No yield/loss is applied: the ERP has none.

**Rates.** Latest `erp_purchases` row with `rate_paise > 0` per item id, by purchase date then PR number; litre rate through `purchaseFigures` (Kg: rate × purchase density). The bill rate, not the landed rate. Container = the SKU's `erp_product_packing.can_use_material_id`, latest purchase per piece (cap and label are part of it). Outer box per container = `box_rate_paise × empty_boxes_required ÷ cans_per_box`, rounded to paise.

**SKUs** are active `products` under the formulation directly or via its finished good. One formulation is often several brands (Mahek / Melody / Astar, 30+ packs): the desk starts on the brand with most packs.

**Customer rate:** latest billed `erp_orders` line (Tally bill number, not `Cancel`), rate less its discount, per litre (per can ÷ litres; a Drum line's rate is already per litre); else `shopRates` (price list) per litre; else blank. Ids only.

**Share view** prints and exports (PNG drawn on a canvas) from names and selling prices only — never add a cost to `shareRows`.
