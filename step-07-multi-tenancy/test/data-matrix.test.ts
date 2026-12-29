/**
 * The data matrix (book lesson 19.12).
 *
 * It acts as one company against every business table and every tool, on the
 * real step-06-dev Neon branch, through the same least-privilege connector
 * role the Worker uses. The checks are grouped the way the book teaches:
 *
 *  1. Catalog and roles: the connector cannot skip RLS or change the schema;
 *     every table has forced RLS, every policy names app.tenant_id and org_id
 *     in both USING and WITH CHECK; no SECURITY DEFINER function, no view
 *     without security_invoker, no materialized view, no TRUNCATE for either
 *     role.
 *  2. No tenant set: every table returns zero rows (fails closed).
 *  3. One company at a time: with no WHERE clause, the database still returns
 *     only that company's rows from every table.
 *  4. Cross-company writes are refused with SQLSTATE 42501.
 *  5. Alternating companies on one reused connection never leak the previous
 *     company's setting.
 *  6. Every MCP tool, called as org-a, returns only org-a's data; "not found"
 *     is identical whether the row is missing or belongs to org-b; concurrent
 *     org-a and org-b calls return their own data; a created order is
 *     invisible to org-b.
 *  7. The static query check passes (it catches a business query that forgets
 *     `org_id = $1`; RLS would hide that bug at runtime, so it needs its own
 *     check).
 *
 * Three bugs were planted one at a time while building this file to prove the
 * matrix catches them (see NOTES.md for the captured failures):
 *  - a query with no WHERE clause -> the static query check fails;
 *  - a policy with WITH CHECK (true) -> catalog check and refused-write test fail;
 *  - a tool query outside forTenant() -> the tool sees no rows and the matrix fails.
 *
 * Run with: npm run test:matrix  (loads .dev.vars, uses DATABASE_URL_OWNER and
 * DATABASE_URL_CONNECTOR; never run against production).
 */
import "../src/zod-init";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { env } from "cloudflare:workers";
import { Client as McpClient } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { Client as PgClient, type QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readCompanySettings, writeCompanySettings } from "../src/company-settings";
import { forTenant } from "../src/db";
import type { Identity } from "../src/identity";
import { registerSalesTools } from "../src/sales";
import { resolveTenantContext, type TenantContext } from "../src/tenant";

// ---------------------------------------------------------------------------
// Companies and test data
// ---------------------------------------------------------------------------

const ORG_A = "org-a";
const ORG_B = "org-b";

const IDENTITY_A: Identity = { userId: "matrix-user-a", orgId: ORG_A, role: "admin" };
const IDENTITY_B: Identity = { userId: "matrix-user-b", orgId: ORG_B, role: "admin" };

/** Every table that holds company rows. The list must match 0005's RLS list. */
const BUSINESS_TABLES = [
  { schema: "sales", table: "customers", countA: 1, countB: 2 },
  { schema: "sales", table: "categories", countA: 1, countB: 1 },
  { schema: "sales", table: "products", countA: 2, countB: 2 },
  { schema: "sales", table: "orders", countA: 1, countB: 1 },
  { schema: "sales", table: "order_items", countA: 1, countB: 1 },
  { schema: "staging", table: "flat_sales", countA: 1, countB: 1 },
  { schema: "staging", table: "flat_sales_1nf", countA: 1, countB: 1 },
  { schema: "sales", table: "company_settings", countA: 1, countB: 1 },
] as const;

const TABLE_NAMES = BUSINESS_TABLES.map(({ schema, table }) => `${schema}.${table}`);

/** Children before parents, so DELETEs satisfy the foreign keys. */
const DELETE_ORDER = [
  "sales.company_settings",
  "sales.order_items",
  "sales.orders",
  "sales.products",
  "sales.categories",
  "sales.customers",
  "staging.flat_sales_1nf",
  "staging.flat_sales",
] as const;

/** Markers that must never appear in the other company's results. */
const OTHER_COMPANY_MARKERS: Record<"A" | "B", RegExp[]> = {
  A: [/MATRIX-B/i, /matrix-b/i, /Matrix B/i, /"org-b"/],
  B: [/MATRIX-A/i, /matrix-a/i, /Matrix A/i, /"org-a"/],
};

// The connection the Worker uses, through the HYPERDRIVE binding stub.
const CONNECTOR_URL = env.HYPERDRIVE.connectionString;
// The owner role is for test setup and cleanup only; the Worker never gets it.
const OWNER_URL = process.env.DATABASE_URL_OWNER ?? "";

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function errorCode(error: unknown): string | undefined {
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

// The raw catalog and isolation checks reuse two connections for the whole
// file (one as the connector, one as the owner for setup/cleanup). Connecting
// to Neon from a laptop takes seconds; opening a fresh connection for every
// check would make the matrix needlessly slow. Tool calls still go through
// forTenant(), which opens its own connection per call exactly as in the
// Worker. These helpers are used only from sequential tests, never in
// parallel, because a pg Client handles one transaction at a time.
let connectorClient: PgClient;
let ownerClient: PgClient;

async function withConnector<T>(fn: (client: PgClient) => Promise<T>): Promise<T> {
  return fn(connectorClient);
}

async function withOwner<T>(fn: (client: PgClient) => Promise<T>): Promise<T> {
  return fn(ownerClient);
}

/** Runs `fn` as the connector in one transaction with `tenant` set, locally. */
async function withRawTenant<T>(
  tenant: string,
  fn: (client: PgClient) => Promise<T>,
): Promise<T> {
  return withConnector(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
      const value = await fn(client);
      await client.query("COMMIT");
      return value;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  });
}

/**
 * Tries one statement as `tenant` and always rolls back, returning the
 * SQLSTATE. `null` means the statement unexpectedly succeeded.
 */
async function refusedWriteCode(
  tenant: string,
  sql: string,
  params: unknown[] = [],
): Promise<string | null> {
  return withConnector(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
      await client.query(sql, params);
      return null;
    } catch (error) {
      return errorCode(error) ?? "unknown";
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
    }
  });
}

