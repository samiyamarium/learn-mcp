https://learn-mcp-step-06.samiya-says-hello-world.workers.dev/mcp

# Step 06 — Production Data Tools on Neon: Hyperdrive, Writes and Row-Level Security

## What this step does

Step 05's authenticated sales server, made production-ready:

- Auth stays in **D1**. Business data lives in **Neon Postgres** and is reached
  by the Worker **only through the `HYPERDRIVE` binding** with the standard
  `pg` driver (`env.HYPERDRIVE.connectionString`). The old
  `@neondatabase/serverless` HTTP path is gone from `src/`; only the owner-only
  seed script still uses it, and the static query check forbids it in `src/`.
- A **dev branch** (`step-06-dev`) and a **production branch** (`step-06`) keep
  experiments away from the graded data. The deployed Worker talks to
  `step-06`; local `wrangler dev` and the data matrix talk to `step-06-dev`.
- Two Neon roles: `neondb_owner` runs migrations and seeds (it has
  `BYPASSRLS`, and is never given to the Worker), and `stockroom_connector` is
  the Worker's role (DML only: no schema changes, no `BYPASSRLS`, no
  `TRUNCATE`).
- **Forced row-level security** on all seven business tables, with one policy
  per table for the connector role. Every tool runs inside `forTenant()`, which
  opens a transaction, sets `app.tenant_id` with
  `set_config('app.tenant_id', $1, true)` from the verified token, runs the
  tool's queries and commits. When no company is set the query sees zero rows.
- Three new tools: `list_orders` (filters + cursor pagination),
  `get_sales_summary` (totals by month, product or customer) and
  `create_order` (strict validation, one transaction, copies the current
  product price into `unit_price`, recoverable errors).
- A **data matrix** (`test/data-matrix.test.ts`) acting as one company against
  every table and every tool, plus three planted bugs it catches before they
  were removed.

## How a tool reaches the data

```text
Claude / ChatGPT
  → POST /mcp (Bearer token verified by requireMcpAuth)
  → resolveIdentity() re-reads the caller's role from D1
  → tool handler (src/sales.ts or src/sales-production.ts)
  → forTenant(identity, fn)                         src/db.ts
       new pg.Client({ connectionString: env.HYPERDRIVE.connectionString })
       BEGIN
       SELECT set_config('app.tenant_id', $1, true)   -- [identity.orgId]
       fn(db)                                          -- every query is `org_id = $1`
       COMMIT / ROLLBACK, then client.end()
  → Hyperdrive (caching disabled) → Neon step-06 branch as stockroom_connector
  → RLS policy: org_id = current_setting('app.tenant_id', true)
```

`TenantDb.query` prepends `identity.orgId` as `$1`; every business query still
names `org_id = $1` explicitly and passes the value as a parameter. `db.metadata`
is the one unscoped helper, used only for catalog questions (`describe_schema`,
`pg_policies`, column metadata) that hold no company rows. The company never
comes from a tool argument: no tool schema has an `org` / `company` field.

`forTenant` is the only place business SQL connects. If `HYPERDRIVE` is missing,
tools return `databaseUnavailableMessage(operation)`; database errors are logged
as just the operation and SQLSTATE/name (`logDatabaseFailure` in `src/db.ts`),
never the message, parameters or rows, and the model gets a generic message
ending "Nothing was changed." for writes.

## Neon branches, roles and Hyperdrive

Project `dawn-sunset-39742753` (Neon org `org-icy-night-31581408`):

| Item | Value |
| --- | --- |
| Production branch | `step-06` (`br-shy-tree-bdi414n9`), host `ep-proud-meadow-bdx1a3xx.c-8.us-east-2.aws.neon.tech` |
| Dev branch | `step-06-dev` (`br-patient-fire-bdy452eb`), host `ep-solitary-snow-bdx7fk4h.c-8.us-east-2.aws.neon.tech` |
| Migration role | `neondb_owner` (owner, `BYPASSRLS`, never in the Worker) |
| Connector role | `stockroom_connector` (`rolbypassrls = false`, no CREATE on `sales`/`staging`, no TRUNCATE) |
| Hyperdrive | `learn-mcp-step-06-db` (`d790a6ca82a947edbec0a7682584ab46`), origin user `stockroom_connector`, caching **disabled**, origin connection limit 20 |
| Worker | `learn-mcp-step-06` at `https://learn-mcp-step-06.samiya-says-hello-world.workers.dev` |
| D1 (auth) | `learn-mcp-step-04-auth` (`abdcd763-390e-4b91-be23-c3b36ab13a04`), shared with step 04/05 |

