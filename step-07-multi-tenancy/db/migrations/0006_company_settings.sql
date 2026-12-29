-- 0006: per-company settings (step 07).
--
-- One row per company in the shared schema. Every company has the same shape;
-- only the values differ, so no per-company code or per-company table is
-- needed. Companies without a row get the defaults in src/company.ts.
--
-- This table is part of the same isolation model as the sales tables:
-- ENABLE + FORCE row-level security with one policy that reads app.tenant_id,
-- a transaction-local setting written by forTenant() with
-- set_config('app.tenant_id', $1, true). It is applied to BOTH the shared
-- database and every dedicated tenant database, and the connector role gets
-- DML only (no CREATE, no TRUNCATE). The Worker's queries also name
-- org_id = $1 as a second lock beside RLS.

CREATE TABLE sales.company_settings (
  org_id text PRIMARY KEY,
  currency text NOT NULL DEFAULT 'PKR'
    CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month integer NOT NULL DEFAULT 7
    CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold numeric(14, 2) NOT NULL DEFAULT 0
    CHECK (sales_threshold >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);

ALTER TABLE sales.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales.company_settings
  FOR ALL TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The same rights as every other table in sales: DML for the connector only.
-- 0005's default privileges already cover tables the owner creates later; the
-- explicit grant keeps this migration readable on a database where 0005 ran
-- before the default privileges existed.
GRANT SELECT, INSERT, UPDATE, DELETE ON sales.company_settings TO stockroom_connector;
REVOKE CREATE ON SCHEMA sales FROM stockroom_connector;

-- Row-level security does not apply to TRUNCATE, so refuse it to everyone.
REVOKE TRUNCATE ON sales.company_settings FROM neondb_owner, stockroom_connector, PUBLIC;
