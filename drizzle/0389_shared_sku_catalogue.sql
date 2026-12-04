-- Retire the two "500 ML" repeats (never deleted), keep their names as aliases
-- of the "0.5 Liter" products, and settle #14 as the main ID with #161 as its
-- alias. #159 is untouched. Guarded, so a re-run or a fresh database changes nothing.
INSERT INTO product_aliases (id, product_id, name, external_id, reason)
SELECT 'pal_0389_' || v.ext, keep.id, old.name, v.ext, 'Same product as the 0.5 Liter name; retired'
FROM (VALUES (158, 'Mahek N C Thinner - 500 ML (25 Can/Box)', 'Mahek N C Thinner - 0.5 Liter (25 Can/Box)'),
             (160, 'Mahek N C Thinner - 500 ML (Loose)', 'Mahek N C Thinner - 0.5 Liter (Loose)')) AS v(ext, old_name, keep_name)
JOIN products old ON old.name = v.old_name
JOIN products keep ON keep.name = v.keep_name
ON CONFLICT DO NOTHING;
--> statement-breakpoint
UPDATE products SET active = false, updated_at = now(), edited_at = now()
WHERE active AND name IN ('Mahek N C Thinner - 500 ML (25 Can/Box)', 'Mahek N C Thinner - 500 ML (Loose)');
--> statement-breakpoint
INSERT INTO product_aliases (id, product_id, name, external_id, reason)
SELECT 'pal_0389_161', id, name || ' [#161]', 161, 'Duplicate legacy ID; #14 was chosen as canonical'
FROM products WHERE name = 'Mahek N C Thinner - 0.5 Liter (50 Can/Box)' AND status = 'needs_canonical_id'
ON CONFLICT DO NOTHING;
--> statement-breakpoint
UPDATE products SET external_code = '14', status = 'ok', active = true, updated_at = now(), edited_at = now()
WHERE name = 'Mahek N C Thinner - 0.5 Liter (50 Can/Box)' AND status = 'needs_canonical_id';
