-- THE AUDIT TRAIL CANNOT BE EDITED OR DELETED, whatever the application does.
-- hire_audit and locker_audit already refuse it; audit_log, which records every
-- HRMS approval, override and payment, did not. Nothing in the application
-- updates or deletes a row of it. Rollback: drop trigger "audit_log_no_change"
-- on "audit_log"; drop function audit_log_is_append_only().
create or replace function audit_log_is_append_only() returns trigger language plpgsql as $$
begin
  /* A deliberate maintenance act (the demo seed, the Tally receipt revert, a test's cleanup) says so for its own
     transaction through lib/audit-maintenance.ts; nothing else may edit or delete a row. */
  if current_setting('mahek.audit_log_maintenance', true) = 'on' then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  raise exception 'audit_log is append-only';
end;
$$;
--> statement-breakpoint
create trigger "audit_log_no_change" before update or delete on "audit_log" for each row execute function audit_log_is_append_only();