How the pieces were created (kept here for reference; values are not secrets):

```bash
# branches (already existed from step 05's step-06 branch)
neon branches create --name step-06 --parent production
neon branches create --name step-06-dev --parent step-06

# least-privilege role on both branches
neon roles create stockroom_connector --access read_write \
  --database neondb --schema sales --schema staging --branch step-06
neon roles create stockroom_connector --access read_write \
  --database neondb --schema sales --schema staging --branch step-06-dev

# Hyperdrive in front of the PRODUCTION branch, caching off
npx wrangler hyperdrive create learn-mcp-step-06-db \
  --connection-string="postgresql://stockroom_connector:<password>@ep-proud-meadow-bdx1a3xx.c-8.us-east-2.aws.neon.tech/neondb?sslmode=require" \
  --caching-disabled
```

Why caching is off: Hyperdrive's query cache keys on SQL text and parameters,
not on the transaction-local `app.tenant_id` setting. Two companies running the
same query would share a cached result, so a read could hand one company
another's rows. Disabling caching (and keeping RLS on the origin) closes that
gap (book lesson 19.9).

`.dev.vars` (never committed) holds `BETTER_AUTH_SECRET` and three dev-only
connection strings: `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`
(dev, connector role), `DATABASE_URL_OWNER` (dev, owner role, for migrations,
seeding and matrix setup) and `DATABASE_URL_CONNECTOR` (dev, connector role,
for the matrix). The deployed Worker has only `BETTER_AUTH_SECRET` as a secret;
its database connection comes entirely from the Hyperdrive binding.

### Migrations

`npm run db:migrate` applies `db/migrations/*.sql` in order and records them in
`public.schema_migrations`.

- `0001_staging_flat_sales.sql` … `0004_3nf.sql` — the 1NF → 2NF → 3NF design
  from step 05.
- `0005_rls_and_connector_role.sql` — grants the connector DML on business
  tables and sequences, revokes CREATE on the schemas, enables and **forces**
  RLS on `sales.customers`, `sales.categories`, `sales.products`,
  `sales.orders`, `sales.order_items`, `staging.flat_sales` and
  `staging.flat_sales_1nf`, creates the `tenant_isolation` policy on each, and
  revokes `TRUNCATE` from `neondb_owner`, `stockroom_connector` and `PUBLIC`.

Dev got 0005 while building. Production was migrated on 2026-12-25 with the
owner URL of `step-06`:

```powershell
$env:DATABASE_URL_OWNER = (npx --no-install neon connection-string step-06 --role-name neondb_owner)
npm run db:migrate
Remove-Item Env:DATABASE_URL_OWNER
```

Result on `step-06`: 0001–0004 skipped, `apply 0005_rls_and_connector_role.sql`,
`Done. Every migration is applied.` Verified afterwards on production: all 7
tables have `rls=true, force=true`; all 7 policies have
`qual = with_check = (org_id = current_setting('app.tenant_id'::text, true))`
for `{stockroom_connector}`; no `SECURITY DEFINER` functions; no views or
materialized views; connector has no schema CREATE and no TRUNCATE; owner has no
TRUNCATE; `stockroom_connector` has `rolbypassrls=false`; row counts are 48
orders for the signed-in company `3Qy10rAqO2vpzL9LLFJF26TeHenK72oo` and 48 for
`demo`.

### Row-level security

Every policy is identical in shape:

```sql
ALTER TABLE sales.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales.orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales.orders
  FOR ALL TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
```

- **`FORCE`** makes the policy apply to the table owner too, so RLS cannot be
  skipped by accident.
- **No setting → no rows.** `current_setting('app.tenant_id', true)` is null
  outside `forTenant()`, and `org_id = null` is never true, so any query that
  somehow escapes the helper returns zero rows instead of every company's.
- **`WITH CHECK`** refuses inserts and updates that would write a row for
  another company (SQLSTATE `42501`).