async function seedMatrixData(): Promise<void> {
  await withOwner(async (db) => {
    // Remove anything left by an earlier interrupted run for the two test orgs.
    for (const table of DELETE_ORDER) {
      await db.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [
        [ORG_A, ORG_B],
      ]);
    }
    await db.query("DROP TABLE IF EXISTS sales.matrix_should_not_exist");
    await db.query("DROP TABLE IF EXISTS staging.matrix_should_not_exist");

    // Every row carries a company marker so a leak is easy to spot in text,
    // structured output and raw rows. The two companies reuse the same ids
    // (9001, 9002) on purpose: composite keys include org_id, and reusing ids
    // makes a missing company predicate obvious.
    await db.query(
      `INSERT INTO sales.customers (org_id, customer_id, name, email, city) VALUES
         ($1, 9001, 'Matrix A Customer', 'matrix-a@example.test', 'Karachi'),
         ($2, 9001, 'Matrix B Customer', 'matrix-b@example.test', 'Lahore'),
         ($2, 9002, 'Matrix B Second Customer', 'matrix-b2@example.test', 'Multan')`,
      [ORG_A, ORG_B],
    );
    await db.query(
      `INSERT INTO sales.categories (org_id, category_id, name, description) VALUES
         ($1, 9001, 'MATRIX-A Category', 'Marker category for org-a'),
         ($2, 9001, 'MATRIX-B Category', 'Marker category for org-b')`,
      [ORG_A, ORG_B],
    );
    // org-a's second product is 9010, so product id 9002 exists for org-b
    // only (used later to prove another company's id looks "not found").
    await db.query(
      `INSERT INTO sales.products (org_id, product_id, product_name, category_id, current_price) VALUES
         ($1, 9001, 'MATRIX-A Widget', 9001, 100.00),
         ($1, 9010, 'MATRIX-A Gadget', 9001, 50.00),
         ($2, 9001, 'MATRIX-B Widget', 9001, 250.00),
         ($2, 9002, 'MATRIX-B Gadget', 9001, 75.50)`,
      [ORG_A, ORG_B],
    );
    await db.query(
      `INSERT INTO sales.orders (org_id, order_id, order_ref, order_date, customer_id) VALUES
         ($1, 9001, 'SO-2026-9001', '2026-02-10', 9001),
         ($2, 9001, 'SO-2026-9001', '2026-02-12', 9001)`,
      [ORG_A, ORG_B],
    );
    await db.query(
      `INSERT INTO sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES
         ($1, 9001, 1, 9001, 2, 100.00),
         ($2, 9001, 1, 9001, 3, 250.00)`,
      [ORG_A, ORG_B],
    );
    await db.query(
      `INSERT INTO staging.flat_sales (
         id, org_id, order_ref, order_date, customer_name, customer_email,
         customer_city, product_name, category_name, unit_price, quantity
       ) VALUES
         (9001, $1, 'SO-2026-9001', '2026-02-10', 'Matrix A Customer',
          'matrix-a@example.test', 'Karachi', 'MATRIX-A Widget', 'MATRIX-A Category', 100.00, 2),
         (9002, $2, 'SO-2026-9001', '2026-02-12', 'Matrix B Customer',
          'matrix-b@example.test', 'Lahore', 'MATRIX-B Widget', 'MATRIX-B Category', 250.00, 3)`,
      [ORG_A, ORG_B],
    );
    await db.query(
      `INSERT INTO staging.flat_sales_1nf (
         id, org_id, order_ref, order_date, customer_name, customer_email,
         customer_city, product_name, category_name, unit_price, quantity
       ) VALUES
         (9001, $1, 'SO-2026-9001', '2026-02-10', 'Matrix A Customer',
          'matrix-a@example.test', 'Karachi', 'MATRIX-A Widget', 'MATRIX-A Category', 100.00, 2),
         (9002, $2, 'SO-2026-9001', '2026-02-12', 'Matrix B Customer',
          'matrix-b@example.test', 'Lahore', 'MATRIX-B Widget', 'MATRIX-B Category', 250.00, 3)`,
      [ORG_A, ORG_B],
    );
    // Per-company settings row (currency, fiscal year, threshold)
    await db.query(
      `INSERT INTO sales.company_settings (org_id, currency, fiscal_year_start, sales_threshold, created_at, updated_at) VALUES
         ($1, 'USD', 1, 0, CURRENT_DATE, CURRENT_DATE),
         ($2, 'EUR', 1, 1000, CURRENT_DATE, CURRENT_DATE)`,
      [ORG_A, ORG_B],
    );
  });
}

async function cleanupMatrixData(): Promise<void> {
  await withOwner(async (db) => {
    for (const table of DELETE_ORDER) {
      await db.query(`DELETE FROM ${table} WHERE org_id = ANY($1::text[])`, [
        [ORG_A, ORG_B],
      ]);
    }
    await db.query("DROP TABLE IF EXISTS sales.matrix_should_not_exist");
    await db.query("DROP TABLE IF EXISTS staging.matrix_should_not_exist");
  });
}

// ---------------------------------------------------------------------------
// MCP tool helpers: a real McpServer + Client over an in-memory transport
// ---------------------------------------------------------------------------

