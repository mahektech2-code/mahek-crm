-- A transport bill's own date used to start on the day it was typed in, so a trip
-- dispatched in October and billed in December was dated December and its
-- "waiting days" began again from nothing. New bills now start on the sales
-- invoice date (see Enter the bill); this brings the bills still to pay that were
-- saved the old way onto it.
--
-- ONLY a bill that is still pending, whose date IS the day it was created (the
-- signature of the old default; a date somebody chose to differ from that day is
-- left alone), and whose live lines all carry ONE sales invoice date that is
-- earlier. A bill with several dates, any line with none, or already paid is not
-- touched. Each change leaves an "edited" line in the bill's own history saying
-- what it was. One statement, safe to run again: after it, no bill matches.
WITH dated AS (
  SELECT b.id, b.bill_date AS old_date,
         min(x.d) AS d_min, max(x.d) AS d_max, bool_or(x.d IS NULL) AS missing
    FROM erp_freight_bills b
    JOIN erp_freight_bill_lines bl ON bl.bill_id = b.id AND bl.live
    JOIN erp_orders o ON o.id = bl.order_id
    LEFT JOIN erp_order_details d ON d.order_id = o.id
    LEFT JOIN erp_transports t ON t.id = d.transport_id
    CROSS JOIN LATERAL (
      SELECT CASE WHEN upper(trim(coalesce(t.bill_no, o.tally_bill_no))) = upper(trim(o.tally_bill_no))
                  THEN o.invoice_date END AS d
    ) x
   WHERE b.status = 'pending'
     AND b.bill_date = (b.created_at AT TIME ZONE 'Asia/Kolkata')::date
   GROUP BY b.id, b.bill_date
), fixed AS (
  UPDATE erp_freight_bills b
     SET bill_date = dated.d_min, updated_at = now()
    FROM dated
   WHERE b.id = dated.id
     AND NOT dated.missing
     AND dated.d_min = dated.d_max
     AND dated.d_min < dated.old_date
  RETURNING b.id, dated.old_date, dated.d_min AS new_date
)
INSERT INTO erp_freight_bill_events (id, bill_id, kind, note)
SELECT 'fbe_' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 16), f.id, 'edited',
       'Bill date set to the sales invoice date ' || to_char(f.new_date, 'DD Mon YYYY') || ' (it had been saved as ' || to_char(f.old_date, 'DD Mon YYYY') || ', the day it was typed in).'
  FROM fixed f;
