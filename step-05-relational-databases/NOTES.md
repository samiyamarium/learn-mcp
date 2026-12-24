https://learn-mcp-step-05.samiya-says-hello-world.workers.dev/mcp

# Step 05 — Relational Databases and Normal Forms with Neon

## What this step does

Step 04's authenticated server, with the KV notes replaced by a real business
database:

- Auth data stays in **D1**.
- Business data lives in **Neon Postgres**, reached with the
  `@neondatabase/serverless` HTTP driver and the `DATABASE_URL` secret.
- Migrations take a flat sales spreadsheet through **1NF → 2NF → 3NF**.
- Three read-only tools answer questions from the normalized schema:
  `describe_schema`, `answer_business_question` and `compare_designs`.
- `list_company_members` (admin only) and the OAuth sign-in pages are unchanged
  from step 04.

## Set up Neon

1. In the Neon console, create a project for the bootcamp.
2. Create a branch called `step-05` for this step, then a second branch
   `step-05-dev` from it. Use `step-05-dev` while building; a later step can
   replace or reset the branch without touching the graded one.
3. Open **Connect** on the branch and copy the connection string (it includes
   the password and `sslmode=require`).
4. Put it in `.dev.vars` (copy `.dev.vars.example` first):

   ```text
   BETTER_AUTH_SECRET=...
   DATABASE_URL=postgresql://user:password@host.neon.tech/neondb?sslmode=require
   ```

   Never commit `.dev.vars`.
5. Apply the migrations:

   ```bash
   cd step-05-relational-databases
   npm install
   npm run db:migrate
   ```

   The runner applies each file in `db/migrations/` in order, in its own
   transaction, and records it in `public.schema_migrations`. Re-running skips
   files that already ran.
6. Copy the demo company's data into your own company. Find your company id by
   asking `list_company_members` in Claude (you are the admin of your personal
   company; the result includes `companyId`), or read it from D1:

   ```bash
   npx wrangler d1 execute learn-mcp-step-04-auth --remote \
     --command 'SELECT organizationId, userId FROM member'
   ```

   Then:

   ```bash
   npm run db:seed -- <your-org-id>
   ```

7. For the deployed Worker, set both secrets and deploy when you are ready:

   ```bash
   npx wrangler secret put BETTER_AUTH_SECRET
   npx wrangler secret put DATABASE_URL
   npm run deploy
   ```

   Use the connection string of the `step-05` branch for the deployed server,
   not `step-05-dev`.

`migrations/` still belongs to D1 (Better Auth). Neon migrations live in
`db/migrations/`. The two systems are deliberately separate.

> **What this deployment actually uses.** One Neon branch only: `production`
> (`br-icy-surf-bdcawjxs`, project `dawn-sunset-39742753`). Local development and
> the deployed Worker share it, so the `step-05` / `step-05-dev` split above was
> not created. All four migrations are applied there and the data is seeded for
> the company `3Qy10rAqO2vpzL9LLFJF26TeHenK72oo`. Before step 06 resets or
> migrates this branch, create a `step-05` branch snapshot so the graded
> step-05 server keeps working.

### Faster path with the Neon CLI

This folder is also linked to a Neon project through `.neon` (ignored by Git),
and `neon.ts` declares the branch policy with Postgres only. To recreate the
link and refresh the environment variables:

```bash
neon init -y --org-id org-icy-night-31581408 \
  --project-id dawn-sunset-39742753 --branch production --services postgres
neon deploy
```

`neon deploy` writes `DATABASE_URL` and `DATABASE_URL_UNPOOLED` to
`.env.local`. Copy both into `.dev.vars`, because Wrangler reads `.dev.vars`,
not `.env.local`. The Worker uses the pooled `DATABASE_URL`; the migration and
seed scripts prefer the direct `DATABASE_URL_UNPOOLED`. Both files stay out of
Git.

## The data

The sample is a year of sales: 12 months × 4 orders × 2 lines = 96 raw rows,
8 customers, 10 products, 3 categories. The seed loads it for a company called
`demo`; `npm run db:seed` copies it into your company.

Every business table carries `org_id`, and `org_id` is part of every primary
key and foreign key. A row physically cannot point at another company's row.

### 3NF design

```mermaid
erDiagram
  CUSTOMERS ||--o{ ORDERS : places
  ORDERS ||--|{ ORDER_ITEMS : contains
  PRODUCTS ||--o{ ORDER_ITEMS : "sold as"
  CATEGORIES ||--o{ PRODUCTS : groups

  CUSTOMERS {
    text org_id PK
    bigint customer_id PK
    text name
    text email
    text city
  }
  CATEGORIES {
    text org_id PK
    bigint category_id PK
    text name
    text description
  }
  PRODUCTS {
    text org_id PK
    bigint product_id PK
    text product_name
    numeric current_price
    bigint category_id FK
  }
  ORDERS {
    text org_id PK
    bigint order_id PK
    text order_ref
    date order_date
    bigint customer_id FK
  }
  ORDER_ITEMS {
    text org_id PK
    bigint order_id PK
    integer line_no PK
    bigint product_id FK
    integer quantity
    numeric unit_price
  }
```