interface ToolResult {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

interface ToolSession {
  client: McpClient;
  close: () => Promise<void>;
}

async function openTools(identity: Identity): Promise<ToolSession> {
  const tenant: TenantContext = { orgId: identity.orgId, userId: identity.userId, role: "admin", tier: "shared" };
  const server = new McpServer({ name: "matrix-test-server", version: "0.0.0" });
  registerSalesTools(server, identity, tenant);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new McpClient({ name: "matrix-test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    },
  };
}

async function callTool(
  session: ToolSession,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolResult> {
  const result = await session.client.callTool({ name, arguments: args });
  return result as unknown as ToolResult;
}

function textOf(result: ToolResult): string {
  return (
    result.content
      ?.filter((item) => item.type === "text")
      .map((item) => item.text ?? "")
      .join("\n") ?? ""
  );
}

function payloadOf(result: ToolResult): string {
  return JSON.stringify({
    text: textOf(result),
    structuredContent: result.structuredContent ?? null,
  });
}

function expectOk(result: ToolResult): void {
  expect(result.isError, `tool returned an error: ${textOf(result)}`).not.toBe(true);
}

function expectNoMarkers(result: ToolResult, company: "A" | "B"): void {
  const payload = payloadOf(result);
  for (const marker of OTHER_COMPANY_MARKERS[company]) {
    expect(payload, `found other-company marker ${marker}`).not.toMatch(marker);
  }
}

async function rows<T extends QueryResultRow>(
  client: PgClient,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const result = await client.query<T>(sql, params);
  return result.rows;
}

// ---------------------------------------------------------------------------
// Shared sessions
// ---------------------------------------------------------------------------

let toolsA: ToolSession;
let toolsB: ToolSession;

beforeAll(async () => {
  if (CONNECTOR_URL.length === 0) {
    throw new Error("HYPERDRIVE is not configured for the matrix (check test setup).");
  }
  if (OWNER_URL.length === 0) {
    throw new Error(
      "DATABASE_URL_OWNER is missing. Put it in .dev.vars and run `npm run test:matrix`.",
    );
  }
  connectorClient = new PgClient({ connectionString: CONNECTOR_URL });
  ownerClient = new PgClient({ connectionString: OWNER_URL });
  await Promise.all([connectorClient.connect(), ownerClient.connect()]);
  await seedMatrixData();
  toolsA = await openTools(IDENTITY_A);
  toolsB = await openTools(IDENTITY_B);
});

afterAll(async () => {
  await toolsA?.close();
  await toolsB?.close();
  if (OWNER_URL.length > 0) await cleanupMatrixData();
  await connectorClient?.end().catch(() => undefined);
  await ownerClient?.end().catch(() => undefined);
});

// ---------------------------------------------------------------------------
// 1. Catalog and roles
// ---------------------------------------------------------------------------

describe("data matrix: catalog and roles", () => {
  it("connects as stockroom_connector, without superuser or BYPASSRLS", async () => {
    const [role] = await withConnector((client) =>
      rows<{ role: string; superuser: boolean; bypassrls: boolean }>(
        client,
        `SELECT current_user AS role,
                (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser,
                (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypassrls`,
      ),
    );
    expect(role).toEqual({
      role: "stockroom_connector",
      superuser: false,
      bypassrls: false,
    });

    // The same role is in force for the tools' own connection helper.
    const inside = await forTenant(IDENTITY_A, (db) =>
      db.metadata<{ role: string }>("SELECT current_user AS role"),
    );
    expect(inside[0]?.role).toBe("stockroom_connector");
  });

  it("has row-level security enabled AND forced on every sales and staging table", async () => {
    const tableRows = await withConnector((client) =>
      rows<{ schema: string; table: string; enabled: boolean; forced: boolean }>(
        client,
        `SELECT n.nspname AS schema,
                c.relname AS table,
                c.relrowsecurity AS enabled,
                c.relforcerowsecurity AS forced
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('r', 'p')
           AND n.nspname IN ('sales', 'staging')
         ORDER BY n.nspname, c.relname`,
      ),
    );

    const expected = BUSINESS_TABLES.map(({ schema, table }) => `${schema}.${table}`).sort();
    expect(tableRows.map((row) => `${row.schema}.${row.table}`)).toEqual(expected);
    for (const row of tableRows) {
      expect(row.enabled, `${row.schema}.${row.table} must ENABLE ROW LEVEL SECURITY`).toBe(true);
      expect(row.forced, `${row.schema}.${row.table} must FORCE ROW LEVEL SECURITY`).toBe(true);
    }
  });

  it("pins every policy's USING and WITH CHECK to app.tenant_id and org_id", async () => {
    const policyRows = await withConnector((client) =>
      rows<{
        schemaname: string;
        tablename: string;
        policyname: string;
        permissive: string;
        roles: string[];
        cmd: string;
        qual: string | null;
        with_check: string | null;
      }>(
        client,
        `SELECT schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check
         FROM pg_policies
         WHERE schemaname IN ('sales', 'staging')
         ORDER BY schemaname, tablename, policyname`,
      ),
    );

    const covered = new Set<string>();
    for (const policy of policyRows) {
      const where = `${policy.schemaname}.${policy.tablename} policy ${policy.policyname}`;
      const appliesToConnector =
        policy.roles.includes("stockroom_connector") || policy.roles.includes("public");

      // A policy for another role does not widen the connector's view, but
      // any policy that does apply must name both the company column and the
      // transaction setting in both directions (a missing WITH CHECK lets a
      // row for another company be written; a missing qual lets it be read).
      for (const expression of [policy.qual, policy.with_check]) {
        expect(expression, `${where} must have USING and WITH CHECK`).not.toBeNull();
        expect(expression ?? "", `${where} must read org_id`).toMatch(/org_id/);
        expect(expression ?? "", `${where} must read app.tenant_id`).toMatch(/app\.tenant_id/);
      }
      expect(policy.qual ?? "", `${where} USING must compare org_id`).toMatch(
        /org_id\s*=\s*current_setting\('app\.tenant_id'/,
      );
      expect(policy.with_check ?? "", `${where} WITH CHECK must compare org_id`).toMatch(
        /org_id\s*=\s*current_setting\('app\.tenant_id'/,
      );
      // A permissive policy without a real check (true / 1=1) would widen the
      // connector's access; every policy must be the tenant policy.
      expect(policy.qual ?? "", `${where} must not be trivially true`).not.toMatch(
        /\(\s*true\s*\)|\(\s*1\s*=\s*1\s*\)/i,
      );
      expect(policy.with_check ?? "", `${where} must not be trivially true`).not.toMatch(
        /\(\s*true\s*\)|\(\s*1\s*=\s*1\s*\)/i,
      );

      if (appliesToConnector) {
        expect(policy.permissive, `${where} should be permissive with a real check`).toBe(
          "PERMISSIVE",
        );
        covered.add(`${policy.schemaname}.${policy.tablename}`);
      }
    }

    for (const table of TABLE_NAMES) {
      expect(covered.has(table), `${table} needs a policy for stockroom_connector`).toBe(true);
    }
  });

  it("has no SECURITY DEFINER function the connector can execute", async () => {
    const definerRows = await withConnector((client) =>
      rows<{ schema: string; name: string }>(
        client,
        `SELECT n.nspname AS schema, p.proname AS name
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE p.prosecdef
           AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND n.nspname NOT LIKE 'pg_toast%'
           AND has_function_privilege(current_user, p.oid, 'EXECUTE')
         ORDER BY 1, 2`,
      ),
    );
    expect(definerRows).toEqual([]);

    const definerInBusinessSchemas = await withConnector((client) =>
      rows<{ schema: string; name: string }>(
        client,
        `SELECT n.nspname AS schema, p.proname AS name
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE p.prosecdef AND n.nspname IN ('sales', 'staging')
         ORDER BY 1, 2`,
      ),
    );
    expect(definerInBusinessSchemas).toEqual([]);
  });

  it("has no view or materialized view the connector can read without security_invoker", async () => {
    const viewRows = await withConnector((client) =>
      rows<{
        schema: string;
        name: string;
        kind: string;
        options: string[] | null;
        readable: boolean;
      }>(
        client,
        `SELECT n.nspname AS schema,
                c.relname AS name,
                c.relkind AS kind,
                c.reloptions AS options,
                has_table_privilege(current_user, c.oid, 'SELECT') AS readable
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('v', 'm')
           AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND n.nspname NOT LIKE 'pg_toast%'
         ORDER BY 1, 2`,
      ),
    );

    const offending = viewRows.filter((view) => {
      if (!view.readable) return false;
      if (view.kind === "m") return true; // matviews cannot enforce RLS or security_invoker
      return !(view.options ?? []).includes("security_invoker=true");
    });
    expect(offending).toEqual([]);

    // The business schemas themselves must hold no views or matviews at all.
    expect(viewRows.filter((view) => ["sales", "staging"].includes(view.schema))).toEqual([]);
  });

  it("grants TRUNCATE to neither the connector nor the owner on any business table", async () => {
    const privilegeRows = await withConnector((client) =>
      rows<{
        table: string;
        connector_can_truncate: boolean;
        owner_can_truncate: boolean;
      }>(
        client,
        `SELECT t.name AS table,
                has_table_privilege('stockroom_connector', t.name, 'TRUNCATE') AS connector_can_truncate,
                has_table_privilege('neondb_owner', t.name, 'TRUNCATE') AS owner_can_truncate
         FROM unnest($1::text[]) AS t(name)
         ORDER BY t.name`,
        [TABLE_NAMES],
      ),
    );

    expect(privilegeRows.map((row) => row.table)).toEqual([...TABLE_NAMES].sort());
    for (const row of privilegeRows) {
      expect(row.connector_can_truncate, `stockroom_connector must not TRUNCATE ${row.table}`).toBe(
        false,
      );
      expect(row.owner_can_truncate, `neondb_owner must not TRUNCATE ${row.table}`).toBe(false);
    }
  });

  it("refuses CREATE TABLE for the connector in both business schemas", async () => {
    for (const schema of ["sales", "staging"]) {
      const code = await refusedWriteCode(
        ORG_A,
        `CREATE TABLE ${schema}.matrix_should_not_exist (id integer)`,
      );
      expect(code, `CREATE TABLE in ${schema} must be refused with 42501`).toBe("42501");
    }
  });
});

// ---------------------------------------------------------------------------
// 2. No company set: fails closed
// ---------------------------------------------------------------------------

describe("data matrix: no tenant set", () => {
  it("returns zero rows from every table when app.tenant_id is not set", async () => {
    await withConnector(async (client) => {
      await client.query("BEGIN");
      try {
        const current = await client.query<{ tenant: string | null }>(
          "SELECT current_setting('app.tenant_id', true) AS tenant",
        );
        expect([null, ""]).toContain(current.rows[0]?.tenant ?? null);

        for (const { schema, table } of BUSINESS_TABLES) {
          const result = await client.query<{ count: number }>(
            `SELECT count(*)::int AS count FROM ${schema}.${table}`,
          );
          expect(result.rows[0]?.count, `${schema}.${table} must return no rows without a tenant`).toBe(0);
        }
      } finally {
        await client.query("ROLLBACK");
      }
    });
  });
});

// ---------------------------------------------------------------------------
// 3. One company at a time: RLS alone filters every table
// ---------------------------------------------------------------------------

describe("data matrix: company isolation on every table", () => {
  for (const company of ["A", "B"] as const) {
    it(`org-${company.toLowerCase()} sees only its own rows in every table, even with no WHERE clause`, async () => {
      const orgId = company === "A" ? ORG_A : ORG_B;
      // Markers of the OTHER company: none may appear in this company's rows.
      const forbidden = OTHER_COMPANY_MARKERS[company];
      const expectedCounts = Object.fromEntries(
        BUSINESS_TABLES.map(({ schema, table, countA, countB }) => [
          `${schema}.${table}`,
          company === "A" ? countA : countB,
        ]),
      );

      await withRawTenant(orgId, async (client) => {
        for (const { schema, table } of BUSINESS_TABLES) {
          const name = `${schema}.${table}`;
          const result = await client.query(
            `SELECT * FROM ${schema}.${table} ORDER BY org_id`,
          );
          expect(result.rows.length, `${name} should return only org-${company.toLowerCase()}'s rows`).toBe(
            expectedCounts[name],
          );
          for (const row of result.rows) {
            expect(row.org_id, `${name} returned a row for ${String(row.org_id)}`).toBe(orgId);
          }
          const serialised = JSON.stringify(result.rows);
          for (const marker of forbidden) {
            expect(serialised, `${name} leaked ${marker}`).not.toMatch(marker);
          }
        }
      });
    });
  }
});

// ---------------------------------------------------------------------------
// 4. Cross-company writes are refused by WITH CHECK
// ---------------------------------------------------------------------------

describe("data matrix: cross-company writes", () => {
  it("refuses an INSERT for another company on every table with SQLSTATE 42501", async () => {
    // Each attempt is made while app.tenant_id = org-a and tries to insert an
    // org-b row. Rows reference org-b parents that exist, so the only thing
    // that can refuse them is the policy's WITH CHECK.
    const attempts: Array<{ table: string; sql: string; params: unknown[] }> = [
      {
        table: "sales.customers",
        sql: `INSERT INTO sales.customers (org_id, customer_id, name, email, city)
              VALUES ('org-b', 9999, 'Matrix Cross Customer', 'matrix-cross-9999@example.test', 'Lahore')`,
        params: [],
      },
      {
        table: "sales.categories",
        sql: `INSERT INTO sales.categories (org_id, category_id, name, description)
              VALUES ('org-b', 9999, 'MATRIX-B Cross Category', 'Cross-company attempt')`,
        params: [],
      },
      {
        table: "sales.products",
        sql: `INSERT INTO sales.products (org_id, product_id, product_name, category_id, current_price)
              VALUES ('org-b', 9999, 'MATRIX-B Cross Product', 9001, 1.00)`,
        params: [],
      },
      {
        table: "sales.orders",
        sql: `INSERT INTO sales.orders (org_id, order_id, order_ref, order_date, customer_id)
              VALUES ('org-b', 9999, 'SO-2026-9999', '2026-04-01', 9001)`,
        params: [],
      },
      {
        table: "sales.order_items",
        sql: `INSERT INTO sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
              VALUES ('org-b', 9001, 99, 9001, 1, 1.00)`,
        params: [],
      },
      {
        table: "staging.flat_sales",
        sql: `INSERT INTO staging.flat_sales (
                id, org_id, order_ref, order_date, customer_name, customer_email,
                customer_city, product_name, category_name, unit_price, quantity
              ) VALUES (
                9999, 'org-b', 'SO-2026-9999', '2026-04-01', 'Matrix Cross Customer',
                'matrix-cross-9999@example.test', 'Lahore', 'MATRIX-B Cross Product',
                'MATRIX-B Category', 1.00, 1
              )`,
        params: [],
      },
      {
        table: "staging.flat_sales_1nf",
        sql: `INSERT INTO staging.flat_sales_1nf (
                id, org_id, order_ref, order_date, customer_name, customer_email,
                customer_city, product_name, category_name, unit_price, quantity
              ) VALUES (
                9999, 'org-b', 'SO-2026-9001', '2026-04-01', 'Matrix Cross Customer',
                'matrix-cross-9999@example.test', 'Lahore', 'MATRIX-B Cross Product',
                'MATRIX-B Category', 1.00, 1
              )`,
        params: [],
      },
    ];

    for (const attempt of attempts) {
      const code = await refusedWriteCode(ORG_A, attempt.sql, attempt.params);
      expect(code, `${attempt.table} must refuse an org-b row with 42501`).toBe("42501");
    }
  });

  it("refuses changing one of its own rows to another company, and cannot touch org-b's rows", async () => {
    // org-a's order is visible under org-a, so this UPDATE targets a row; the
    // new org_id = 'org-b' violates WITH CHECK.
    const code = await refusedWriteCode(
      ORG_A,
      "UPDATE sales.orders SET org_id = 'org-b' WHERE order_id = 9001",
    );
    expect(code).toBe("42501");

    // org-b's row is invisible under org-a: UPDATE and DELETE report 0 rows.
    await withRawTenant(ORG_A, async (client) => {
      const updated = await client.query(
        "UPDATE sales.orders SET order_ref = 'SO-2026-HACKED' WHERE org_id = 'org-b'",
      );
      expect(updated.rowCount).toBe(0);
      const deleted = await client.query(
        "DELETE FROM sales.order_items WHERE org_id = 'org-b'",
      );
      expect(deleted.rowCount).toBe(0);
    });

    // org-b's seeded order is untouched.
    const stillThere = await withRawTenant(ORG_B, async (client) => {
      const result = await client.query<{ order_ref: string }>(
        "SELECT order_ref FROM sales.orders WHERE order_id = 9001",
      );
      return result.rows;
    });
    expect(stillThere).toEqual([{ order_ref: "SO-2026-9001" }]);
  });
});

// ---------------------------------------------------------------------------
// 5. Alternating companies on one reused connection
// ---------------------------------------------------------------------------

describe("data matrix: one connection, alternating companies", () => {
  it("never leaks the previous company's setting across 100 alternating transactions", async () => {
    // One raw pg connection, 100 transactions alternating org-a and org-b.
    // Each transaction ends with COMMIT, then the same batch immediately checks
    // that app.tenant_id is gone and a query with no WHERE clause sees nothing.
    //
    // The SQL statements are sent as one simple-query batch per 10 transactions
    // so this stays fast over a slow link. The only values interpolated are the
    // two hard-coded test org ids below, never user input.
    const TRANSACTIONS = 100;
    const TRANSACTIONS_PER_BATCH = 10;

    await withConnector(async (client) => {
      for (
        let batchStart = 0;
        batchStart < TRANSACTIONS;
        batchStart += TRANSACTIONS_PER_BATCH
      ) {
        const statements: string[] = [];
        const expected: Array<{ index: number; tenant: string }> = [];

        for (let index = batchStart; index < batchStart + TRANSACTIONS_PER_BATCH; index++) {
          const tenant = index % 2 === 0 ? ORG_A : ORG_B;
          const other = tenant === ORG_A ? ORG_B : ORG_A;
          statements.push(`
            BEGIN;
            SELECT set_config('app.tenant_id', '${tenant}', true);
            SELECT count(*) FILTER (WHERE org_id = '${tenant}')::int AS own,
                   count(*) FILTER (WHERE org_id = '${other}')::int AS other,
                   count(*)::int AS total
            FROM sales.orders;
            COMMIT;
            SELECT current_setting('app.tenant_id', true) AS tenant,
                   (SELECT count(*)::int FROM sales.orders) AS visible;
          `);
          expected.push({ index, tenant });
        }

        const results = (await client.query(statements.join("\n"))) as unknown as Array<{
          rows: Array<Record<string, unknown>>;
        }>;
        // Five results per transaction: BEGIN, set_config, counts, COMMIT, after.
        expect(results.length).toBe(expected.length * 5);

        expected.forEach(({ index, tenant }, position) => {
          const base = position * 5;
          const inside = results[base + 2]?.rows[0];
          const after = results[base + 4]?.rows[0];
          expect(inside, `transaction ${index} as ${tenant}`).toEqual({
            own: 1,
            other: 0,
            total: 1,
          });
          expect([null, ""], `transaction ${index} left app.tenant_id set`).toContain(
            after?.tenant ?? null,
          );
          expect(after?.visible, `transaction ${index} leaked rows after COMMIT`).toBe(0);
        });
      }
    });
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 6. Every tool, and every company
// ---------------------------------------------------------------------------

describe("data matrix: every tool as org-a", () => {
  it("describe_schema reports only org-a's row counts and columns", async () => {
    const result = await callTool(toolsA, "describe_schema", {});
    expectOk(result);
    expectNoMarkers(result, "A");

    const tables = result.structuredContent?.tables as Array<{
      schema: string;
      name: string;
      rowCount: number;
    }>;
    const counts = Object.fromEntries(
      tables.map((table) => [`${table.schema}.${table.name}`, table.rowCount]),
    );
    expect(counts["sales.customers"]).toBe(1);
    expect(counts["sales.categories"]).toBe(1);
    expect(counts["sales.products"]).toBe(2);
    expect(counts["sales.orders"]).toBe(1);
    expect(counts["sales.order_items"]).toBe(1);
    expect(counts["staging.flat_sales"]).toBe(1);
  });

  it("answer_business_question answers every question from org-a's rows only", async () => {
    const questions = [
      "monthly_revenue",
      "top_products",
      "top_customers",
      "revenue_by_category",
      "revenue_by_city",
      "average_order_value",
      "repeat_customers",
      "best_selling_products",
      "customer_orders",
      "monthly_growth",
    ] as const;

    // The questions are independent read-only calls, so run them together:
    // each still gets its own forTenant() transaction and connection.
    const answered = await Promise.all(
      questions.map(async (question) => {
        const args: Record<string, unknown> = { question, limit: 50 };
        if (question === "customer_orders") args.customer = "Matrix A Customer";
        return { question, result: await callTool(toolsA, "answer_business_question", args) };
      }),
    );

    for (const { question, result } of answered) {
      expectOk(result);
      expectNoMarkers(result, "A");

      // The baseline org-a order exists, so the questions that summarize it
      // must return rows: an empty result would mean the tool query ran
      // outside forTenant() (or with the wrong company).
      if (
        [
          "monthly_revenue",
          "top_products",
          "top_customers",
          "revenue_by_category",
          "revenue_by_city",
          "average_order_value",
          "best_selling_products",
          "customer_orders",
        ].includes(question)
      ) {
        expect(
          Number(result.structuredContent?.rowCount ?? 0),
          `${question} should return org-a's baseline order`,
        ).toBeGreaterThan(0);
      }
    }

    const topProducts = answered.find((item) => item.question === "top_products")?.result;
    expect(topProducts).toBeDefined();
    expect(payloadOf(topProducts as ToolResult)).toContain("MATRIX-A Widget");
    expect(payloadOf(topProducts as ToolResult)).not.toMatch(/MATRIX-B|250/);
  });

  it("compare_designs compares both designs from org-a's rows only", async () => {
    const comparisons = ["revenue_by_city", "top_products", "customer_totals"] as const;
    const results = await Promise.all(
      comparisons.map(async (comparison) => ({
        comparison,
        result: await callTool(toolsA, "compare_designs", { comparison, limit: 50 }),
      })),
    );

    for (const { comparison, result } of results) {
      expectOk(result);
      expectNoMarkers(result, "A");
      const structured = result.structuredContent as {
        flat: { total: number; rows: Array<Record<string, unknown>> };
        normalized: { total: number; rows: Array<Record<string, unknown>> };
      };
      expect(structured.flat.total, `${comparison} flat total`).toBe(200);
      expect(structured.normalized.total, `${comparison} normalized total`).toBe(200);
      expect(structured.normalized.rows.length, `${comparison} normalized rows`).toBe(1);
    }
  });

  it("list_orders pages org-a's orders and never matches org-b's customers or products", async () => {
    const [page, byForeignCustomer, byForeignProduct, byOwnProduct, pageB] =
      await Promise.all([
        callTool(toolsA, "list_orders", { limit: 50 }),
        callTool(toolsA, "list_orders", { customer: "matrix-b@example.test" }),
        callTool(toolsA, "list_orders", { product: "MATRIX-B Widget" }),
        callTool(toolsA, "list_orders", {
          from: "2026-02-01",
          to: "2026-02-28",
          customer: "Matrix A",
          product: "Widget",
        }),
        callTool(toolsB, "list_orders", { limit: 50 }),
      ]);
    expectOk(page);
    expectNoMarkers(page, "A");
    const orders = page.structuredContent?.orders as Array<{
      order_id: number;
      order_ref: string;
      customer: string;
      lines: number;
      units: number;
      total: number;
    }>;
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({
      order_id: 9001,
      order_ref: "SO-2026-9001",
      customer: "Matrix A Customer",
      lines: 1,
      units: 2,
      total: 200,
    });
    expect(page.structuredContent?.hasMore).toBe(false);
    expect(page.structuredContent?.nextCursor).toBeNull();

    // Filtering by org-b's markers must return an empty page, not org-b's order.
    expectOk(byForeignCustomer);
    expect(byForeignCustomer.structuredContent?.orders).toEqual([]);
    expect(byForeignCustomer.structuredContent?.hasMore).toBe(false);

    expectOk(byForeignProduct);
    expect(byForeignProduct.structuredContent?.orders).toEqual([]);

    // Own filters still find the order.
    expectOk(byOwnProduct);
    expect((byOwnProduct.structuredContent?.orders as unknown[]).length).toBe(1);
    expect(byOwnProduct.structuredContent?.nextCursor).toBeNull();

    // org-b sees only its own order (total 750, units 3).
    expectOk(pageB);
    expectNoMarkers(pageB, "B");
    const ordersB = pageB.structuredContent?.orders as Array<{
      customer: string;
      total: number;
      units: number;
    }>;
    expect(ordersB).toHaveLength(1);
    expect(ordersB[0]).toMatchObject({ customer: "Matrix B Customer", total: 750, units: 3 });
  });

  it("get_sales_summary sums org-a's rows by month, product and customer", async () => {
    const [byMonth, byProduct, byCustomer, byProductB] = await Promise.all([
      callTool(toolsA, "get_sales_summary", { by: "month" }),
      callTool(toolsA, "get_sales_summary", { by: "product" }),
      callTool(toolsA, "get_sales_summary", { by: "customer" }),
      callTool(toolsB, "get_sales_summary", { by: "product" }),
    ]);

    expectOk(byMonth);
    expectNoMarkers(byMonth, "A");
    expect(byMonth.structuredContent?.rows).toEqual([
      { month: "2026-02", orders: 1, units: 2, revenue: 200 },
    ]);
    expect(byMonth.structuredContent?.totals).toEqual({
      orders: 1,
      units: 2,
      revenue: 200,
      averageOrderValue: 200,
    });

    expectOk(byProduct);
    expectNoMarkers(byProduct, "A");
    expect(byProduct.structuredContent?.rows).toEqual([
      { product: "MATRIX-A Widget", orders: 1, units: 2, revenue: 200 },
    ]);

    expectOk(byCustomer);
    expectNoMarkers(byCustomer, "A");
    expect(byCustomer.structuredContent?.rows).toEqual([
      { customer: "Matrix A Customer", city: "Karachi", orders: 1, units: 2, revenue: 200 },
    ]);

    // Org-b's summaries contain org-b's numbers, never org-a's.
    expectOk(byProductB);
    expectNoMarkers(byProductB, "B");
    expect(byProductB.structuredContent?.rows).toEqual([
      { product: "MATRIX-B Widget", orders: 1, units: 3, revenue: 750 },
    ]);
  });

  it("create_order gives identical 'not found' errors for other-company and nonexistent customers and products", async () => {
    const validItems = [{ product: "MATRIX-A Widget", quantity: 1 }];

    const customerInputs = [
      "matrix-b@example.test", // org-b customer email
      "no-such-customer@example.test", // nothing
      "Matrix B Customer", // org-b customer name
      "No Such Customer", // nothing
      "9002", // org-b-only customer id
      "999999", // nothing
    ];
    const customerResults = await Promise.all(
      customerInputs.map(async (customer) => ({
        customer,
        result: await callTool(toolsA, "create_order", { customer, items: validItems }),
      })),
    );
    const customerMessages: string[] = [];
    for (const { customer, result } of customerResults) {
      expect(result.isError, `customer "${customer}" must be refused`).toBe(true);
      const message = textOf(result);
      expect(message).toContain("No matching customer exists in your company");
      expect(message).toContain("Nothing was created");
      expect(message, "the error must not echo the submitted value").not.toContain(customer);
      expect(message).not.toMatch(/Matrix B|matrix-b/i);
      customerMessages.push(message);
    }
    // Missing and other-company look exactly the same.
    expect(new Set(customerMessages).size).toBe(1);

    const productInputs = [
      "MATRIX-B Widget", // org-b product name
      "No Such Product", // nothing
      "9002", // org-b-only product id
      "999999", // nothing
    ];
    const productResults = await Promise.all(
      productInputs.map(async (product) => ({
        product,
        result: await callTool(toolsA, "create_order", {
          customer: "Matrix A Customer",
          items: [{ product, quantity: 1 }],
        }),
      })),
    );
    const productMessages: string[] = [];
    for (const { product, result } of productResults) {
      expect(result.isError, `product "${product}" must be refused`).toBe(true);
      const message = textOf(result);
      expect(message).toContain("No matching product exists in your company's catalog");
      expect(message).toContain("Nothing was created");
      expect(message, "the error must not echo the submitted value").not.toContain(product);
      expect(message).not.toMatch(/MATRIX-B|Matrix B/i);
      productMessages.push(message);
    }
    expect(new Set(productMessages).size).toBe(1);

    // Nothing was written by any of the refused attempts.
    const countRows = await withRawTenant(ORG_A, (client) =>
      rows<{ orders: number; lines: number }>(
        client,
        `SELECT (SELECT count(*)::int FROM sales.orders) AS orders,
                (SELECT count(*)::int FROM sales.order_items) AS lines`,
      ),
    );
    expect(countRows[0]).toEqual({ orders: 1, lines: 1 });
  });

  it("create_order rejects a duplicate product and writes nothing", async () => {
    const result = await callTool(toolsA, "create_order", {
      customer: "Matrix A Customer",
      items: [
        { product: "MATRIX-A Widget", quantity: 1 },
        { product: 9001, quantity: 2 },
      ],
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("same product appears more than once");
    expect(textOf(result)).toContain("Nothing was created");

    const countRows = await withRawTenant(ORG_A, (client) =>
      rows<{ orders: number }>(
        client,
        "SELECT count(*)::int AS orders FROM sales.orders",
      ),
    );
    expect(countRows[0]?.orders).toBe(1);
  });

  let createdOrderId = 0;
  let createdOrderRef = "";

  it("create_order writes the order and its lines in one transaction, copying current prices", async () => {
    const result = await callTool(toolsA, "create_order", {
      customer: "Matrix A Customer",
      orderDate: "2026-03-05",
      items: [
        { product: "MATRIX-A Widget", quantity: 3 },
        { product: 9010, quantity: 2 },
      ],
    });
    expectOk(result);
    expectNoMarkers(result, "A");

    const order = result.structuredContent as {
      order_id: number;
      order_ref: string;
      order_date: string;
      customer_id: number;
      customer: string;
      items: Array<{
        line_no: number;
        product_id: number;
        product: string;
        quantity: number;
        unit_price: number;
        line_total: number;
      }>;
      units: number;
      total: number;
    };

    createdOrderId = order.order_id;
    createdOrderRef = order.order_ref;
    expect(createdOrderId).toBeGreaterThan(0);
    expect(createdOrderRef).toBe(`SO-2026-${String(createdOrderId).padStart(4, "0")}`);
    expect(order.customer_id).toBe(9001);
    expect(order.customer).toBe("Matrix A Customer");
    expect(order.order_date).toBe("2026-03-05");
    expect(order.items).toEqual([
      {
        line_no: 1,
        product_id: 9001,
        product: "MATRIX-A Widget",
        quantity: 3,
        unit_price: 100,
        line_total: 300,
      },
      {
        line_no: 2,
        product_id: 9010,
        product: "MATRIX-A Gadget",
        quantity: 2,
        unit_price: 50,
        line_total: 100,
      },
    ]);
    expect(order.units).toBe(5);
    expect(order.total).toBe(400);
    expect(textOf(result)).toContain(createdOrderRef);

    // Both rows are in the database, with unit_price copied from products.
    const stored = await withRawTenant(ORG_A, (client) =>
      rows<{ order_id: number; order_ref: string; total: number }>(
        client,
        `SELECT o.order_id::int AS order_id,
                o.order_ref AS order_ref,
                round(sum(oi.quantity * oi.unit_price)::numeric, 2)::float8 AS total
         FROM sales.orders o
         JOIN sales.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1 AND o.order_id = $2
         GROUP BY o.order_id, o.order_ref`,
        [ORG_A, createdOrderId],
      ),
    );
    expect(stored).toEqual([
      { order_id: createdOrderId, order_ref: createdOrderRef, total: 400 },
    ]);
  });

  it("keeps the created order invisible to org-b and visible to org-a", async () => {
    // These are all read-only, so run them together: org-b's list and summary
    // must not contain the order, raw SQL as org-b cannot see its rows, and
    // org-a's list and summary must include it.
    const [listB, summaryB, rawB, listA, summaryA] = await Promise.all([
      callTool(toolsB, "list_orders", { limit: 50 }),
      callTool(toolsB, "get_sales_summary", { by: "month" }),
      withRawTenant(ORG_B, async (client) => {
        const orders = await client.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM sales.orders WHERE order_id = $1",
          [createdOrderId],
        );
        const items = await client.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM sales.order_items WHERE order_id = $1",
          [createdOrderId],
        );
        return { orders: orders.rows[0]?.count, items: items.rows[0]?.count };
      }),
      callTool(toolsA, "list_orders", { limit: 50 }),
      callTool(toolsA, "get_sales_summary", { by: "customer" }),
    ]);

    // org-b's list does not contain it, and org-b's totals are unchanged.
    expectOk(listB);
    expectNoMarkers(listB, "B");
    const ordersB = listB.structuredContent?.orders as Array<{ order_id: number; order_ref: string }>;
    expect(ordersB.map((order) => order.order_id)).toEqual([9001]);
    expect(JSON.stringify(ordersB)).not.toContain(createdOrderRef);

    expectOk(summaryB);
    expectNoMarkers(summaryB, "B");
    expect(summaryB.structuredContent?.totals).toEqual({
      orders: 1,
      units: 3,
      revenue: 750,
      averageOrderValue: 750,
    });

    // Even raw SQL as org-b cannot see the new order or its lines.
    expect(rawB).toEqual({ orders: 0, items: 0 });

    // org-a's list has the new order first (newest date) with the right totals.
    expectOk(listA);
    expectNoMarkers(listA, "A");
    const ordersA = listA.structuredContent?.orders as Array<{
      order_id: number;
      order_ref: string;
      total: number;
      units: number;
      lines: number;
    }>;
    expect(ordersA.map((order) => order.order_id)).toEqual([createdOrderId, 9001]);
    expect(ordersA[0]).toMatchObject({
      order_id: createdOrderId,
      order_ref: createdOrderRef,
      total: 400,
      units: 5,
      lines: 2,
    });

    // org-a's summary includes both orders.
    expectOk(summaryA);
    expectNoMarkers(summaryA, "A");
    expect(summaryA.structuredContent?.totals).toEqual({
      orders: 2,
      units: 7,
      revenue: 600,
      averageOrderValue: 300,
    });
  });

  it("copies the price at sale time: a later catalog price change leaves the old order alone", async () => {
    // Change the catalog price of MATRIX-A Widget for org-a (as the connector,
    // inside a tenant transaction, so RLS's WITH CHECK also allows the update).
    await withRawTenant(ORG_A, (client) =>
      client.query(
        "UPDATE sales.products SET current_price = 123.45 WHERE product_id = 9001",
      ),
    );

    const second = await callTool(toolsA, "create_order", {
      customer: "matrix-a@example.test",
      orderDate: "2026-03-06",
      items: [{ product: "MATRIX-A Widget", quantity: 1 }],
    });
    expectOk(second);
    expectNoMarkers(second, "A");
    const order = second.structuredContent as {
      order_id: number;
      items: Array<{ unit_price: number; line_total: number }>;
      total: number;
    };
    expect(order.items).toEqual([
      {
        line_no: 1,
        product_id: 9001,
        product: "MATRIX-A Widget",
        quantity: 1,
        unit_price: 123.45,
        line_total: 123.45,
      },
    ]);
    expect(order.total).toBe(123.45);

    // The earlier order still carries the price of its sale day (100), and
    // org-a's totals now include all three orders (8 units, 723.45).
    const [listA, summaryA] = await Promise.all([
      callTool(toolsA, "list_orders", { limit: 50 }),
      callTool(toolsA, "get_sales_summary", { by: "month" }),
    ]);
    expectOk(listA);
    const ordersA = listA.structuredContent?.orders as Array<{
      order_id: number;
      total: number;
    }>;
    const first = ordersA.find((item) => item.order_id === createdOrderId);
    expect(first?.total, "the old order total must not follow the catalog price").toBe(400);

    expectOk(summaryA);
    expect(summaryA.structuredContent?.totals).toEqual({
      orders: 3,
      units: 8,
      revenue: 723.45,
      averageOrderValue: 241.15,
    });
  });

  it("handles concurrent org-a and org-b tool calls without mixing companies", async () => {
    const rounds = 2;
    const tasks: Array<Promise<{ company: "A" | "B"; tool: string; result: ToolResult }>> = [];

    for (let round = 0; round < rounds; round++) {
      for (const company of ["A", "B"] as const) {
        const session = company === "A" ? toolsA : toolsB;
        // Interleave tools and companies so their transactions overlap.
        tasks.push(
          callTool(session, "list_orders", { limit: 50 }).then((result) => ({
            company,
            tool: "list_orders",
            result,
          })),
          callTool(session, "get_sales_summary", { by: "product" }).then((result) => ({
            company,
            tool: "get_sales_summary",
            result,
          })),
          callTool(session, "answer_business_question", {
            question: "top_customers",
            limit: 50,
          }).then((result) => ({
            company,
            tool: "answer_business_question",
            result,
          })),
          callTool(session, "describe_schema", {}).then((result) => ({
            company,
            tool: "describe_schema",
            result,
          })),
        );
      }
    }

    const settled = await Promise.all(tasks);
    expect(settled.length).toBe(rounds * 2 * 4);
    for (const { company, tool, result } of settled) {
      expectOk(result);
      expectNoMarkers(result, company);
      const payload = payloadOf(result);
      if (tool === "describe_schema") {
        // Catalog description names no company markers, but its per-table row
        // counts are computed inside the tenant transaction: org-a has three
        // orders now (two created), org-b has its one seeded order.
        const tables = result.structuredContent?.tables as Array<{
          schema: string;
          name: string;
          rowCount: number;
        }>;
        const orders = tables.find(
          (table) => table.schema === "sales" && table.name === "orders",
        );
        expect(orders?.rowCount, `${tool} as org-${company}`).toBe(company === "A" ? 3 : 1);
      } else if (company === "A") {
        expect(payload, `${tool} as org-a`).toMatch(/MATRIX-A|Matrix A/);
      } else {
        expect(payload, `${tool} as org-b`).toMatch(/MATRIX-B|Matrix B/);
      }
    }
  });

  it("create_order as org-b writes only org-b's order, never touching org-a's", async () => {
    // This is the last write test so the totals above stay deterministic.
    const result = await callTool(toolsB, "create_order", {
      customer: "Matrix B Second Customer",
      orderDate: "2026-03-07",
      items: [{ product: "MATRIX-B Gadget", quantity: 2 }],
    });
    expectOk(result);
    expectNoMarkers(result, "B");
    const order = result.structuredContent as {
      order_id: number;
      customer: string;
      items: Array<{ unit_price: number }>;
      total: number;
    };
    expect(order.customer).toBe("Matrix B Second Customer");
    expect(order.items[0]?.unit_price).toBe(75.5);
    expect(order.total).toBe(151);

    // These reads are independent of one another, so run them together.
    const [listA, listB, rawA] = await Promise.all([
      callTool(toolsA, "list_orders", { limit: 50 }),
      callTool(toolsB, "list_orders", { limit: 50 }),
      withRawTenant(ORG_A, async (client) => {
        const found = await client.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM sales.orders WHERE order_id = $1",
          [order.order_id],
        );
        return found.rows[0]?.count;
      }),
    ]);

    // org-a's list still shows only org-a's three orders.
    expectOk(listA);
    expectNoMarkers(listA, "A");
    const ordersA = listA.structuredContent?.orders as Array<{ order_id: number }>;
    expect(ordersA).toHaveLength(3);
    expect(ordersA.map((item) => item.order_id)).not.toContain(order.order_id);

    // org-b's list now shows its seeded order plus the new one.
    expectOk(listB);
    expectNoMarkers(listB, "B");
    const ordersB = listB.structuredContent?.orders as Array<{
      order_id: number;
      customer: string;
      total: number;
    }>;
    expect(ordersB).toHaveLength(2);
    expect(ordersB[0]).toMatchObject({
      order_id: order.order_id,
      customer: "Matrix B Second Customer",
      total: 151,
    });

    // Raw rows for org-a confirm none of org-b's new order lines exist there.
    expect(rawA).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 7. Static query check
// ---------------------------------------------------------------------------

describe("data matrix: company settings", () => {
  it("reads the company's own row and writes it under row-level security", async () => {
    // The matrix runs in Node with no KV binding, so these helpers go straight
    // to Neon through forTenant() as the least-privilege connector role.
    expect(await readCompanySettings({ orgId: ORG_A })).toEqual({
      currency: "USD",
      fiscalYearStartDay: 1,
      salesThreshold: 0,
    });
    expect(await readCompanySettings({ orgId: ORG_B })).toEqual({
      currency: "EUR",
      fiscalYearStartDay: 1,
      salesThreshold: 1000,
    });

    const saved = await writeCompanySettings(
      { orgId: ORG_A },
      { currency: "GBP", fiscalYearStartDay: 15, salesThreshold: 250.5 },
    );
    expect(saved).toEqual({
      currency: "GBP",
      fiscalYearStartDay: 15,
      salesThreshold: 250.5,
    });
    expect(await readCompanySettings({ orgId: ORG_A })).toEqual(saved);

    // Writing org-a's settings never changes org-b's row.
    expect(await readCompanySettings({ orgId: ORG_B })).toEqual({
      currency: "EUR",
      fiscalYearStartDay: 1,
      salesThreshold: 1000,
    });

    // Put org-a's seed row back so later cleanup and reruns see the same data.
    await writeCompanySettings(
      { orgId: ORG_A },
      { currency: "USD", fiscalYearStartDay: 1, salesThreshold: 0 },
    );
  });
});

describe("data matrix: static query check", () => {
  it("passes for every business SQL literal in src/", () => {
    const root = fileURLToPath(new URL("..", import.meta.url).toString());
    const output = execFileSync(process.execPath, ["scripts/check-queries.mjs"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(output).toContain("Query check passed");
  });
});
