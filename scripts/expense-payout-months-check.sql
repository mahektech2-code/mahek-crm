-- READ-ONLY. Reconciles expense reimbursements against the months they settle
-- (migration 0388). Run it in the database container:
--   psql -U mahek -d mahekone -f - < scripts/expense-payout-months-check.sql
--
-- Before the deploy only the first query runs: keep its output and compare it
-- with the same query afterwards. It must be identical.

-- 1. The payment records themselves, per person. Unchanged by the migration.
SELECT u.name,
       count(*) AS payments,
       count(*) FILTER (WHERE p.voided_at IS NOT NULL) AS voided,
       sum(p.amount_paise) / 100.0 AS rupees,
       md5(string_agg(concat_ws('|', p.id, p.paid_on, p.amount_paise, p.mode, p.reference,
                                p.recorded_by_id, p.recorded_at, p.voided_at), ';' ORDER BY p.id)) AS fingerprint
  FROM mbos_expense_payouts p
  JOIN users u ON u.id = p.user_id
 GROUP BY u.id, u.name
 ORDER BY u.name;

-- 2. Any payment whose months do not add up to it. Must return no rows.
SELECT p.id, p.amount_paise, coalesce(sum(m.amount_paise), 0) AS allotted_paise
  FROM mbos_expense_payouts p
  LEFT JOIN mbos_expense_payout_months m ON m.payout_id = p.id
 GROUP BY p.id, p.amount_paise
HAVING p.amount_paise <> coalesce(sum(m.amount_paise), 0);

-- 3. Where each payment went, to be read by a person.
SELECT u.name, p.paid_on, p.amount_paise / 100.0 AS payment_rupees,
       to_char(m.month, 'Mon YYYY') AS settles, m.amount_paise / 100.0 AS rupees,
       p.voided_at IS NOT NULL AS voided
  FROM mbos_expense_payouts p
  JOIN users u ON u.id = p.user_id
  JOIN mbos_expense_payout_months m ON m.payout_id = p.id
 ORDER BY u.name, p.paid_on, p.id, m.month;