`staging.flat_sales` keeps the raw spreadsheet (plus the planted anomalies) so
`compare_designs` can run the same question against both shapes. The 1NF
intermediate table is `staging.flat_sales_1nf`.

## The 1NF → 2NF → 3NF walkthrough

### 1NF — one value per cell (`0002_1nf.sql`)

**Rule:** every cell holds one value; no repeating groups.

**What breaks it:** `staging.flat_sales.product_name`. Three rows contain
`Notebook, Pen, Stapler` — three products in one cell, so no query can count or
price them separately.

**Fix:** create `staging.flat_sales_1nf` and split those rows into one row per
product, with the real prices (320 + 480 + 900 = 1700 instead of the 1650
bundle price). A `CHECK` makes the rule visible in the schema. Customer and
product details are still repeated on every line, so this is only 1NF.

```sql
SELECT product_name FROM staging.flat_sales
WHERE org_id = 'demo' AND strpos(product_name, ',') > 0;
```

### 2NF — the whole key (`0003_2nf.sql`)

**Rule:** in a table with a composite key, every non-key column depends on the
whole key, not part of it.

**What breaks it:** the order lines have the natural key
`(order_ref, product_name)`.

- `order_date` and all `customer_*` columns depend only on `order_ref`.
- `category_*` and the catalog price depend only on `product_name`.

**Fix:** three tables.

- `sales.orders` — one row per order (`order_ref`, `order_date`, customer facts).
- `sales.products` — one row per product (`product_name`, category facts,
  `current_price`).
- `sales.order_items` — one row per line (`order_id`, `product_id`,
  `quantity`, `unit_price`), with composite foreign keys that include
  `org_id`.

The migration also cleans spelling variants so one real product gets one id:
`a4 paper` and `A4 Paper (500 sheets)` become `A4 Paper`, and
`office supplies` becomes `Office Supplies`.

Two 3NF problems remain, on purpose: the customer facts on `orders` and the
category facts on `products`.

### 3NF — no fact depends on another non-key column (`0004_3nf.sql`)

**Rule:** every non-key column depends on the key, the whole key, and nothing
but the key.

**What breaks it:**

- `sales.orders.customer_name`, `customer_email` and `customer_city`: the city
  is a fact about the customer. Repeating it means two different values for one
  customer, and changing it means editing every order.
- `sales.products.category_name` and `category_description`: the description is
  a fact about the category, not about each product.

**Fix:**

- `sales.customers` — one row per customer, unique on `(org_id, lower(email))`.
- `sales.categories` — one row per category, unique on `(org_id, lower(name))`.
- `orders.customer_id` and `products.category_id` point at them with composite
  foreign keys.

The city variants are tidied during the move (`karachi`, `Karachi, PK` and
`Karachi` all become `Karachi`). That is a data-quality step, not a normal-form
rule, and it only works because the design gives the customer one row where the
tidied value can live.

### The copy we keep on purpose

`order_items.unit_price` stays even though `products.current_price` exists.
It records **the price the customer actually paid**. The catalog price of A4
Paper rose from 1250 to 1350 in July; both prices are correct for their date.
Removing `unit_price` would rewrite history every time the catalog changed.

```sql
SELECT p.product_name, p.current_price,
       min(oi.unit_price) AS lowest_paid, max(oi.unit_price) AS highest_paid
FROM sales.products p
JOIN sales.order_items oi
  ON oi.org_id = p.org_id AND oi.product_id = p.product_id
WHERE p.org_id = 'demo'
GROUP BY p.org_id, p.product_id, p.product_name
HAVING count(DISTINCT oi.unit_price) > 1;
```

## See the anomalies for yourself

Run these against the Neon branch in the Neon SQL editor. They are read-only, or
wrapped in a transaction you roll back.

**Update anomaly — one customer, three city spellings.**

```sql
SELECT customer_city, count(*) AS rows
FROM staging.flat_sales
WHERE org_id = 'demo' AND customer_name = 'Ayesha Traders'
GROUP BY customer_city ORDER BY rows DESC;

UPDATE staging.flat_sales
SET customer_city = 'Karachi'
WHERE org_id = 'demo' AND customer_name = 'Ayesha Traders'
  AND customer_city = 'karachi';
-- The 'Karachi, PK' rows are still different: the same fix has to be repeated
-- for every spelling in every row.
```

**Insert anomaly — no place for a customer without an order.** In the flat
table every customer fact lives on an order row, so adding a customer before
their first order means inventing an order (and a product and a price). In the
3NF design it is one row:

```sql
INSERT INTO sales.customers (org_id, name, email, city)
VALUES ('demo', 'New Customer', 'new@example.com', 'Quetta');
```

**Delete anomaly — deleting the last order deletes the customer.**

```sql
BEGIN;
SELECT count(*) FROM staging.flat_sales
WHERE org_id = 'demo' AND customer_name = 'Fine Foods';

DELETE FROM staging.flat_sales
WHERE org_id = 'demo' AND customer_name = 'Fine Foods';

SELECT count(*) FROM staging.flat_sales
WHERE org_id = 'demo' AND customer_name = 'Fine Foods'; -- 0: the customer is gone
ROLLBACK;
```

