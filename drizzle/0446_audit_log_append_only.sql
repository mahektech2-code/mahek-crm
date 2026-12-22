-- THE AUDIT TRAIL CANNOT BE EDITED OR DELETED, whatever the application does.
-- hire_audit and locker_audit already refuse it; audit_log, which records every
-- HRMS approval, override and payment, did not. Nothing in the application
-- updates or deletes a row of it. Rollback: drop trigger "audit_log_no_change"
-- on "audit_log"; drop function audit_log_is_append_only().
create or replace function audit_log_is_append_only() returns trigger language plpgsql as $$
begin
  raise exception 'audit_log is append-only';
end;
$$;
--> statement-breakpoint
create trigger "audit_log_no_change" before update or delete on "audit_log" for each row execute function audit_log_is_append_only();
