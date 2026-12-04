-- Flags that were never a question, removed. Only UNANSWERED ones: an answer a
-- manager gave is a record of a decision and is left exactly as it is. No
-- expense, amount or approval is touched.

-- "A claim of ₹0 needs the ticket attached" (fixed in the engine by #1292, which
-- could not reach days older than the nightly refresh window).
delete from "mbos_expense_exceptions"
 where "resolved_at" is null
   and "kind" = 'missing_proof'
   and "detail"->>'claimedPaise' = '0';
--> statement-breakpoint
-- An odometer and a track under 1 km apart, which is GPS drift beside a meter
-- that reads in whole kilometres.
delete from "mbos_expense_exceptions"
 where "resolved_at" is null
   and "kind" = 'gps_odometer_variance'
   and abs(("detail"->>'gpsMetres')::numeric - ("detail"->>'odometerMetres')::numeric) < 1000;
