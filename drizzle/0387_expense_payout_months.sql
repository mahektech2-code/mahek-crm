-- EVERY MONTH OF EXPENSES SETTLES ON ITS OWN. A reimbursement now records which
-- month (or months) it settles; money for one month never reduces another.
--
-- Additive only: no payout, expense or approval row is changed.
CREATE TABLE IF NOT EXISTS mbos_expense_payout_months (
  payout_id text NOT NULL REFERENCES mbos_expense_payouts(id) ON DELETE CASCADE,
  -- The first day of the month of the expenses this money settles.
  month date NOT NULL CHECK (extract(day FROM month) = 1),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  PRIMARY KEY (payout_id, month)
);
--> statement-breakpoint

-- Payments made before this recorded no month. They are given the months the
-- ledger was already showing them against: each person's counted payments, in
-- the order they were made, over what each month is payable, oldest first.
-- Money beyond everything payable stays on the month it was paid in. A voided
-- payment counts nothing and is filed under the month it was paid in, so the
-- statement still lists it.
--
-- Nobody with an allocation already is touched, so running it again adds nothing.
WITH untouched AS (
  SELECT p.user_id
    FROM mbos_expense_payouts p
   GROUP BY p.user_id
  HAVING NOT bool_or(EXISTS (SELECT 1 FROM mbos_expense_payout_months m WHERE m.payout_id = p.id))
),
line AS (
  -- What a line is worth once decided: `payablePaise` in
  -- lib/engines/expense-ledger.ts, over lib/expense-money-sql.ts.
  SELECT e.user_id,
         date_trunc('month', e.expense_date::timestamp)::date AS month,
         CASE
           WHEN coalesce(e.source_type, 'manual') IN ('travel_leg', 'expense_day') THEN e.amount_paise
           WHEN a.state = 'approved' THEN coalesce(a.approved_amount_paise, e.amount_paise)
           WHEN a.state = 'partially_approved' THEN coalesce(a.approved_amount_paise, 0)
           ELSE 0
         END AS paise
    FROM mbos_expenses e
    LEFT JOIN LATERAL (
      SELECT ap.state::text AS state, ap.approved_amount_paise
        FROM mbos_approvals ap
       WHERE ap.subject_type = 'expense' AND ap.subject_id = e.id
       ORDER BY ap.step_index DESC, ap.requested_at DESC
       LIMIT 1
    ) a ON true
   WHERE e.superseded_by_id IS NULL
     AND e.user_id IN (SELECT user_id FROM untouched)
),
month_owed AS (
  SELECT user_id, month, sum(paise) AS paise
    FROM line
   GROUP BY user_id, month
  HAVING sum(paise) > 0
),
month_span AS (
  SELECT user_id, month,
         sum(paise) OVER w - paise AS lo,
         sum(paise) OVER w AS hi
    FROM month_owed
  WINDOW w AS (PARTITION BY user_id ORDER BY month)
),
payout_span AS (
  SELECT id, user_id, date_trunc('month', paid_on::timestamp)::date AS paid_month,
         sum(amount_paise) OVER w - amount_paise AS lo,
         sum(amount_paise) OVER w AS hi
    FROM mbos_expense_payouts
   WHERE voided_at IS NULL
     AND user_id IN (SELECT user_id FROM untouched)
  WINDOW w AS (PARTITION BY user_id ORDER BY paid_on, recorded_at, id)
),
owed_total AS (
  SELECT user_id, max(hi) AS paise FROM month_span GROUP BY user_id
),
share AS (
  SELECT p.id AS payout_id, m.month, least(p.hi, m.hi) - greatest(p.lo, m.lo) AS paise
    FROM payout_span p
    JOIN month_span m ON m.user_id = p.user_id AND p.lo < m.hi AND m.lo < p.hi
  UNION ALL
  SELECT p.id, p.paid_month, p.hi - greatest(p.lo, coalesce(t.paise, 0))
    FROM payout_span p
    LEFT JOIN owed_total t ON t.user_id = p.user_id
   WHERE p.hi > coalesce(t.paise, 0)
  UNION ALL
  SELECT id, date_trunc('month', paid_on::timestamp)::date, amount_paise
    FROM mbos_expense_payouts
   WHERE voided_at IS NOT NULL
     AND user_id IN (SELECT user_id FROM untouched)
)
INSERT INTO mbos_expense_payout_months (payout_id, month, amount_paise)
SELECT payout_id, month, sum(paise)::bigint
  FROM share
 GROUP BY payout_id, month;
--> statement-breakpoint

-- Reconciliation. The whole migration rolls back unless every payment's months
-- add up to exactly the payment.
DO $$
DECLARE
  bad integer;
BEGIN
  SELECT count(*) INTO bad
    FROM mbos_expense_payouts p
   WHERE p.amount_paise IS DISTINCT FROM
         (SELECT sum(m.amount_paise) FROM mbos_expense_payout_months m WHERE m.payout_id = p.id);
  IF bad > 0 THEN
    RAISE EXCEPTION 'expense payout months do not reconcile for % payment(s)', bad;
  END IF;
END $$;
--> statement-breakpoint

-- And it stays that way: no payment can be committed whose months do not add up
-- to it. Checked at commit, so the payment and its months are written together.
CREATE OR REPLACE FUNCTION mbos_expense_payout_months_reconcile() RETURNS trigger AS $$
DECLARE
  target text;
  paid bigint;
  allotted bigint;
BEGIN
  IF TG_TABLE_NAME = 'mbos_expense_payouts' THEN
    target := NEW.id;
  ELSIF TG_OP = 'DELETE' THEN
    target := OLD.payout_id;
  ELSE
    target := NEW.payout_id;
  END IF;
  SELECT amount_paise INTO paid FROM mbos_expense_payouts WHERE id = target;
  IF paid IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT coalesce(sum(amount_paise), 0) INTO allotted
    FROM mbos_expense_payout_months WHERE payout_id = target;
  IF allotted <> paid THEN
    RAISE EXCEPTION 'payment % is % paise but its months add up to %', target, paid, allotted;
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint

DROP TRIGGER IF EXISTS mbos_expense_payouts_reconcile ON mbos_expense_payouts;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER mbos_expense_payouts_reconcile
  AFTER INSERT OR UPDATE OF amount_paise ON mbos_expense_payouts
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION mbos_expense_payout_months_reconcile();
--> statement-breakpoint

DROP TRIGGER IF EXISTS mbos_expense_payout_months_reconcile ON mbos_expense_payout_months;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER mbos_expense_payout_months_reconcile
  AFTER INSERT OR UPDATE OR DELETE ON mbos_expense_payout_months
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION mbos_expense_payout_months_reconcile();
