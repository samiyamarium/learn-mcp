https://learn-mcp-step-07.samiya-says-hello-world.workers.dev/mcp

# Step 07 — Multi-Tenant MCP Servers and Databases

## What this step does

Step 06's production sales server, rebuilt as a multi-tenant server that one
deployment can safely share across many companies:

- **One tenant context per request.** `src/tenant.ts` resolves
  `{ orgId, userId, role, tier }` from the verified OAuth token, and
  `resolveIdentity()` in `src/identity.ts` re-reads the caller's membership and
  role from D1 on every request. A removed member or demoted admin loses access
  on their very next tool call.
- **The company never comes from tool input.** No company tool accepts an
  `orgId`, `org_id`, `companyId` or `userId` argument; the schemas are strict
  and reject unknown fields. The token names one company for its whole life.
- **Isolation stays enforced in the database.** Every business query still runs
  through `forTenant()` in `src/db.ts`: a transaction on the Hyperdrive-backed
  connection with `set_config('app.tenant_id', $1, true)` from the verified
  identity, plus `org_id = $1` bound on every query under forced row-level
  security.
- **Company management tools** for listing companies, reading company details
  and settings, updating settings (admin only), inviting and removing members
  (admin only), and changing member roles (admin only).
- **Per-company settings** stored in Neon (`sales.company_settings`) under RLS
  and cached in Workers KV under the tenant-scoped key `org:<orgId>:settings`,
  with cache invalidation on update.
- **Tenant directory migration** `0002_tenants.sql` adds a `tenants` table
  recording each company's tier (`shared` / `enterprise`) and database binding,
  with a check that keeps tier and binding in step.
- **Company chooser at sign-in.** A user who belongs to several companies picks
  the company during OAuth consent; switching companies means reconnecting the
  server and choosing again (no tool switches the active company).
- **Reusable tenant helpers** for later steps: `tenantKey()`,
  `tenantObjectName()`, `TenantEnvelope`, and tier type guards.
- **Tested end to end in Claude and ChatGPT**, with screenshots for admin
  permissions, member permissions, company selection and company details.

## How a request resolves its tenant and data

```text
Claude / ChatGPT
  → POST /mcp (Bearer token verified by requireMcpAuth)
  → resolveIdentity() re-reads the role + membership from D1        src/identity.ts
  → resolveTenantContext() builds { orgId, userId, role, tier }     src/tenant.ts
  → tool handler (src/index.ts, src/sales.ts, src/sales-production.ts)
       company tools → env.DB (D1, Better Auth tables) + KV cache
       sales tools   → forTenant(identity, fn)                      src/db.ts
            new pg.Client({ connectionString: env.HYPERDRIVE.connectionString })
            BEGIN
            SELECT set_config('app.tenant_id', $1, true)   -- [identity.orgId]
            fn(db)                                         -- every query has org_id = $1
            COMMIT / ROLLBACK, then client.end()
  → Hyperdrive (caching disabled) → Neon as stockroom_connector
  → RLS policy: org_id = current_setting('app.tenant_id', true)
```

Key details:

- `resolveIdentity()` reads `SELECT role FROM member WHERE userId = ? AND organizationId = ?`
  on every request. If the row is gone, the caller gets no identity and tools
  return a 401-style refusal.
- `isAdmin()` accepts the `admin` and `owner` roles. Admin-only tools return a
  clear `Forbidden (403)` tool error for members instead of silently returning
  empty data.
- `TenantDb.query` prepends `identity.orgId` as `$1`; every business SQL
  literal still names `org_id = $1` explicitly. `db.metadata()` is the only
  unscoped helper, used for catalog questions that hold no company rows.
- `scripts/check-queries.mjs` statically enforces that every business query
  binds the company and that `db.ts` sets `app.tenant_id` per transaction.

## Tenant concepts and choices

