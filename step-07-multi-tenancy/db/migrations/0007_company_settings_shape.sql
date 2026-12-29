-- 0007: align sales.company_settings with the step 07 company tools.
--
-- 0006 created the table with a fiscal-year start month (1-12) and an
-- updated_by column. The tools store a fiscal-year start day (1-31) and keep
-- created/updated timestamps, so rename the column, widen its check and add
-- created_at. The RLS policy and grants from 0006 are untouched.

ALTER TABLE sales.company_settings
  DROP CONSTRAINT IF EXISTS company_settings_fiscal_year_start_month_check;

ALTER TABLE sales.company_settings
  RENAME COLUMN fiscal_year_start_month TO fiscal_year_start;

ALTER TABLE sales.company_settings
  ALTER COLUMN fiscal_year_start SET DEFAULT 1;

ALTER TABLE sales.company_settings
  ADD CONSTRAINT company_settings_fiscal_year_start_check
  CHECK (fiscal_year_start BETWEEN 1 AND 31);

ALTER TABLE sales.company_settings
  ALTER COLUMN currency SET DEFAULT 'USD';

ALTER TABLE sales.company_settings
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