**1NF anomaly — a cell with three products.**

```sql
SELECT order_ref, product_name, unit_price
FROM staging.flat_sales
WHERE org_id = 'demo' AND strpos(product_name, ',') > 0;
```

**Why the totals differ.** The bundle price (1650) is 50 less than the three
products sold separately (1700). With three bundle rows, the flat table
understates revenue by 150. `compare_designs` reports exactly that.

## The tools

| Tool | What it does |
| --- | --- |
| `describe_schema` | Tables, columns, primary and foreign keys, row counts for your company, and what 1NF/2NF/3NF mean here. |
| `answer_business_question` | One of ten fixed questions: `monthly_revenue`, `top_products`, `top_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `repeat_customers`, `best_selling_products`, `customer_orders` (needs `customer`), `monthly_growth`. |
| `compare_designs` | Runs `revenue_by_city`, `top_products` or `customer_totals` against the flat table and the 3NF tables, and lists the anomalies behind the differences. |

Every query is written here, in `src/sales.ts`, with `$1` fixed to the
signed-in company. The model chooses a question **name**; it never supplies SQL
and never chooses a company.

### Prompts to try in Claude and ChatGPT

1. "Explain the sales database schema. Why are orders and order_items separate
   tables, and what does third normal form mean here?"
2. "What was our revenue each month this year, and how did it change from month
   to month?"
3. "Who are our top five customers by revenue, and which cities are they in?"
4. "Compare the old spreadsheet with the normalized design for revenue by city.
   Why do the numbers differ?"
5. "Why did the old spreadsheet give Ayesha Traders more than one city? Show me
   what the normalized design does instead."

## Testing

```bash
npm run build   # Wrangler bundles the Worker (dry run)
npm test        # auth, tool surface, validation, admin checks (26 tests)
npm run typecheck
```

The Worker test runtime has no Neon connection, so the automated tests cover
the auth path, the tool list and validation, and the tools' clear
"not configured" message. The SQL and the data were checked against a real
Postgres-compatible runtime while building this step, and are exercised for
real in the manual pass below.

Manual pass:

1. `npm run dev`, then point MCP Inspector at `http://localhost:8787/mcp` (or
   use the deployed URL).
2. Sign in, consent, then call `describe_schema`. Check the row counts match
   your seeded company (8 customers, 3 categories, 10 products, 48 orders, 102
   order lines, 96 raw rows).
3. Call each question in `answer_business_question` at least once. Check
   `customer_orders` asks for a customer when you leave it out.
4. Run `compare_designs` for all three comparisons. The flat total should be
   150 lower than the normalized total, and the anomaly list should mention the
   bundle cell, the A4 spellings, the city spellings and the price change.
5. Repeat in Claude and ChatGPT. The screenshots are in this folder:
   `claude.png` and `chatgpt.png` (schema explanation),
   `claude_revenue.png` and `chatgpt_revenue.png` (monthly revenue),
   `claude_city_anomaly.png` and `chatgpt_city_anomaly.png` (why Ayesha
   Traders had more than one city). All are trimmed to the chat area with the
   left sidebar blurred so no account or workspace details are shown.

## Tenant isolation

- The company comes only from the verified token (`org_id` claim), then the
  membership is re-read from D1 on every request.
- Every business query filters `org_id = $1`, set by `queryForOrg` in
  `src/db.ts`, not by the tool handler.
- Every primary key and foreign key includes `org_id`, so a cross-company
  reference fails at the database.
- `describe_schema` reads schema metadata globally (it is not business data),
  but all row counts are filtered by company.
- Row-level security is **not** in this step. Step 06 adds it as a second guard
  behind these queries.

## File map

- `db/migrations/0001_staging_flat_sales.sql` — raw spreadsheet and anomalies
- `db/migrations/0002_1nf.sql` — split multi-product cells
- `db/migrations/0003_2nf.sql` — orders, products, order_items
- `db/migrations/0004_3nf.sql` — customers and categories, foreign keys
- `scripts/migrate.mjs` — migration runner (`npm run db:migrate`)
- `scripts/seed-demo.mjs` — copy demo rows into your company (`npm run db:seed`)
- `src/sales.ts` — the three read-only tools and their fixed SQL
- `src/db.ts` — Neon client and the company-scoped query helper
- `src/tool-errors.ts` — shared recoverable tool errors
- `src/index.ts` — OAuth routes, `/mcp`, and the admin tool
- `src/auth.ts`, `src/identity.ts`, `src/session.ts`, `src/pages.ts` — unchanged
  auth from step 04
- `migrations/0001_auth.sql` — D1 auth schema (not Neon)
- `claude*.png`, `chatgpt*.png` — screenshots from Claude and ChatGPT

## Before submitting

- [x] `NOTES.md` starts with the live `/mcp` URL
- [x] Screenshots `claude.png` and `chatgpt.png` committed
- [x] `npm test` and `npm run typecheck` pass
- [x] No `.dev.vars`, connection string or password committed
- [x] Tagged `step-05-done` and push in GitHub Desktop