- **Transaction-local** (`set_config(..., true)`) means the setting disappears
  at COMMIT/ROLLBACK, so a pooled or reused connection never carries the last
  caller's company into the next transaction.

### How the lesson 19.10 gaps are closed

| Gap outside RLS | What this repo does | Where it is checked |
| --- | --- | --- |
| Keys without the company | Every `sales` primary/foreign key starts with `org_id`; staging tables carry `org_id` on every row | `0003`/`0004` schema, matrix isolation tests |
| "Not found" leaking existence | `create_order` returns the exact same fixed message for a customer or product that belongs to another company and one that does not exist; the input is never echoed | Unit tests + matrix "identical 'not found' errors" |
| `SECURITY DEFINER` functions | None exist; the matrix asserts the connector can execute none | Matrix catalog checks (dev); probe on prod |
| Views / materialized views | None exist; the matrix rejects any readable view without `security_invoker=true` and any matview | Matrix catalog checks (dev); probe on prod |
| `TRUNCATE` bypassing RLS | `REVOKE TRUNCATE ... FROM neondb_owner, stockroom_connector, PUBLIC` on all 7 tables; connector also has no schema CREATE | Matrix `has_table_privilege` checks + `CREATE TABLE` refusal |
| Hyperdrive query cache | Config created with `--caching-disabled`; `wrangler hyperdrive get` shows `"caching": { "disabled": true }` | `wrangler hyperdrive get` |
| Rows in logs and errors | `logDatabaseFailure` logs only `{ operation, code }`; tool errors are generic strings; the matrix asserts other-company markers never appear in text or `structuredContent` | `src/db.ts`, unit tests, matrix marker checks |

## The tools

