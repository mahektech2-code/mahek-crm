-- APPROVING PAYROLL IS THE OWNER'S STEP (HRMS PRD section 2, 8.1).
-- "payroll" used to both prepare AND approve, so any clerk holding it could
-- approve a run. It now prepares only; the new "payApprove" power approves or
-- reopens. Administrators hold every power without a row. Anyone else who held
-- "payroll" keeps preparing; the CEO is granted approval here, and anybody else
-- is granted it on the Admin Console's Access screen.
-- Rollback: delete from "hrms_user_powers" where "power" = 'payApprove';
--           then "payroll" holders approve again only after the previous build is deployed.
INSERT INTO "hrms_user_powers" ("user_id", "power")
SELECT DISTINCT p."user_id", 'payApprove'
FROM "hrms_user_powers" p
JOIN "users" u ON u."id" = p."user_id"
JOIN "employees" e ON e."id" = u."employee_id"
WHERE p."power" = 'payroll' AND e."position" ILIKE '%ceo%'
ON CONFLICT DO NOTHING;