- **Isolation model.** Shared tables with forced row-level security are the
  default (and current runtime) for all companies; the `tenants` table in
  `migrations/0002_tenants.sql` records an optional `enterprise` tier with its
  own Hyperdrive binding (`HYPERDRIVE_ENTERPRISE`) so a dedicated database can
  be added without changing tool code. The table's check constraint keeps
  `shared` on `HYPERDRIVE` and `enterprise` on `HYPERDRIVE_ENTERPRISE`.
- **Tenant context from the token.** The OAuth access token carries `org_id`
  from the company chosen at consent (`customAccessTokenClaims` in
  `src/auth.ts`). A token without a company is refused by every tool.
- **Switching companies.** `list_my_companies` lists all companies the user
  belongs to with their role. To act in another company the user reconnects
  the MCP client and picks that company; no tool can change the token's
  company.
- **Company picker.** `/sign-in` and `/consent` show a company dropdown when
  the user belongs to more than one company. Choosing a company updates the
  session's active company, and the consent binds the token to it. A company
  the user does not belong to is rejected.
- **Removal and demotion take effect immediately.** `remove_member` deletes
  the membership row (never the last admin), and `update_member_role` changes
  `member` ↔ `admin` (never the owner, never the last admin). The next tool
  call re-reads the role from D1.
- **Tenant-scoped helpers.**
  - `tenantKey(ctx, ...parts)` → `org:<orgId>:<parts>` for KV keys.
  - `tenantObjectName(ctx)` → `tenant:<orgId>` for Durable Objects.
  - `TenantEnvelope` → `{ orgId, userId, requestId }` for queue messages,
    Workflow params, tasks and events.
  - `isSharedTier(ctx)` / `isDedicatedTier(ctx)` type guards.

## Per-company settings

- Stored in `sales.company_settings` in Neon under forced RLS.
- Read through Workers KV first (`org:<orgId>:settings`); a cache miss loads
  from Neon through `forTenant()` and caches the result. If no row exists yet,
  defaults are returned: `currency: "USD"`, `fiscalYearStartDay: 1`,
  `salesThreshold: 0`.
- `update_company_settings` writes with an upsert under RLS, then deletes the
  KV key so the next read is fresh. Validation: currency is a 3-letter
  uppercase ISO 4217 code, fiscal year start day is 1–31, sales threshold is a
  non-negative number.
- A cache failure never breaks the tool: the server logs the failure and falls
  back to Neon.

## The tools

### New company and tenant tools

| Tool | Access | What it does |
| --- | --- | --- |
| `list_my_companies` | Any member | Lists the companies the signed-in user belongs to with role and member count, marks the active company, and tells the user to reconnect to switch. |
| `get_company_details` | Any member | Returns the caller's company: `orgId`, name, slug, settings, member count and creation time. |
| `list_company_members` | Admin only | Lists everyone in the caller's company with name, email and role; returns a 403-style error for members. |
| `get_company_settings` | Any member | Returns the company's currency, fiscal year start day and sales threshold. |
| `update_company_settings` | Admin only | Updates currency, fiscal year start day and sales threshold in Neon and clears the KV cache. |
| `invite_member` | Admin only | Creates a pending Better Auth invitation (7-day expiry) for an email with role `member` or `admin`; refuses existing members and duplicate pending invitations. |
| `remove_member` | Admin only | Removes a member by email from the caller's company; refuses the last admin; the removed member's next call is refused with 401. |
| `update_member_role` | Admin only | Changes a member's role between `member` and `admin`; refuses the owner, the last admin, and members of other companies. |

### Existing sales tools (still available, now with tenant context)