| Tool | What it does |
| --- | --- |
| `describe_schema` | Tables, columns, primary/foreign keys, row counts for your company, and what 1NF/2NF/3NF mean here. |
| `answer_business_question` | One of ten fixed questions: `monthly_revenue`, `top_products`, `top_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `repeat_customers`, `best_selling_products`, `customer_orders` (needs `customer`), `monthly_growth`. |
| `compare_designs` | Runs `revenue_by_city`, `top_products` or `customer_totals` against the flat table and the 3NF tables. |
| `list_orders` | **New.** Filters: `from`/`to` (`YYYY-MM-DD`), `customer` (name or email, partial and case-insensitive), `product` (name, partial and case-insensitive; returns orders containing a matching product). Cursor pagination: `limit` 1–50 (default 10), `cursor` = `nextCursor` from the previous page. Returns `orders`, `count`, `limit`, `hasMore`, `nextCursor`, `filters`. |
| `get_sales_summary` | **New.** `by`: `month`, `product` or `customer` (optional `from`/`to`, `limit` 1–50; default 12 months or 10 products/customers). Returns `rows`, `rowCount`, `columns` plus overall `totals` (orders, units, revenue, averageOrderValue). |
| `create_order` | **New write tool.** Strict input: `customer` (name, email or numeric id), `orderDate` (`YYYY-MM-DD`, optional, defaults to today in UTC), `items` (1–50 lines of product name or numeric id + quantity 1–10000; each product only once). Resolves the customer and products inside the caller's company, copies `products.current_price` into `order_items.unit_price`, inserts `sales.orders` + `sales.order_items` in one transaction, allocates an order id from the sequence, and returns the order with `order_ref` `SO-<year>-<id>`. Annotations: `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: false`. |
| `list_company_members` | Admin-only, unchanged from step 04 (reads D1). |

Cursor design: base64url of `YYYY-MM-DD|order_id`, the last row of the page.
`list_orders` orders by `(order_date DESC, order_id DESC)` and asks for
`limit + 1` rows; when an extra row exists, `hasMore` is true and `nextCursor`
is the last returned row. The next page adds
`(o.order_date, o.order_id) < ($cursorDate, $cursorId)`, so no row is repeated
or skipped even when several orders share a date. Pages are small on purpose:
the model gets at most 50 orders or 50 summary rows per call.

## Testing

```bash
npm run check:queries   # static check: every business SQL literal binds org_id = $1, forTenant sets the tenant
npm run test:unit       # 42 tests, Workers test runtime with a pg stub; never touches Neon
npm run test:matrix     # 26 tests, real Neon step-06-dev as owner + connector (~100 s)
npm run verify          # all three in order
npm run typecheck       # wrangler types && tsc
npm run build           # wrangler deploy --dry-run
```

### Unit tests (`test/sales.test.ts`, `test/support/pg-stub.ts`)

The default `vitest.config.ts` aliases `pg` to an in-memory stub and points
`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` at a fake local URL,
so unit tests cover the tool surface, input validation, annotations, missing
identity, and error sanitisation without a network connection. They include:
the 7-tool list; `create_order` annotations and "WRITES" description;
read-only annotations and `openWorldHint: false`; missing-identity refusals for
all three new tools; validation failures (bad date, bad cursor, empty items,
duplicate product, quantity out of range, `from > to`); and that a failing
database returns the generic message without leaking `DATABASE_URL` or the raw
driver error.

### Data matrix (`test/data-matrix.test.ts`, `vitest.matrix.config.ts`)

Runs in Node (not the Workers runtime) against the real `step-06-dev` branch.
`test/support/cloudflare-workers-stub.ts` maps `cloudflare:workers`'s `env` to
`DATABASE_URL_CONNECTOR`, so the tools exercise the same `forTenant()` code path
the Worker uses. The owner URL (`DATABASE_URL_OWNER`) is used only for seeding
and cleanup; the connector URL is what the tests query with.

Setup seeds two test companies, `org-a` and `org-b`, into all 7 tables with
distinct markers (`MATRIX-A`/`MATRIX-B`, `Matrix A Customer`/`Matrix B
Customer`, `matrix-a@example.test`/`matrix-b@example.test`). Both companies
reuse id `9001` in sales tables on purpose (composite keys include `org_id`), so
a missing company predicate is immediately visible. `org-a` has 1 customer, 1
category, 2 products (9001 Widget at 100, 9010 Gadget at 50), 1 order and 1
line; `org-b` has 2 customers, 1 category, 2 products (9001 Widget at 250, 9002
Gadget at 75.50), 1 order and 1 line. `staging.flat_sales` and
`flat_sales_1nf` have a single-column primary key, so they use id 9001 for
`org-a` and 9002 for `org-b`. `beforeAll` and `afterAll` delete only rows for
`org-a`/`org-b` (children before parents) and drop the two
`matrix_should_not_exist` tables if a refused CREATE left anything behind.

What the 26 tests cover:

1. **Catalog and roles (7 tests)** — current user is `stockroom_connector` with
   no superuser and no `BYPASSRLS` (and `forTenant`'s connection is the same
   role); all 7 tables have `relrowsecurity` and `relforcerowsecurity` true and
   there are no other business tables; every policy has `USING` and
   `WITH CHECK` that compare `org_id = current_setting('app.tenant_id', ...)`,
   is not trivially true, and every table is covered for the connector; no
   executable `SECURITY DEFINER` function outside the system catalogs and none
   in `sales`/`staging`; no readable view missing
   `security_invoker=true`, no materialized view, and no views at all in the
   business schemas; `TRUNCATE` is denied to both `stockroom_connector` and
   `neondb_owner` on all 7 tables; `CREATE TABLE` in both schemas is refused
   with SQLSTATE `42501`.
2. **No tenant set (1 test)** — as the connector with no `set_config`,
   `current_setting` is null/empty and every table returns `count(*) = 0`.
3. **Company isolation on every table (2 tests)** — for `org-a` and `org-b`,
   inside a raw transaction with only `set_config('app.tenant_id', $1, true)`
   and `SELECT * FROM <table>` (no WHERE clause), every table returns exactly
   that company's expected count, every row's `org_id` is the company, and none
   of the other company's markers appear.
4. **Cross-company writes (2 tests)** — as `org-a`, an `INSERT` for `org-b`
   into each of the 7 tables (with valid `org-b` parent rows, so only the policy
   can refuse it) fails with `42501`; `UPDATE sales.orders SET org_id = 'org-b'`
   on `org-a`'s row fails with `42501`; updating/deleting `org-b`'s rows as
   `org-a` affects 0 rows and `org-b`'s order is untouched. Every attempt is
   rolled back.
5. **One connection, alternating companies (1 test)** — one connector
   connection runs 100 transactions alternating `org-a`/`org-b`. Each
   transaction counts only its own orders (`own: 1, other: 0, total: 1`), and
   after each `COMMIT` the same connection shows `app.tenant_id` null/empty and
   a no-WHERE count of 0. (Statements are sent as batches of 10 transactions as
   one simple-query batch to keep the run under two minutes over the network;
   only the two hard-coded test org ids are interpolated.)
6. **Every tool as org-a (12 tests)** — `describe_schema` row counts match only
   `org-a`'s seed; all 10 `answer_business_question` names return data with no
   `org-b` markers (and `top_products` contains `MATRIX-A Widget`, not
   `MATRIX-B` or `250`); all 3 `compare_designs` totals are 200 on both
   designs; `list_orders` returns only `org-a`'s seeded order, filtering by
   `org-b`'s customer email or product name gives an empty page, own filters
   find the order, and `org-b`'s page shows its own order (total 750);
   `get_sales_summary` returns exact month/product/customer rows and totals for
   `org-a` and `org-b`'s own product summary; `create_order` gives byte-identical
   "not found" errors for `org-b` customers/products and nonexistent ones
   (and writes nothing); a duplicate product is rejected and writes nothing;
   `create_order` writes the order and its two lines in one transaction,
   copying the current prices (100 × 3 + 50 × 2 = 400), and the stored rows
   match; the created order is invisible to `org-b` (list, summary and raw SQL)
   and visible to `org-a` (list and summary); after the catalog price changes,
   a new order uses the new price while the earlier order keeps its sale-day
   price; concurrent `org-a`/`org-b` tool calls (2 rounds × 2 companies × 4
   tools = 16 overlapping calls) each return their own markers; `create_order`
   as `org-b` writes only
   `org-b`'s order (2 × 75.50 = 151) and never touches `org-a`'s.
7. **Static query check (1 test)** — runs `node scripts/check-queries.mjs` and
   expects exit 0. This catches a business query that forgets `org_id = $1`
   even though RLS would hide the missing predicate at runtime.

`npm run test:matrix` output on the final code:

```text
 Test Files  1 passed (1)
      Tests  26 passed (26)
   Duration  ~100 s
