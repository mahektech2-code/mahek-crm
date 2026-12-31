-- TICKS THAT WORK (31 Dec 2026). Matching payments to expenses, and the
-- expense categories and limits, get ticks of their own on Accounts › Expenses.
-- Both came with Edit on Payments to confirm, so whoever holds that and the
-- Expenses screen keeps them.
UPDATE "app_screen_access" s SET "can_edit" = true, "can_delete" = true
 WHERE s."app"::text = 'accounts' AND s."screen" = 'accounts.expenses'
   AND EXISTS (SELECT 1 FROM "app_screen_access" p WHERE p."user_id" = s."user_id" AND p."screen" = 'accounts.payments' AND p."can_edit");--> statement-breakpoint
-- HQ › Expenses is new: managers and administrators of the whole of HQ settle there.
INSERT INTO "app_screen_access" ("id", "user_id", "app", "screen", "can_edit", "can_delete")
SELECT 'asa_' || substr(md5(a."user_id" || 'founder.expenses'), 1, 12), a."user_id", a."app", 'founder.expenses', true, false
  FROM "app_access" a
 WHERE a."app"::text = 'founder' AND a."position" IS NOT NULL AND a."role"::text IN ('manager', 'admin')
   AND NOT EXISTS (SELECT 1 FROM "app_module_access" m WHERE m."user_id" = a."user_id" AND m."app" = a."app")
ON CONFLICT ("user_id", "screen") DO UPDATE SET "can_edit" = true;--> statement-breakpoint
-- HR SEES EVERYBODY (the owner's decision). Whoever holds HRMS's HR power and
-- was stored as a manager becomes what Manage access now calls full HR access:
-- Everyone, every screen with Edit and Delete, and Edit on Pay. Paying
-- salaries, giving advances and approving payroll stay as they are.
CREATE TEMP TABLE "hr_people" ON COMMIT DROP AS
SELECT a."user_id", a."app" FROM "app_access" a
  JOIN "hrms_user_powers" p ON p."user_id" = a."user_id" AND p."power" = 'hr'
 WHERE a."app"::text = 'hrms' AND a."position" = 'manager';--> statement-breakpoint
INSERT INTO "app_screen_access" ("id", "user_id", "app", "screen", "can_edit", "can_delete")
SELECT 'asa_' || substr(md5(h."user_id" || k), 1, 12), h."user_id", h."app", 'hrms.' || k, true, k <> 'payroll'
  FROM "hr_people" h CROSS JOIN unnest(ARRAY['home','inbox','employees','onboarding','org','attendance','leave','tours','payroll','myExpenses','expensePolicy','kpi','documents','assetStock','notifications','help','feedback','policies','leaving','scorecard','settings','offices']) k
ON CONFLICT ("user_id", "screen") DO UPDATE SET "can_edit" = true, "can_delete" = "app_screen_access"."can_delete" OR excluded."can_delete", "edit_by_delete" = false;--> statement-breakpoint
INSERT INTO "app_module_access" ("id", "user_id", "app", "module")
SELECT 'ama_' || substr(md5(s."user_id" || s."screen"), 1, 12), s."user_id", s."app", s."screen"
  FROM "app_screen_access" s JOIN "hr_people" h ON h."user_id" = s."user_id"
 WHERE s."app"::text = 'hrms'
ON CONFLICT ("user_id", "module") DO NOTHING;--> statement-breakpoint
INSERT INTO "hrms_user_powers" ("user_id", "power")
SELECT h."user_id", p FROM "hr_people" h CROSS JOIN unnest(ARRAY['hr','markStaff','checkoutStaff','onBehalf','editAtt','import','approveLeave','split','entitle','aadhaar','payroll','verifyExp','tasksAdmin','perfAdmin','salesAll','journeyAnyone','custStatus','resolve','timings','admin']) p
ON CONFLICT DO NOTHING;--> statement-breakpoint
UPDATE "app_access" a SET "position" = 'everyone' FROM "hr_people" h
 WHERE a."user_id" = h."user_id" AND a."app"::text = 'hrms';--> statement-breakpoint
INSERT INTO "audit_log" ("id", "action", "entity_type", "entity_id", "after_state")
SELECT 'aud_' || substr(md5(h."user_id" || '0482'), 1, 12), 'access.hr.full', 'user', h."user_id", '{"app":"hrms","position":"everyone"}'::jsonb FROM "hr_people" h;
