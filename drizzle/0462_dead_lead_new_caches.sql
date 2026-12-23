-- A Dead lead's lock must let the NEW derived caches through.
--
-- 0355's customers_dead_lead_lock refuses any change to a Dead row except a short
-- allow-list of derived caches. 0457 and 0461 added five more derived caches
-- (cycle_predictability, cycle_variation_pct, status_word, reorder_due_on,
-- reorder_state) that the recompute writes on every customer row, so a Dead lead in
-- the book made the nightly fail with "read-only". They are caches, never a person's
-- decision, so they join the list. merged_into_id / merged_at are deliberately NOT
-- added: a merge is an admin act and a Dead lead stays unmergeable.
-- Additive: replaces the function body only; the triggers are unchanged.

CREATE OR REPLACE FUNCTION "customers_dead_lead_lock"() RETURNS trigger AS $$
DECLARE
	cache_columns text[] := ARRAY[
		'updated_at', 'updated_by_id', 'status',
		'cycle_days', 'cycle_is_default', 'cycle_confidence',
		'last_order_date', 'last_order_value', 'last_contact_date', 'last_call_date',
		'last_confirmed_whatsapp_date', 'active_in_order_system', 'outstanding',
		'avg_order_value', 'typical_order_paise', 'slow_payer', 'last_visit_date',
		'health_score', 'health_components', 'health_computed_at',
		'sales_person_name', 'sales_manager_id', 'sales_manager_person_name',
		'geocoded_lat', 'geocoded_lng', 'geocoded_precision', 'geocoded_query', 'geocoded_at',
		'resolved_state_id', 'resolved_district_id', 'resolved_city_id', 'resolved_area_id',
		'place_source', 'place_resolved_at',
		'whatsapp_dnd', 'whatsapp_dnd_reason', 'whatsapp_dnd_at', 'whatsapp_dnd_by_name', 'do_not_contact',
		'cycle_predictability', 'cycle_variation_pct', 'status_word', 'reorder_due_on', 'reorder_state'
	];
BEGIN
	IF TG_OP = 'DELETE' THEN
		IF OLD.lead_dead_at IS NOT NULL THEN
			RAISE EXCEPTION 'This lead is permanently Dead and cannot be deleted.' USING ERRCODE = 'DL001';
		END IF;
		RETURN OLD;
	END IF;

	IF OLD.lead_dead_at IS NULL THEN
		IF OLD.lead_stage::text = 'lost'
			AND NEW.lead_stage IS DISTINCT FROM OLD.lead_stage
			AND EXISTS (SELECT 1 FROM lead_dead_requests r WHERE r.customer_id = OLD.id AND r.state = 'pending') THEN
			RAISE EXCEPTION 'A Dead request is pending on this lead, so it cannot be reversed until the manager decides.' USING ERRCODE = 'DL002';
		END IF;
		RETURN NEW;
	END IF;

	IF NEW.lead_dead_at IS DISTINCT FROM OLD.lead_dead_at
		OR NEW.lead_dead_by_id IS DISTINCT FROM OLD.lead_dead_by_id
		OR NEW.lead_dead_request_id IS DISTINCT FROM OLD.lead_dead_request_id
		OR (to_jsonb(NEW) - cache_columns) IS DISTINCT FROM (to_jsonb(OLD) - cache_columns) THEN
		RAISE EXCEPTION 'This lead is permanently Dead and read-only. It cannot be changed, reassigned, reopened or converted.' USING ERRCODE = 'DL001';
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;