```

## The three planted bugs (proof the matrix catches them)

Each bug was planted in the dev branch / `src/`, the matrix or the static check
was run, the failure was recorded below, and the bug was removed. `npm run
verify` was green again afterwards (42 unit + 26 matrix tests, `tsc` clean).

### Bug 1 — a business query with no WHERE clause

**Planted:** removed `WHERE p.org_id = $1 AND ($2 ... dates ...)` from
`SUMMARY_BY_PRODUCT_SQL` in `src/sales-production.ts` (line 299), leaving only
`GROUP BY p.org_id, p.product_id, p.product_name`.

**Caught by:** `npm run check:queries` (exit 1) and the matrix's static query
check test:

```text
Query check failed (2 problems):
  - sales-production.ts:299: business SELECT is missing `org_id = $1` — "SELECT p.product_name AS product, count(DISTINCT o.order_id)::int AS orders, sum"
  - sales-production.ts:299: business SELECT has no WHERE clause — "SELECT p.product_name AS product, count(DISTINCT o.order_id)::int AS orders, sum"

FAIL test/data-matrix.test.ts > data matrix: static query check > passes for every business SQL literal in src/
Tests  1 failed | 25 skipped (26)
```

This is why the static check exists: RLS would still filter the rows at
runtime, so the missing predicate would be invisible in the data — the check
catches it in CI.

### Bug 2 — a policy whose WITH CHECK no longer protects writes

**Planted:** as `neondb_owner` on `step-06-dev`, ran
`ALTER POLICY tenant_isolation ON sales.orders WITH CHECK (true)`. `pg_policies`
then showed `qual = (org_id = current_setting('app.tenant_id'::text, true))`
but `with_check = true`.

**Caught by:** the matrix catalog check and the cross-company refused-write
test (full run):

```text
FAIL test/data-matrix.test.ts > data matrix: catalog and roles > pins every policy's USING and WITH CHECK to app.tenant_id and org_id
AssertionError: sales.orders policy tenant_isolation must read org_id: expected 'true' to match /org_id/

FAIL test/data-matrix.test.ts > data matrix: cross-company writes > refuses an INSERT for another company on every table with SQLSTATE 42501
AssertionError: sales.orders must refuse an org-b row with 42501: expected null to be '42501' // Object.is equality

