-- HR VERIFIES A NEW EMPLOYEE BEFORE PAYROLL PAYS THEM (HRMS PRD section 3, acceptance 1).
-- Default false: every employee that exists today keeps being paid. Only a record
-- signed up in HRMS from now on is flagged, and the flag clears when HR has
-- verified every part of the record that holds data.
-- Rollback: alter table "employees" drop column "needs_hr_verification";
ALTER TABLE "employees" ADD COLUMN "needs_hr_verification" boolean DEFAULT false NOT NULL;