| Tool | What it does |
| --- | --- |
| `describe_schema` | Tables, columns, keys, row counts for your company, and the 1NF/2NF/3NF explanation. |
| `answer_business_question` | One of ten fixed questions (`monthly_revenue`, `top_products`, `top_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `repeat_customers`, `best_selling_products`, `customer_orders`, `monthly_growth`). |
| `compare_designs` | Compares the flat spreadsheet design with the 3NF design for three questions. |
| `list_orders` | Filtered, cursor-paginated order list (`limit` 1–50, date range, customer/product filters). |
| `get_sales_summary` | Totals by month, product or customer with overall totals. |
| `create_order` | Validated write: resolves customer and products inside the caller's company, copies current prices into order lines, writes order + lines in one transaction. |

Every company tool input schema is `.strict()` and empty (except the values
being set), so passing a company ID or user ID is rejected as an unknown
argument.

## Testing

```bash
npm run check:queries   # static query check (passed)
npm run test:unit       # 78 tests across 4 files (passed, ~59 s)
npm run test:matrix     # 27 tests on the real dev Neon branch (passed, ~112 s)
npm run verify          # check + unit + matrix in order
npm run typecheck       # wrangler types && tsc
npm run build           # wrangler deploy --dry-run
```

Results on the final code:

- `npm run check:queries` →
  `Query check passed: every business query binds org_id = $1 and forTenant() sets the tenant per transaction.`
- `npm run test:unit` → `Test Files 4 passed (4)`, `Tests 78 passed (78)`
- `npm run test:matrix` → `Test Files 1 passed (1)`, `Tests 27 passed (27)`

### Unit tests (`test/`)

- `auth.test.ts` — protected MCP endpoint discovery, OAuth metadata, sign-in
  and consent pages, CSRF/origin checks, access token company claim (consent
  company, membership fallback, no company for non-members), message pages, and
  the multi-company picker (including rejecting a company the user is not in).
- `sales.test.ts` — the advertised tool list (sales + production + company
  tools), validation, annotations, safe database errors, company details and
  settings for each company, refusal of `orgId`/`userId` arguments, admin-only
  refusals with 403, `invite_member` (no duplicate members/invitations),
  `remove_member` (next call refused, last admin protected, cross-company
  email cannot be removed), `update_member_role` (role changes apply on the
  next call, last admin protected, cross-company refused), and the admin
  `list_company_members` tool.
- `tenant.test.ts` — tenant context resolution from the verified token and D1
  membership, null for a company the user doesn't belong to, null after
  removal, context passed to a working tool, `tenantKey` / `tenantObjectName` /
  tier guards / `TenantEnvelope` fields, and `forTenant` not running the
  callback when the database is unreachable.
- `tests/tenancy/cross-tenant.test.ts` — tenant helper checks (`tenantKey`
  prefix, `tenantObjectName`, tier guards, `resolveTenantContext` for a member
  and for a non-member). The full Neon-backed cross-tenant checks run in the
  data matrix.

### Data matrix (`test/data-matrix.test.ts`, 27 tests)

Runs in Node against the `step-06-dev` Neon branch through the same
least-privilege `stockroom_connector` role the Worker uses, with the same
`forTenant()` code path (only `cloudflare:workers` is stubbed). It now covers
**eight** business tables, including `sales.company_settings`:

1. Catalog and roles — no superuser/BYPASSRLS, forced RLS on every table,
   policies pin `app.tenant_id` and `org_id` in USING and WITH CHECK, no
   executable SECURITY DEFINER function, no unprotected views, no TRUNCATE, no
   CREATE TABLE for the connector.
2. No tenant set — every table returns zero rows.
3. Company isolation — as `org-a` and `org-b`, a query with **no WHERE clause**
   still returns only that company's rows from every table.
4. Cross-company writes — INSERTs for the other company fail with SQLSTATE
   42501; UPDATEs cannot move rows between companies or touch the other's rows.
5. One reused connection with 100 alternating company transactions never
   leaks the previous company's setting.
6. Every tool as `org-a` — schema, business questions, design comparison,
   orders, summaries, order creation (including identical "not found" errors
   for another company's rows and nonexistent rows), created order invisible
   to `org-b`, sale-time price copy, concurrent `org-a`/`org-b` calls, and
   `org-b` order creation isolated from `org-a`.
7. Company settings — `readCompanySettings` / `writeCompanySettings` read and
   write each company's own row under RLS.
8. Static query check — passes for every business SQL literal in `src/`.

The matrix takes about 112 seconds because it runs against a live Neon branch;
it leaves no rows behind (it seeds and deletes only its own `org-a`/`org-b`
data).

## Screenshots

All screenshots are committed in this folder and embedded in
[`RELEASE_NOTES.md`](./RELEASE_NOTES.md) via raw GitHub URLs:

| File | What it shows |
| --- | --- |
| `claude_mcp_details.png` | Claude custom connector details for `learn-mcp-step-07`, connected to `/mcp`, with read-only and write/delete tools listed. |
| `chatgpt_mcp_details.png` | ChatGPT app `step7-multitenancy` showing the `Read 9` tools, including `list_company_members` and `list_my_companies`. |
| `tenant_selection_claude.png` | Claude OAuth consent "Allow access to Stockroom" with the Company picker: Company A (admin), Companies B–F (member). |
| `claude.png` | Claude as Company A **admin**: can list all company members and view all settings. |
| `membership_permissions_claude.png` | Claude as a **member**: can view settings, cannot list members ("No, admin only"). |
| `member_permission_details_chatgpt.png` | ChatGPT as a **member**: cannot list members, view roles, update settings or manage members; can view settings. |
| `chatgpt.png` | ChatGPT as **admin**: can manage members and view/update company settings. |
| `companybdetails_claude.png` | Claude showing Company B (slug `company-b`) with the caller's role as **Member**. |
| `chatgpt-company-details.png` | ChatGPT showing Company A (slug `company-a`), role **Admin**, status Active. |
| `chatgpt_tenant.png` | ChatGPT showing Company B (slug `company-b`), role **Member**, status Inactive. |

## Prompts to try in Claude and ChatGPT

Connect `https://learn-mcp-step-07.samiya-says-hello-world.workers.dev/mcp`,
sign in, choose a company at consent, then try:

1. "List all the companies I belong to and my role in each."
2. "What company am I connected to right now? Show its name, slug, role and member count."
3. "List all members of my company with their roles and emails."
4. "Show my company settings: currency, fiscal year start day and sales threshold."
5. "As a member, can I list all members of my company and see all settings? Use a 5-row table and a one-line conclusion."
6. "As a company admin, can I list all members of my company and see all settings? Use a 5-row table and a one-line conclusion."
7. "Update our company currency to EUR and the sales threshold to 5000." (Refused for a member; succeeds for an admin.)
8. "Invite `teammate@example.com` as a member." (Admin only; a duplicate pending invite is refused.)
9. "Remove `teammate@example.com` from the company." (Admin only; the last admin cannot be removed.)
10. "Promote `teammate@example.com` to admin." (Admin only; the owner and last admin are protected.)
11. "List my orders for this company." (Only the connected company's rows are returned.)
12. "Show me order 9001 from the other company." (Refused / not found; no cross-company data is returned.)
13. Reconnect the connector and choose a different company from the picker, then ask "What company am I connected to now?" and repeat a members check to confirm the role changed for that company.

## Deployment and configuration

- **Worker:** `learn-mcp-step-07` at
  `https://learn-mcp-step-07.samiya-says-hello-world.workers.dev`, serving
  Streamable HTTP at `/mcp`.
- **D1 (auth):** `learn-mcp-step-04-auth` (`DB` binding), shared with steps
  04–06 so existing accounts, companies and roles still work.
- **KV:** namespace `7425fd907ee44723a7024a3c1ae96b5f` (`KV` binding) used for
  the per-company settings cache. Keys start with `org:<orgId>:settings`.
- **Neon:** `step-07` branch created from the step 06 branch; local `.neon`
  points at `step-07-dev` (ignored by Git).
- **Hyperdrive:** `learn-mcp-step-06-db` (`HYPERDRIVE` binding,
  `d790a6ca82a947edbec0a7682584ab46`), caching disabled, using the
  `stockroom_connector` role.
- **Migrations:** `npm run db:migrate` applies Neon migrations in order,
  including `0002_tenants.sql`; D1 migrations in `migrations/` are for Better
  Auth (`0001_auth.sql`) and apply through Wrangler.
- **Secrets:** only `BETTER_AUTH_SECRET` is a Worker secret; `.dev.vars` holds
  the local values and is ignored by Git. Only `.dev.vars.example` is
  committed — no connection strings or passwords in the repo.

## File map

- `src/tenant.ts` — `TenantContext`, `resolveTenantContext`, `tenantKey`,
  `tenantObjectName`, `TenantEnvelope`, `isSharedTier`, `isDedicatedTier`
- `src/identity.ts` — `Identity`, `isAdmin`, `resolveIdentity` (D1 membership
  re-check on every request)
- `src/db.ts` — Hyperdrive `pg` client, `forTenant()` transaction helper,
  `TenantDb`, sanitised error helpers
- `src/company-settings.ts` — settings types/defaults, KV-cached read, RLS
  upsert write, cache invalidation, validation, `adminGuard`
- `src/index.ts` — OAuth routes, `/mcp`, company tools (`list_my_companies`,
  `get_company_details`, `list_company_members`, `get_company_settings`,
  `update_company_settings`, `invite_member`, `remove_member`,
  `update_member_role`)
- `src/auth.ts` — Better Auth with JWT, organization and MCP plugins; company
  in access token claims
- `src/pages.ts`, `src/session.ts` — sign-in, consent and company-picker pages
- `src/sales.ts` — step 05 read-only sales tools
- `src/sales-production.ts` — step 06 production sales tools (`list_orders`,
  `get_sales_summary`, `create_order`)
- `src/sales-common.ts`, `src/tool-errors.ts`, `src/zod-init.ts` — shared
  helpers
- `src/oauth-network.ts` — OAuth client registration policy
- `src/bad-tools.ts` — test/demo helper tools
- `migrations/0001_auth.sql` — D1 auth schema; `migrations/0002_tenants.sql` —
  Neon `tenants` directory with tier/binding constraints
- `scripts/migrate.mjs`, `scripts/seed-demo.mjs`, `scripts/check-queries.mjs`
- `test/auth.test.ts`, `test/sales.test.ts`, `test/tenant.test.ts`,
  `test/data-matrix.test.ts`, `tests/tenancy/cross-tenant.test.ts`
- `test/support/pg-stub.ts`, `test/support/cloudflare-workers-stub.ts`,
  `test/apply-migrations.ts`
- `vitest.config.ts` (unit), `vitest.matrix.config.ts` (live Neon matrix)
- `wrangler.jsonc` — Worker `learn-mcp-step-07`, D1, KV and Hyperdrive bindings
- `.dev.vars.example` — placeholder names for local values (no secrets)
- `RELEASE_NOTES.md` — GitHub release notes for tag `step-07-done`, with all
  10 screenshots embedded via raw GitHub URLs
- `claude.png`, `chatgpt.png`, and the extra evidence screenshots listed above

## Before submitting

Step 07 code, configuration, notes, screenshots and release notes are in
`step-07-multi-tenancy/`, committed and pushed to my fork on GitHub, and the
release is published with tag `step-07-done`.

- [x] Live `/mcp` URL at the top of this file, deployed as `learn-mcp-step-07`
- [x] Every request resolves tenant context from the verified token; membership
      and role are re-read from D1 on every call
- [x] No tool accepts a company or user ID; every company tool uses a strict
      schema
- [x] Cross-tenant and company tools tested in the data matrix (27 tests
      passing) and unit tests (78 passing)
- [x] Static query check passes and `adminGuard` / role checks tested
- [x] Company settings stored in Neon under RLS and cached in KV under
      `org:<orgId>:settings`, cache cleared on update
- [x] `0002_tenants.sql` migration adds the tenant directory with tier/binding
      constraints
- [x] Works in Claude and ChatGPT with screenshots in this folder:
      `claude.png`, `chatgpt.png`, and extra evidence screenshots
- [x] `.dev.vars`, `.neon` and all connection strings are ignored by Git; only
      `.dev.vars.example` is present — no secrets committed
- [x] README.md untouched; this file is `NOTES.md`
- [x] `RELEASE_NOTES.md` pushed with raw GitHub image URLs
- [x] All step 07 files pushed to the fork; tagged `step-07-done`