Tests  2 failed | 24 passed (26)
```

`null` means the `INSERT` for `org-b` as `org-a` was **allowed** (the matrix
rolls every attempt back, so no residue remained). Restored with
`ALTER POLICY tenant_isolation ON sales.orders WITH CHECK (org_id = current_setting('app.tenant_id', true))`
and confirmed `pg_policies` matched the migration again.

### Bug 3 — a tool query outside `forTenant()`

**Planted:** in the `list_orders` handler, replaced `forTenant(identity, ...)`
with a fresh `new pg.Client({ connectionString: env.HYPERDRIVE.connectionString })`
that ran the same `LIST_ORDERS_SQL` with `org_id` as a plain parameter but
never called `set_config('app.tenant_id', ...)`.

**Caught by:** the runtime tool matrix — RLS fails closed, so the tool returns
no orders and five tests fail:

```text
FAIL ... > list_orders pages org-a's orders and never matches org-b's customers or products
AssertionError: expected [] to have a length of 1 but got +0

FAIL ... > keeps the created order invisible to org-b and visible to org-a
AssertionError: expected [] to deeply equal [ 9001 ]

FAIL ... > copies the price at sale time: a later catalog price change leaves the old order alone
AssertionError: the old order total must not follow the catalog price: expected undefined to be 400

FAIL ... > handles concurrent org-a and org-b tool calls without mixing companies
AssertionError: list_orders as org-a: expected '{"text":"No orders matched for your c…' to match /MATRIX-A|Matrix A/

FAIL ... > create_order as org-b writes only org-b's order, never touching org-a's
AssertionError: expected [] to have a length of 3 but got +0

Tests  5 failed | 21 passed (26)
```

The tool said "No orders matched for your company" — safe (nothing leaked) but
broken, which is exactly what the matrix is for. Removed the bypass and the
handler went back to `forTenant()`.

## Prompts to try in Claude and ChatGPT

The live server's seeded company (`3Qy10rAqO2vpzL9LLFJF26TeHenK72oo`) has 48
orders dated 2026-01-09 through 2026-12-22, customers such as **Ayesha
Traders**, **Crescent Foods**, **Bilal Brothers**, **Fine Foods**, and products
such as **A4 Paper** (1350), **Notebooks** (320), **Ballpoint Pens (Box of
50)** (480), **Desk Lamps** (4500), **Office Chairs** (18500).

Connect the deployed URL `https://learn-mcp-step-06.samiya-says-hello-world.workers.dev/mcp`
as a custom connector (Claude calls it a connector; ChatGPT calls it a custom
MCP server), sign in with the step 04/05 account and approve access.

**Paging through orders**

1. "Use `list_orders` to show my 5 most recent orders. Include the order
   reference, date, customer and total."
2. "Show me the next page." (The model should pass the `nextCursor` from the
   previous response; repeat once or twice to show the cursor advancing.)
3. "Now list orders for Ayesha Traders from 2026-01-01 to 2026-06-30, 5 at a
   time." (Add "that include Notebooks" to exercise the product filter.)
4. "List orders placed in 2026-12, newest first." (A smaller date range to see
   `hasMore` become false.)

**Summaries**

5. "Summarize my sales by month for 2026. Which month had the highest
   revenue?"
6. "Give me the sales summary by product and by customer. Which customer brings
   the most revenue, and what is the average order value?"
7. "Compare the old spreadsheet design with the normalized design for revenue
   by city. Why do the totals differ?"

**Creating an order**

8. "Create a new order for Ayesha Traders dated today with 2 Notebooks and 1 A4
   Paper. Use the current catalog prices and show me the order reference and
   total." (The model calls `create_order`, which writes the order and its lines
   in one transaction; the result should include `order_ref` `SO-2026-<id>`,
   unit prices 320 and 1350, total 1990.)
9. "Show me the newest order to confirm it was saved." (Then optionally paging
   again to see it at the top of `list_orders`.)
10. **Recovery check:** "Create an order for Nonexistent Customer with 1
    Notebook." The tool should return the clear "No matching customer exists in
    your company… Nothing was created." message, and the model should relay it
    and ask for the right customer name or email. (A customer or product that
    belongs to another company returns the exact same message.)

**Read-only checks**

11. "Describe the sales database schema and show the row counts for my company
    only."
12. "Ask the business question `monthly_growth` and explain what it means."

