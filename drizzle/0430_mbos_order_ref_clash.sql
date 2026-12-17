-- A field order taken while the Order Hub is live is renamed TO-<n> in the
-- same transaction it is written in, but its `external_ref` kept the MBOS
-- series number it was born with. The series reads its highest number from
-- `order_no`, which no longer holds any of them, so every field order was
-- handed the SAME MBOS number — and the second one to arrive while the first
-- was still a TO (or after it was cancelled or declined) broke
-- `orders_external_ref_key`. The handset resent it for ever as a server error
-- and nothing reached the ERP.
--
-- The code now writes the TO number to both columns. This gives the rows
-- already written the same answer; approval still moves `external_ref` on to
-- ERP-<n> exactly as before.
UPDATE "orders"
   SET "external_ref" = "order_no",
       "updated_at" = now()
 WHERE "source"::text = 'mbos'
   AND "order_no" LIKE 'TO-%'
   AND "external_ref" LIKE 'MBOS/%';
-- (`source` is compared as text: on a fresh database the 'mbos' enum value is
-- added earlier in the same migration run, and Postgres refuses a new enum
-- value as a literal inside the transaction that added it.)
