-- Settings for the payroll hours report: which Kimai activities are absences, left-out users, hours per day,
-- and the travel and meal allowances.
-- Skipped when the PM tables were removed; the extension recreates them at startup.
DO $$
BEGIN
  IF to_regclass('pm_kimai_config') IS NOT NULL THEN
    ALTER TABLE pm_kimai_config ADD COLUMN IF NOT EXISTS payroll_config JSONB;
    ALTER TABLE pm_kimai_config ADD COLUMN IF NOT EXISTS payroll_allowances JSONB;
  END IF;
END $$;