## How to confirm the requests went through Hyperdrive

1. **Wrangler shows the config:** 

   ```bash
   npx wrangler hyperdrive get d790a6ca82a947edbec0a7682584ab46
   ```

   Expect `"user": "stockroom_connector"`, host
   `ep-proud-meadow-bdx1a3xx.c-8.us-east-2.aws.neon.tech` (the `step-06`
   production branch, not dev), and `"caching": { "disabled": true }`.
   `npx wrangler hyperdrive list` shows the same on one line (`caching disabled`).
2. **Cloudflare dashboard metrics:** Workers & Pages → **Hyperdrive** →
   `learn-mcp-step-06-db`. The **Metrics** tab has a request/query graph for the
   Hyperdrive config. Call a tool in Claude/ChatGPT and watch the graph rise
   within a minute (cache hit ratio stays at 0% because caching is disabled).
   If the Worker were still using `@neondatabase/serverless` or a direct
   connection, this graph would stay flat.
3. **Worker live logs:** in another terminal run

   ```bash
   npx wrangler tail learn-mcp-step-06 --format pretty
   ```

   then call a tool. You should see the `/mcp` request finish with status 200
   and no logged database errors; the log output contains no SQL rows or
   connection strings (by design). A Hyperdrive/RLS failure would show as a
   tool error in the client and a generic `databaseFailure` log line with only
   an operation and SQLSTATE.
4. **Neon dashboard:** the `step-06` branch → **Monitoring** shows query
   activity and active connections while calls are being made (Hyperdrive keeps
   a small pool of origin connections; the limit is 20).
5. **Cross-check the data:** the dev branch has the data-matrix rows only while
   the matrix runs; production shows only the company rows created through
   `create_order` (new `SO-2026-…` order ids). If you create an order in Claude
   and show it in ChatGPT (or call `list_orders` again), both go through
   Hyperdrive to the same production branch as `stockroom_connector` under
   forced RLS.

## Static query check (`scripts/check-queries.mjs`)

`npm run check:queries` scans every template literal in `src/*.ts` that looks
like business SQL and requires:

- a business `SELECT` to contain `org_id = $1` and a `WHERE` clause;
- a business `UPDATE` / `DELETE` to contain `org_id = $1`;
- a business `INSERT` into a business table to name `org_id` and bind `$1`;
- `src/db.ts` to export `forTenant`, contain
  `set_config('app.tenant_id', $1, true)`, bind `identity.orgId` as a
  parameter, and send `BEGIN`, `COMMIT` and `ROLLBACK`;
- no `@neondatabase/serverless` import and no `neon(` call anywhere in `src/`.

`db.metadata` catalog queries are clearly marked as metadata and are not
business queries. It is run on its own and again as the last data-matrix test.

## Deployment

What was run for this step:

```powershell
# 1. Production branch migration (see above) -> 0005 applied
# 2. Build check and deploy
npm run build
npm run deploy
# 3. Upload BETTER_AUTH_SECRET to the Worker (value from .dev.vars, never committed)
npx wrangler secret put BETTER_AUTH_SECRET
# 4. Confirm secret names and the live endpoints
npx wrangler secret list
curl.exe -i https://learn-mcp-step-06.samiya-says-hello-world.workers.dev/mcp
```

Deployment result: Worker `learn-mcp-step-06` deployed as version
`4c744d02-4dd7-46e0-8772-f29721fe61b8`; uploading the secret then produced the
active version `955308ac-d790-424c-ac57-7278787b3403` (100% of traffic). Its
bindings are `env.DB (learn-mcp-step-04-auth)` and
`env.HYPERDRIVE (d790a6ca82a947edbec0a7682584ab46)`; startup 137 ms, upload
~17 s. A plain `GET /` returns 200 (HTML "Stockroom MCP server"), `/sign-in`
returns 200, `GET /mcp` returns **401** with
`WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-06.samiya-says-hello-world.workers.dev/.well-known/oauth-protected-resource/mcp"`,
and `/.well-known/oauth-protected-resource` returns the JSON naming the Worker
itself as the resource and `/api/auth` as the authorization server. A 401 here
is expected: MCP clients first discover the OAuth metadata, then open the
sign-in/consent pages.

