-- One distributor per shop. Additive: one unique index, no data is changed or
-- deleted.
--
-- If any shop ALREADY has two distributors the index cannot be built, and this
-- migration must not fail the deploy over it and must not choose which of the
-- two to drop. So it skips the index, raises a WARNING with the count, and
-- leaves the data exactly as it was. The application refuses a second
-- distributor either way (it checks before it writes); the index is the
-- backstop. To list the shops, run (read-only):
--
--   select c.id, c.name, count(*) as links, array_agg(d.distributor_customer_id order by d.created_at) as distributors
--     from customer_distributors d join customers c on c.id = d.customer_id
--    group by c.id, c.name having count(*) > 1;
--
-- After the user has decided which one each keeps (Accounts: remove the other
-- in the CRM, or delete the row), build the index by hand:
--
--   create unique index "customer_distributors_one_per_shop" on "customer_distributors" ("customer_id");
--
-- Rollback: drop index if exists "customer_distributors_one_per_shop";
DO $$
DECLARE
  shops integer;
BEGIN
  SELECT count(*) INTO shops FROM (
    SELECT customer_id FROM "customer_distributors" GROUP BY customer_id HAVING count(*) > 1
  ) x;
  IF shops > 0 THEN
    RAISE WARNING 'customer_distributors_one_per_shop NOT created: % shop(s) have more than one distributor. No data was changed. List them with the query in 0456_one_distributor_per_shop.sql, resolve them, then create the index by hand.', shops;
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS "customer_distributors_one_per_shop" ON "customer_distributors" ("customer_id");
  END IF;
END $$;
