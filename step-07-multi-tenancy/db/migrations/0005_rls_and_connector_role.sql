-- 0005: production data access: least-privilege connector, forced RLS, no TRUNCATE.
--
-- Prerequisite: the connector role must exist on this branch. Create it once
-- per branch with the Neon CLI, scoped so it gets DML only and no BYPASSRLS:
--
--   neon roles create stockroom_connector --access read_write \
--     --database neondb --schema sales --schema staging --branch step-06-dev
--
-- Roles after this migration:
--   neondb_owner         Owner role. Runs migrations and seeds. It has
--                        BYPASSRLS on Neon and is never given to the Worker.
--   stockroom_connector  The Worker's role, reached through Hyperdrive.
--                        SELECT/INSERT/UPDATE/DELETE on business rows only:
--                        no schema changes, no BYPASSRLS, no TRUNCATE.
--
-- Every business table gets ENABLE + FORCE row-level security and one policy
-- for the connector role. The policy reads app.tenant_id, a transaction-local
-- setting written by forTenant() in src/db.ts with set_config(..., $1, true).
-- With no company set, current_setting('app.tenant_id', true) is null, no row
-- matches, and the query fails closed (sees nothing).
--
-- A policy is permissive: another policy for the same role would widen what it
-- can see (OR), so the data matrix checks the full set of policies, not just
-- that one exists.

-- Intended rights, written out so they can be reviewed here. The Neon scoped
-- role already grants these to stockroom_connector.
GRANT USAGE ON SCHEMA sales, staging TO stockroom_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA sales, staging TO stockroom_connector;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA sales, staging TO stockroom_connector;

-- Objects the owner creates on this branch in the future get the same rights.
ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner IN SCHEMA sales, staging
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO stockroom_connector;
ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner IN SCHEMA sales, staging
  GRANT USAGE, SELECT ON SEQUENCES TO stockroom_connector;

-- The connector may use the business schemas, never change them.
REVOKE CREATE ON SCHEMA sales, staging FROM stockroom_connector;

-- Row-level security on every table that holds company rows.
-- staging is included: the raw spreadsheet rows belong to a company too.

ALTER TABLE sales.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.customers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales.customers
  FOR ALL TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.categories FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales.categories
  FOR ALL TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.products FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales.products
  FOR ALL TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales.orders
  FOR ALL TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.order_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales.order_items
  FOR ALL TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON staging.flat_sales
  FOR ALL TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.flat_sales_1nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales_1nf FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON staging.flat_sales_1nf
  FOR ALL TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Row-level security does not apply to TRUNCATE: any role with the TRUNCATE
-- privilege can empty a whole table regardless of policies. Neither the
-- connector nor the owner is allowed to truncate business tables.
REVOKE TRUNCATE ON
  sales.customers,
  sales.categories,
  sales.products,
  sales.orders,
  sales.order_items,
  staging.flat_sales,
  staging.flat_sales_1nf
FROM neondb_owner, stockroom_connector, PUBLIC;