Only one secret (`BETTER_AUTH_SECRET`) is set on the deployed Worker — no
`DATABASE_URL`, no `DATABASE_URL_OWNER`, no connection string. The database
credentials live only in the Hyperdrive config.

## File map

- `src/db.ts` — Hyperdrive `pg` client, `forTenant()` transaction helper,
  `TenantDb` (`query`, `first`, `metadata`), sanitised error helpers
- `src/sales-common.ts` — shared Zod schemas (dates, rows), `likePattern`,
  money/number formatting, markdown tables
- `src/sales.ts` — `describe_schema`, `answer_business_question`,
  `compare_designs` (now through `TenantDb`), calls
  `registerProductionTools(server, identity)`
- `src/sales-production.ts` — `list_orders`, `get_sales_summary`,
  `create_order`, cursor helpers, fixed not-found messages
- `src/env.d.ts` / `worker-configuration.d.ts` — generated binding types
  (`HYPERDRIVE`, `DB`, `BETTER_AUTH_SECRET`); no `DATABASE_URL` binding
- `src/index.ts` — OAuth routes, `/mcp`, `list_company_members`; header comment
  updated for step 06
- `src/auth.ts`, `src/identity.ts`, `src/session.ts`, `src/pages.ts`,
  `src/tool-errors.ts`, `src/zod-init.ts` — auth and error helpers
- `db/migrations/0001`–`0005` — Neon schema, 3NF design and RLS/connector role
- `scripts/migrate.mjs`, `scripts/seed-demo.mjs`, `scripts/check-queries.mjs`
- `test/sales.test.ts`, `test/support/pg-stub.ts` — unit tests (42)
- `test/data-matrix.test.ts`, `test/support/cloudflare-workers-stub.ts`,
  `vitest.matrix.config.ts` — data matrix (26 tests, real dev Neon)
- `vitest.config.ts` — unit test config with `pg` stub
- `wrangler.jsonc` — Worker `learn-mcp-step-06`, D1 binding and Hyperdrive
  binding `d790a6ca82a947edbec0a7682584ab46` (comments explain caching off)
- `.dev.vars.example` — names of the four local variables (no secrets)
- `.dev.vars` — local secrets only, ignored by Git, never committed
- `neon.ts` — Neon CLI branch policy; `.neon` — local CLI link to the project
  (`step-06-dev` branch), ignored by Git and never committed
- `claude.png`, `chatgpt.png` — required screenshots: paging through orders and
  creating an order in Claude and ChatGPT
- `claude_*.png`, `chatgpt_*.png` — extra evidence screenshots: connector /
  plugin details, the permission prompt before a tool call, list and order
  references, new order details, and the year-end summary
- `RELEASE_NOTES.md` — GitHub release notes for tag `step-06-done` (highlights,
  tools, security fixes, verification, all 12 screenshots via raw GitHub URLs)
- `RELEASE_NOTES.docx` — Word version of the release notes with all 12
  screenshots embedded, for offline sharing or submission

## Before submitting

All step 06 code, config, notes and screenshots are in
`step-06-neon-production/`, committed and pushed to my fork on GitHub, and the
commit is tagged `step-06-done` and pushed. The fork URL and the live `/mcp`
URL at the top of this file were submitted through the form.

- [x] Live `/mcp` URL at the top of this file and deployed to my Cloudflare
      account (`learn-mcp-step-06`)
- [x] Forced RLS on all 7 business tables, policies checked by the matrix
- [x] Data matrix passes (26 tests) and caught each of the three planted bugs
      (evidence above)
- [x] `npm run verify` passes (check + 42 unit + 26 matrix) and
      `npx tsc --noEmit` is clean
- [x] Production branch migrated to 0005; Hyperdrive created with caching
      disabled and the connector role
- [x] `.dev.vars`, `.neon` and all connection strings ignored by Git; only
      `.dev.vars.example` is present — no secrets committed
- [x] README.md untouched; `NOTES.md` is this file
- [x] Works in Claude and ChatGPT: screenshots `claude.png` and `chatgpt.png`
      (paging through orders and creating an order) are committed in this
      folder, along with extra evidence screenshots
- [x] All step 06 work is in `step-06-neon-production/` and pushed to the fork
- [x] Tagged `step-06-done` and pushed the tag in GitHub Desktop
- [x] Submitted the fork URL and live server URL through the form
