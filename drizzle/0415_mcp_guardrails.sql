-- The AI connector, opened to everyone: access that is seen at once, and the
-- guardrails around it (src/lib/mcp/, docs/agents/mcp-connector.md).
--
-- users.access_version moves whenever anything that decides what a person may
-- see moves: their apps, their screens and tabs, their level, whether they are
-- active, their password, who reports to them. The connector reads it on every
-- call and keys every cache by it, so an access change is in force on the very
-- next call. Triggers rather than application code because there are many
-- writers (the Access screen, bulk tools, HRMS sync, jobs) and a trigger cannot
-- be forgotten by the next one.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "access_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint

CREATE OR REPLACE FUNCTION mahek_bump_access(uids text[]) RETURNS void AS $$
BEGIN
  UPDATE users SET access_version = access_version + 1
  WHERE id = ANY(uids);
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint

-- A grant row (apps, screens, tabs, the connector's own block): the person it names.
CREATE OR REPLACE FUNCTION mahek_access_row_changed() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM mahek_bump_access(ARRAY[OLD.user_id]);
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    PERFORM mahek_bump_access(ARRAY[OLD.user_id, NEW.user_id]);
  ELSE
    PERFORM mahek_bump_access(ARRAY[NEW.user_id]);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint

DROP TRIGGER IF EXISTS app_access_bumps_version ON "app_access";--> statement-breakpoint
CREATE TRIGGER app_access_bumps_version AFTER INSERT OR UPDATE OR DELETE ON "app_access"
  FOR EACH ROW EXECUTE FUNCTION mahek_access_row_changed();--> statement-breakpoint
DROP TRIGGER IF EXISTS app_module_access_bumps_version ON "app_module_access";--> statement-breakpoint
CREATE TRIGGER app_module_access_bumps_version AFTER INSERT OR UPDATE OR DELETE ON "app_module_access"
  FOR EACH ROW EXECUTE FUNCTION mahek_access_row_changed();--> statement-breakpoint
DROP TRIGGER IF EXISTS app_screen_access_bumps_version ON "app_screen_access";--> statement-breakpoint
CREATE TRIGGER app_screen_access_bumps_version AFTER INSERT OR UPDATE OR DELETE ON "app_screen_access"
  FOR EACH ROW EXECUTE FUNCTION mahek_access_row_changed();--> statement-breakpoint

-- A reporting line: everybody above either end of it, because a manager's team
-- is everybody below them. UNION (not UNION ALL) also ends a cycle.
CREATE OR REPLACE FUNCTION mahek_reporting_changed() RETURNS trigger AS $$
DECLARE
  starts text[];
BEGIN
  IF TG_OP = 'DELETE' THEN
    starts := ARRAY[OLD.employee_id, OLD.manager_id];
  ELSIF TG_OP = 'UPDATE' THEN
    starts := ARRAY[OLD.employee_id, OLD.manager_id, NEW.employee_id, NEW.manager_id];
  ELSE
    starts := ARRAY[NEW.employee_id, NEW.manager_id];
  END IF;
  UPDATE users SET access_version = access_version + 1
  WHERE employee_id IN (
    WITH RECURSIVE up(e) AS (
      SELECT unnest(starts)
      UNION
      SELECT r.manager_id FROM employee_reporting r JOIN up ON r.employee_id = up.e
    )
    SELECT e FROM up WHERE e IS NOT NULL
  );
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS employee_reporting_bumps_version ON "employee_reporting";--> statement-breakpoint
CREATE TRIGGER employee_reporting_bumps_version AFTER INSERT OR UPDATE OR DELETE ON "employee_reporting"
  FOR EACH ROW EXECUTE FUNCTION mahek_reporting_changed();--> statement-breakpoint

-- The account itself: level, active, password, which employee it is, and the
-- older reports_to line (the people above the old and new manager too).
CREATE OR REPLACE FUNCTION mahek_user_access_changed() RETURNS trigger AS $$
BEGIN
  IF NEW.role IS DISTINCT FROM OLD.role
     OR NEW.active IS DISTINCT FROM OLD.active
     OR NEW.password_hash IS DISTINCT FROM OLD.password_hash
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.reports_to_id IS DISTINCT FROM OLD.reports_to_id THEN
    NEW.access_version := OLD.access_version + 1;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS users_access_bumps_version ON "users";--> statement-breakpoint
CREATE TRIGGER users_access_bumps_version BEFORE UPDATE ON "users"
  FOR EACH ROW EXECUTE FUNCTION mahek_user_access_changed();--> statement-breakpoint

CREATE OR REPLACE FUNCTION mahek_user_reports_to_changed() RETURNS trigger AS $$
BEGIN
  UPDATE users SET access_version = access_version + 1
  WHERE id IN (
    WITH RECURSIVE up(u) AS (
      SELECT unnest(ARRAY[OLD.reports_to_id, NEW.reports_to_id])
      UNION
      SELECT x.reports_to_id FROM users x JOIN up ON x.id = up.u
    )
    SELECT u FROM up WHERE u IS NOT NULL
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS users_reports_to_bumps_managers ON "users";--> statement-breakpoint
CREATE TRIGGER users_reports_to_bumps_managers AFTER UPDATE OF reports_to_id ON "users"
  FOR EACH ROW WHEN (OLD.reports_to_id IS DISTINCT FROM NEW.reports_to_id)
  EXECUTE FUNCTION mahek_user_reports_to_changed();--> statement-breakpoint

-- One row per person the connector has an opinion about: blocked by an
-- administrator, writes allowed or refused for them alone, and the notice they
-- accepted. No row = the organisation's defaults.
CREATE TABLE IF NOT EXISTS "mcp_people" (
	"user_id" text PRIMARY KEY NOT NULL REFERENCES "users"("id") ON DELETE cascade,
	"blocked_at" timestamp with time zone,
	"blocked_by_id" text REFERENCES "users"("id"),
	"blocked_reason" text,
	"writes" text DEFAULT 'default' NOT NULL,
	"consented_at" timestamp with time zone,
	"consent_version" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
DROP TRIGGER IF EXISTS mcp_people_bumps_version ON "mcp_people";--> statement-breakpoint
CREATE TRIGGER mcp_people_bumps_version AFTER INSERT OR UPDATE OR DELETE ON "mcp_people"
  FOR EACH ROW EXECUTE FUNCTION mahek_access_row_changed();--> statement-breakpoint

-- A day's use per person: the budget the limits are checked against, and the
-- admin page's history once mcp_calls is swept.
CREATE TABLE IF NOT EXISTS "mcp_daily" (
	"day" date NOT NULL,
	"user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
	"calls" integer DEFAULT 0 NOT NULL,
	"rows" integer DEFAULT 0 NOT NULL,
	"writes" integer DEFAULT 0 NOT NULL,
	"orders" integer DEFAULT 0 NOT NULL,
	"refused" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "mcp_daily_pk" PRIMARY KEY ("day", "user_id")
);--> statement-breakpoint

-- What an assistant showed the person before a money-like change: the change
-- must come back with this token, unchanged, within minutes.
CREATE TABLE IF NOT EXISTS "mcp_previews" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"grant_id" text NOT NULL REFERENCES "mcp_grants"("id") ON DELETE cascade,
	"tool" text NOT NULL,
	"args_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone
);--> statement-breakpoint

ALTER TABLE "mcp_calls" ADD COLUMN IF NOT EXISTS "rows" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_calls" ADD COLUMN IF NOT EXISTS "ip" text;--> statement-breakpoint
ALTER TABLE "mcp_calls" ADD COLUMN IF NOT EXISTS "via" text;--> statement-breakpoint
ALTER TABLE "mcp_calls" ADD COLUMN IF NOT EXISTS "refused" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mcp_calls_user_at_idx" ON "mcp_calls" USING btree ("user_id", "at" DESC);
