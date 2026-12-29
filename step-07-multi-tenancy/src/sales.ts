import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Identity } from "./identity";
import { type TenantContext } from "./tenant";
import { isDedicatedTier, isSharedTier } from "./tenant";
import {
  databaseUnavailableMessage,
  forTenant,
  logDatabaseFailure,
  salesDatabaseConfigured,
  type TenantDb,
} from "./db";
import {
  formatCell,
  formatNumber,
  likePattern,
  markdownTable,
  rowsSchema,
  type ResultRow,
} from "./sales-common";
import { registerProductionTools } from "./sales-production";
import { missingIdentity, toolError } from "./tool-errors";

/**
 * The step 5 sales tools, upgraded for step 6.
 *
 * Every question is still a fixed, parameterized query the model picks by
 * name; it never writes SQL. What changed:
 *  - Queries run through Hyperdrive as the least-privilege connector role.
 *  - Every tool runs inside forTenant(), so the company is set for one
 *    transaction by row-level security and still bound as $1 in the SQL.
 *  - The company comes only from the verified token. No tool takes it as input.
 *  - Database errors are reduced to a SQLSTATE in logs and a safe message for
 *    the model, never the row-bearing PostgreSQL message.
 *
 * list_orders, get_sales_summary and create_order live in sales-production.ts.
 */

// ---------------------------------------------------------------------------
// describe_schema
// ---------------------------------------------------------------------------

const describeSchemaOutput = z.object({
  tables: z.array(
    z.object({
      schema: z.string(),
      name: z.string(),
      rowCount: z.number().int().min(0),
      columns: z.array(
        z.object({
          name: z.string(),
          type: z.string(),
          nullable: z.boolean(),
          primaryKey: z.boolean(),
          references: z.string().nullable(),
        }),
      ),
    }),
  ),
});

type ColumnRow = {
  table_schema: string;
  table_name: string;
  column_name: string;
  data_type: string;
  is_nullable: string;
};

type KeyRow = {
  table_schema: string;
  table_name: string;
  column_name: string;
};

type ForeignKeyRow = {
  table_schema: string;
  table_name: string;
  column_name: string;
  foreign_table: string;
  foreign_column: string;
};

/** The tables describe_schema reports, in the order a reader should meet them. */
const DESCRIBED_TABLES = [
  { schema: "sales", table: "customers" },
  { schema: "sales", table: "categories" },
  { schema: "sales", table: "products" },
  { schema: "sales", table: "orders" },
  { schema: "sales", table: "order_items" },
  { schema: "staging", table: "flat_sales" },
] as const;

const COLUMN_SCOPE = `
  table_schema = 'sales'
  OR (table_schema = 'staging' AND table_name = 'flat_sales')
`;

function tableKey(schema: string, table: string): string {
  return `${schema}.${table}`;
}

async function describeSchema(
  db: TenantDb,
): Promise<z.infer<typeof describeSchemaOutput>> {
  // Catalog queries describe the shared schema, so they take no company
  // parameter. They still run inside forTenant() on the connector connection.
  const columnRows = await db.metadata<ColumnRow>(`
    SELECT table_schema, table_name, column_name, data_type, is_nullable
    FROM information_schema.columns
    WHERE ${COLUMN_SCOPE}
    ORDER BY table_schema, table_name, ordinal_position
  `);

  const primaryKeyRows = await db.metadata<KeyRow>(`
    SELECT tc.table_schema, tc.table_name, kcu.column_name
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu
      ON kcu.constraint_name = tc.constraint_name
     AND kcu.constraint_schema = tc.constraint_schema
    WHERE tc.constraint_type = 'PRIMARY KEY'
      AND (
        tc.table_schema = 'sales'
        OR (tc.table_schema = 'staging' AND tc.table_name = 'flat_sales')
      )
  `);

  // Composite foreign keys carry the company in every column, so match the
  // local column to the referenced one by position rather than by name.
  const foreignKeyRows = await db.metadata<ForeignKeyRow>(`
    SELECT
      tc.table_schema,
      tc.table_name,
      kcu.column_name,
      ccu.table_name AS foreign_table,
      ccu.column_name AS foreign_column
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu
      ON kcu.constraint_name = tc.constraint_name
     AND kcu.constraint_schema = tc.constraint_schema
    JOIN information_schema.referential_constraints rc
      ON rc.constraint_name = tc.constraint_name
     AND rc.constraint_schema = tc.constraint_schema
    JOIN information_schema.key_column_usage ccu
      ON ccu.constraint_name = rc.unique_constraint_name
     AND ccu.constraint_schema = rc.unique_constraint_schema
     AND ccu.ordinal_position = kcu.position_in_unique_constraint
    WHERE tc.constraint_type = 'FOREIGN KEY'
      AND tc.table_schema = 'sales'
  `);

  const columnsByTable = new Map<string, ColumnRow[]>();
  for (const column of columnRows) {
    const key = tableKey(column.table_schema, column.table_name);
    const list = columnsByTable.get(key);
    if (list === undefined) columnsByTable.set(key, [column]);
    else list.push(column);
  }

  // Before the migrations run there is nothing to describe. Return the empty
  // list instead of querying tables that do not exist yet.
  if (columnsByTable.size === 0) return { tables: [] };

  const primaryKeys = new Set(
    primaryKeyRows.map((row) =>
      `${tableKey(row.table_schema, row.table_name)}.${row.column_name}`,
    ),
  );

  const references = new Map(
    foreignKeyRows.map((row) => [
      `${tableKey(row.table_schema, row.table_name)}.${row.column_name}`,
      `${row.foreign_table}.${row.foreign_column}`,
    ]),
  );

  const counts = new Map<string, number>();
  for (const { schema, table } of DESCRIBED_TABLES) {
    // Table names come from the fixed list above, never from tool input.
    const rows = await db.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM ${schema}.${table} WHERE org_id = $1`,
    );
    counts.set(tableKey(schema, table), rows[0]?.count ?? 0);
  }

  const tables = DESCRIBED_TABLES.filter(({ schema, table }) =>
    columnsByTable.has(tableKey(schema, table)),
  ).map(({ schema, table }) => {
    const key = tableKey(schema, table);
    return {
      schema,
      name: table,
      rowCount: counts.get(key) ?? 0,
      columns: (columnsByTable.get(key) ?? []).map((column) => ({
        name: column.column_name,
        type: column.data_type,
        nullable: column.is_nullable === "YES",
        primaryKey: primaryKeys.has(`${key}.${column.column_name}`),
        references: references.get(`${key}.${column.column_name}`) ?? null,
      })),
    };
  });

  return { tables };
}

function schemaAsText(tables: z.infer<typeof describeSchemaOutput>["tables"]): string {
  if (tables.length === 0) {
    return "The sales schema is empty. Apply the migrations with `npm run db:migrate`, then try again.";
  }

  const lines: string[] = [
    "Stockroom's sales data is designed in three normal forms:",
    "- 1NF: every cell holds one value. The staging table's multi-product cells were split.",
    "- 2NF: every column depends on the whole key, so orders, products and order lines have their own tables.",
    "- 3NF: customers, categories and products are stored once and referenced by id.",
    "",
    "order_items.unit_price is a deliberate copy: it is the price the customer paid at the time of sale, so a later catalog price change does not rewrite history. products.current_price is the price today.",
    "",
    `Row counts below are only for the signed-in user's company. The raw spreadsheet is kept in staging.flat_sales for comparison.`,
    "",
  ];

  for (const table of tables) {
    lines.push(`${table.schema}.${table.name} — ${table.rowCount} row${table.rowCount === 1 ? "" : "s"}`);
    for (const column of table.columns) {
      const marks = [
        column.primaryKey ? "PK" : null,
        column.references === null ? null : `FK → ${column.references}`,
        column.nullable ? "nullable" : "not null",
      ].filter((mark): mark is string => mark !== null);
      lines.push(`- ${column.name} (${column.type}${marks.length > 0 ? `; ${marks.join("; ")}` : ""})`);
    }
    lines.push("");
  }

  if (tables.every((table) => table.rowCount === 0)) {
    lines.push(
      "This company has no sales rows yet. Run `npm run db:seed -- <your-org-id>` after the migrations so your account sees the sample data.",
    );
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// answer_business_question
// ---------------------------------------------------------------------------

const questionNames = [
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

const questionSchema = z.enum(questionNames);
type Question = (typeof questionNames)[number];

const answerBusinessQuestionInput = z.object({
  question: questionSchema.describe(
    "The fixed business question to run: monthly_revenue (revenue and orders per month), " +
      "top_products (revenue by product), top_customers (revenue by customer), " +
      "revenue_by_category, revenue_by_city, average_order_value, repeat_customers " +
      "(customers with more than one order), best_selling_products (units sold), " +
      "customer_orders (one customer's orders; also pass customer), and monthly_growth " +
      "(month-over-month percentage change).",
  ),
  customer: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe(
      "Required for customer_orders, ignored by the other questions. A customer name or email; partial matches are allowed.",
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe(
      "Maximum rows for ranked questions such as top_products. Defaults to 10. Ignored by questions with a fixed result size.",
    ),
});

const answerBusinessQuestionOutput = z.object({
  question: questionSchema,
  columns: z.array(z.string()),
  rows: rowsSchema,
  rowCount: z.number().int().min(0),
});

const REVENUE_TOTAL = "round(sum(oi.quantity * oi.unit_price)::numeric, 2)::float8 AS revenue";

function answerQuery(
  question: Question,
  customer: string | undefined,
  limit: number,
): { text: string; params: unknown[] } {
  switch (question) {
    case "monthly_revenue":
      return {
        params: [],
        text: `
          SELECT
            to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
            count(DISTINCT o.order_id)::int AS orders,
            ${REVENUE_TOTAL}
          FROM sales.orders o
          JOIN sales.order_items oi
            ON oi.org_id = o.org_id
           AND oi.order_id = o.order_id
          WHERE o.org_id = $1
          GROUP BY date_trunc('month', o.order_date)
          ORDER BY month
        `,
      };

    case "top_products":
      return {
        params: [limit],
        text: `
          SELECT
            p.product_name AS product,
            ${REVENUE_TOTAL},
            sum(oi.quantity)::int AS units
          FROM sales.products p
          JOIN sales.order_items oi
            ON oi.org_id = p.org_id
           AND oi.product_id = p.product_id
          WHERE p.org_id = $1
          GROUP BY p.org_id, p.product_id, p.product_name
          ORDER BY revenue DESC, product
          LIMIT $2
        `,
      };

    case "top_customers":
      return {
        params: [limit],
        text: `
          SELECT
            c.name AS customer,
            c.city,
            count(DISTINCT o.order_id)::int AS orders,
            ${REVENUE_TOTAL}
          FROM sales.customers c
          JOIN sales.orders o
            ON o.org_id = c.org_id
           AND o.customer_id = c.customer_id
          JOIN sales.order_items oi
            ON oi.org_id = o.org_id
           AND oi.order_id = o.order_id
          WHERE c.org_id = $1
          GROUP BY c.org_id, c.customer_id, c.name, c.city
          ORDER BY revenue DESC, customer
          LIMIT $2
        `,
      };

    case "revenue_by_category":
      return {
        params: [],
        text: `
          SELECT
            cat.name AS category,
            ${REVENUE_TOTAL},
            sum(oi.quantity)::int AS units
          FROM sales.categories cat
          JOIN sales.products p
            ON p.org_id = cat.org_id
           AND p.category_id = cat.category_id
          JOIN sales.order_items oi
            ON oi.org_id = p.org_id
           AND oi.product_id = p.product_id
          WHERE cat.org_id = $1
          GROUP BY cat.org_id, cat.category_id, cat.name
          ORDER BY revenue DESC, category
        `,
      };

    case "revenue_by_city":
      return {
        params: [],
        text: `
          SELECT
            c.city,
            count(DISTINCT o.order_id)::int AS orders,
            ${REVENUE_TOTAL}
          FROM sales.customers c
          JOIN sales.orders o
            ON o.org_id = c.org_id
           AND o.customer_id = c.customer_id
          JOIN sales.order_items oi
            ON oi.org_id = o.org_id
           AND oi.order_id = o.order_id
          WHERE c.org_id = $1
          GROUP BY c.city
          ORDER BY revenue DESC, city
        `,
      };

    case "average_order_value":
      return {
        params: [],
        text: `
          WITH order_totals AS (
            SELECT
              o.org_id,
              o.order_id,
              sum(oi.quantity * oi.unit_price) AS total
            FROM sales.orders o
            JOIN sales.order_items oi
              ON oi.org_id = o.org_id
             AND oi.order_id = o.order_id
            WHERE o.org_id = $1
            GROUP BY o.org_id, o.order_id
          )
          SELECT
            count(*)::int AS orders,
            round(avg(total)::numeric, 2)::float8 AS average_order_value,
            round(sum(total)::numeric, 2)::float8 AS revenue,
            round(max(total)::numeric, 2)::float8 AS largest_order
          FROM order_totals
        `,
      };

    case "repeat_customers":
      return {
        params: [limit],
        text: `
          SELECT
            c.name AS customer,
            c.city,
            count(DISTINCT o.order_id)::int AS orders,
            ${REVENUE_TOTAL}
          FROM sales.customers c
          JOIN sales.orders o
            ON o.org_id = c.org_id
           AND o.customer_id = c.customer_id
          JOIN sales.order_items oi
            ON oi.org_id = o.org_id
           AND oi.order_id = o.order_id
          WHERE c.org_id = $1
          GROUP BY c.org_id, c.customer_id, c.name, c.city
          HAVING count(DISTINCT o.order_id) > 1
          ORDER BY revenue DESC, customer
          LIMIT $2
        `,
      };

    case "best_selling_products":
      return {
        params: [limit],
        text: `
          SELECT
            p.product_name AS product,
            sum(oi.quantity)::int AS units,
            ${REVENUE_TOTAL}
          FROM sales.products p
          JOIN sales.order_items oi
            ON oi.org_id = p.org_id
           AND oi.product_id = p.product_id
          WHERE p.org_id = $1
          GROUP BY p.org_id, p.product_id, p.product_name
          ORDER BY units DESC, product
          LIMIT $2
        `,
      };

    case "customer_orders":
      return {
        params: [likePattern(customer ?? ""), limit],
        text: `
          SELECT
            o.order_ref,
            to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
            ${REVENUE_TOTAL},
            sum(oi.quantity)::int AS units
          FROM sales.customers c
          JOIN sales.orders o
            ON o.org_id = c.org_id
           AND o.customer_id = c.customer_id
          JOIN sales.order_items oi
            ON oi.org_id = o.org_id
           AND oi.order_id = o.order_id
          WHERE c.org_id = $1
            AND (c.name ILIKE $2 ESCAPE '\\' OR c.email ILIKE $2 ESCAPE '\\')
          GROUP BY o.org_id, o.order_id, o.order_ref, o.order_date
          ORDER BY o.order_date DESC, o.order_ref
          LIMIT $3
        `,
      };

    case "monthly_growth":
      return {
        params: [],
        text: `
          WITH monthly AS (
            SELECT
              date_trunc('month', o.order_date) AS month_start,
              sum(oi.quantity * oi.unit_price) AS revenue
            FROM sales.orders o
            JOIN sales.order_items oi
              ON oi.org_id = o.org_id
             AND oi.order_id = o.order_id
            WHERE o.org_id = $1
            GROUP BY date_trunc('month', o.order_date)
          )
          SELECT
            to_char(month_start, 'YYYY-MM') AS month,
            round(revenue::numeric, 2)::float8 AS revenue,
            round(
              (((revenue - lag(revenue) OVER (ORDER BY month_start))
                / nullif(lag(revenue) OVER (ORDER BY month_start), 0)) * 100)::numeric,
              1
            )::float8 AS growth_percent
          FROM monthly
          ORDER BY month_start
        `,
      };
  }
}

// ---------------------------------------------------------------------------
// compare_designs
// ---------------------------------------------------------------------------

const comparisonNames = [
  "revenue_by_city",
  "top_products",
  "customer_totals",
] as const;

const comparisonSchema = z.enum(comparisonNames);
type Comparison = (typeof comparisonNames)[number];

const compareDesignsInput = z.object({
  comparison: comparisonSchema.describe(
    "Which question to answer from both designs: revenue_by_city, top_products, or customer_totals.",
  ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe("Maximum rows shown from each design. Defaults to 10."),
});

const designSchema = z.object({
  rows: rowsSchema,
  total: z.number(),
  groupCount: z.number().int().min(0),
});

const compareDesignsOutput = z.object({
  comparison: comparisonSchema,
  flat: designSchema,
  normalized: designSchema,
  anomalies: z.array(z.string()),
  summary: z.string(),
});

type Design = {
  rows: ResultRow[];
  total: number;
  groupCount: number;
};

const COMPARISON_LABEL: Record<Comparison, string> = {
  revenue_by_city: "city",
  top_products: "product",
  customer_totals: "customer",
};

async function flatDesign(db: TenantDb, comparison: Comparison): Promise<Design> {
  const groupQuery = {
    revenue_by_city: `
      SELECT
        customer_city AS city,
        count(DISTINCT order_ref)::int AS orders,
        round(sum(unit_price * quantity)::numeric, 2)::float8 AS revenue
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY customer_city
      ORDER BY revenue DESC, city
    `,
    top_products: `
      SELECT
        product_name AS product,
        round(sum(unit_price * quantity)::numeric, 2)::float8 AS revenue,
        sum(quantity)::int AS units
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY product_name
      ORDER BY revenue DESC, product
    `,
    customer_totals: `
      SELECT
        customer_name AS customer,
        lower(customer_email) AS email,
        count(DISTINCT order_ref)::int AS orders,
        round(sum(unit_price * quantity)::numeric, 2)::float8 AS revenue
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY customer_name, lower(customer_email)
      ORDER BY revenue DESC, customer
    `,
  } satisfies Record<Comparison, string>;

  const rows = await db.query<ResultRow>(groupQuery[comparison]);
  const totalRows = await db.query<{ total: number }>(`
      SELECT coalesce(round(sum(unit_price * quantity)::numeric, 2), 0)::float8 AS total
      FROM staging.flat_sales
      WHERE org_id = $1
    `);

  return {
    rows,
    total: totalRows[0]?.total ?? 0,
    groupCount: rows.length,
  };
}

async function normalizedDesign(
  db: TenantDb,
  comparison: Comparison,
): Promise<Design> {
  const groupQuery = {
    revenue_by_city: `
      SELECT
        c.city,
        count(DISTINCT o.order_id)::int AS orders,
        round(sum(oi.quantity * oi.unit_price)::numeric, 2)::float8 AS revenue
      FROM sales.customers c
      JOIN sales.orders o
        ON o.org_id = c.org_id
       AND o.customer_id = c.customer_id
      JOIN sales.order_items oi
        ON oi.org_id = o.org_id
       AND oi.order_id = o.order_id
      WHERE c.org_id = $1
      GROUP BY c.city
      ORDER BY revenue DESC, city
    `,
    top_products: `
      SELECT
        p.product_name AS product,
        round(sum(oi.quantity * oi.unit_price)::numeric, 2)::float8 AS revenue,
        sum(oi.quantity)::int AS units
      FROM sales.products p
      JOIN sales.order_items oi
        ON oi.org_id = p.org_id
       AND oi.product_id = p.product_id
      WHERE p.org_id = $1
      GROUP BY p.org_id, p.product_id, p.product_name
      ORDER BY revenue DESC, product
    `,
    customer_totals: `
      SELECT
        c.name AS customer,
        c.email AS email,
        count(DISTINCT o.order_id)::int AS orders,
        round(sum(oi.quantity * oi.unit_price)::numeric, 2)::float8 AS revenue
      FROM sales.customers c
      JOIN sales.orders o
        ON o.org_id = c.org_id
       AND o.customer_id = c.customer_id
      JOIN sales.order_items oi
        ON oi.org_id = o.org_id
       AND oi.order_id = o.order_id
      WHERE c.org_id = $1
      GROUP BY c.org_id, c.customer_id, c.name, c.email
      ORDER BY revenue DESC, customer
    `,
  } satisfies Record<Comparison, string>;

  const rows = await db.query<ResultRow>(groupQuery[comparison]);
  const totalRows = await db.query<{ total: number }>(`
      SELECT coalesce(round(sum(oi.quantity * oi.unit_price)::numeric, 2), 0)::float8 AS total
      FROM sales.order_items oi
      WHERE oi.org_id = $1
    `);

  return {
    rows,
    total: totalRows[0]?.total ?? 0,
    groupCount: rows.length,
  };
}

async function flatAnomalies(db: TenantDb): Promise<string[]> {
  const multiProduct = await db.query<{ product_name: string }>(`
      SELECT product_name
      FROM staging.flat_sales
      WHERE org_id = $1 AND strpos(product_name, ',') > 0
      GROUP BY product_name
      ORDER BY product_name
    `);

  const nameVariants = await db.query<{
    product_key: string;
    spellings: number;
    names: string;
  }>(`
      SELECT
        lower(trim(product_name)) AS product_key,
        count(DISTINCT product_name)::int AS spellings,
        string_agg(DISTINCT product_name, ' | ') AS names
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY lower(trim(product_name))
      HAVING count(DISTINCT product_name) > 1
      ORDER BY product_key
    `);

  const cityVariants = await db.query<{
    email: string;
    cities: number;
    names: string;
  }>(`
      SELECT
        lower(customer_email) AS email,
        count(DISTINCT customer_city)::int AS cities,
        string_agg(DISTINCT customer_city, ' | ') AS names
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY lower(customer_email)
      HAVING count(DISTINCT customer_city) > 1
      ORDER BY email
    `);

  const priceVariants = await db.query<{
    product_key: string;
    prices: number;
    lowest: number;
    highest: number;
  }>(`
      SELECT
        lower(trim(product_name)) AS product_key,
        count(DISTINCT unit_price)::int AS prices,
        min(unit_price)::float8 AS lowest,
        max(unit_price)::float8 AS highest
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY lower(trim(product_name))
      HAVING count(DISTINCT unit_price) > 1
      ORDER BY product_key
    `);

  const anomalies: string[] = [];

  if (multiProduct.length > 0) {
    const names = multiProduct.slice(0, 3).map((row) => `"${row.product_name}"`).join(", ");
    anomalies.push(
      `1NF: ${names} stores several products in one cell. Grouping by product counts them as one product, not three.`,
    );
  }

  if (nameVariants.length > 0) {
    const sample = nameVariants
      .slice(0, 3)
      .map((row) => `${row.product_key} (${row.spellings} spellings: ${row.names})`)
      .join("; ");
    anomalies.push(
      `Product names repeat with different spellings: ${sample}. Grouping by the raw name splits one product's sales across several groups.`,
    );
  }

  if (cityVariants.length > 0) {
    const sample = cityVariants
      .slice(0, 3)
      .map((row) => `${row.email} (${row.cities} spellings: ${row.names})`)
      .join("; ");
    anomalies.push(
      `One customer appears in more than one city: ${sample}. Grouping by the raw city puts one customer's orders in several groups.`,
    );
  }

  if (priceVariants.length > 0) {
    const sample = priceVariants
      .slice(0, 3)
      .map((row) => `${row.product_key} (${row.prices} prices, ${row.lowest} to ${row.highest})`)
      .join("; ");
    anomalies.push(
      `The flat table stores several prices for one product: ${sample}. The 3NF design keeps current_price once on products and the price paid on each order line (the copy on purpose).`,
    );
  }

  return anomalies;
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

export function registerSalesTools(
  server: McpServer,
  identity: Identity | null,
  tenant: TenantContext | null,
): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Explain how Stockroom's sales data is organized: tables, columns, primary keys, foreign keys, row counts for the signed-in user's company, and what 1NF, 2NF and 3NF mean in this design. Use when the user asks how the data is structured, why there are several tables, or what a primary or foreign key is. Read-only.",
      inputSchema: z.object({}),
      outputSchema: describeSchemaOutput,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (identity === null) return missingIdentity();
      if (!salesDatabaseConfigured()) {
        return toolError(databaseUnavailableMessage("describe_schema"));
      }

      try {
        const { tables } = await forTenant(identity, (db) => describeSchema(db));
        return {
          content: [{ type: "text", text: schemaAsText(tables) }],
          structuredContent: { tables },
        };
      } catch (error) {
        logDatabaseFailure("describe_schema", error);
        return toolError(databaseUnavailableMessage("describe_schema"));
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer one of ten named sales questions for the signed-in user's company, using fixed SQL written and reviewed by us. Questions: monthly_revenue, top_products, top_customers, revenue_by_category, revenue_by_city, average_order_value, repeat_customers, best_selling_products, customer_orders (also pass customer), and monthly_growth. Use when the user asks about sales, revenue, best customers or products, or order history. The model never supplies SQL and never chooses the company.",
      inputSchema: answerBusinessQuestionInput,
      outputSchema: answerBusinessQuestionOutput,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, customer, limit }) => {
      if (identity === null) return missingIdentity();

      if (question === "customer_orders" && (customer === undefined || customer.length === 0)) {
        return toolError(
          'customer_orders needs a customer. Call it again with customer: "<name or email>", for example customer: "Ayesha Traders". Use top_customers first if you do not know the name.',
        );
      }

      if (!salesDatabaseConfigured()) {
        return toolError(databaseUnavailableMessage("answer_business_question"));
      }

      try {
        const query = answerQuery(question, customer, limit ?? 10);
        const rows = await forTenant(identity, (db) =>
          db.query<ResultRow>(query.text, query.params),
        );
        const columns = rows[0] === undefined ? [] : Object.keys(rows[0]);

        const scope =
          question === "customer_orders"
            ? ` for customer "${customer}"`
            : "";
        const heading = `Results for ${question}${scope}, for your company.`;
        const text =
          rows.length === 0
            ? `${heading}\n\nNo rows. If you expected sales, this company may not have been seeded yet; ask an administrator to run the seed script, then try again.`
            : `${heading}\n\n${markdownTable(rows)}`;

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            question,
            columns,
            rows,
            rowCount: rows.length,
          },
        };
      } catch (error) {
        logDatabaseFailure(`answer_business_question:${question}`, error);
        return toolError(databaseUnavailableMessage(`answer_business_question (${question})`));
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat spreadsheet with the normalized design",
      description:
        "Answer the same sales question twice — once from the raw spreadsheet (staging.flat_sales) and once from the 3NF tables — and report the differences and the data anomalies that cause them. Use when the user asks why normalization matters, why a number differs from the old spreadsheet, or wants to see the flat design's update, insert and delete problems in the data. Read-only.",
      inputSchema: compareDesignsInput,
      outputSchema: compareDesignsOutput,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ comparison, limit }) => {
      if (identity === null) return missingIdentity();
      if (!salesDatabaseConfigured()) {
        return toolError(databaseUnavailableMessage("compare_designs"));
      }

      try {
        const show = limit ?? 10;
        // One transaction on one connection: all three read the same snapshot
        // of the company's rows, and all run under the same tenant setting.
        const [flat, normalized, anomalies] = await forTenant(identity, async (db) => [
          await flatDesign(db, comparison),
          await normalizedDesign(db, comparison),
          await flatAnomalies(db),
        ] as const);

        const difference = normalized.total - flat.total;
        const differenceText =
          Math.abs(difference) < 0.005
            ? "the same total"
            : `${difference > 0 ? "higher" : "lower"} by ${formatNumber(Math.abs(difference))}`;
        const label = COMPARISON_LABEL[comparison];

        const summary = [
          `The raw spreadsheet reports ${formatNumber(flat.total)} in revenue; the normalized tables report ${formatNumber(normalized.total)} (${differenceText}).`,
          `Grouping by ${label} gives ${flat.groupCount} group${flat.groupCount === 1 ? "" : "s"} in the flat table and ${normalized.groupCount} in the normalized design.`,
          anomalies.length > 0
            ? "The differences come from the anomalies listed below, not from missing rows."
            : "No flat-table anomalies were found for this company.",
        ].join(" ");

        const text = [
          `The same question, answered from both designs.`,
          "",
          `**Raw spreadsheet (staging.flat_sales)** — total ${formatNumber(flat.total)}`,
          markdownTable(flat.rows.slice(0, show)),
          "",
          `**Normalized design (3NF)** — total ${formatNumber(normalized.total)}`,
          markdownTable(normalized.rows.slice(0, show)),
          "",
          "**What changed**",
          ...(anomalies.length === 0
            ? ["- No anomalies were detected in this company's raw rows."]
            : anomalies.map((anomaly) => `- ${anomaly}`)),
          "",
          summary,
        ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            comparison,
            flat: {
              rows: flat.rows.slice(0, show),
              total: flat.total,
              groupCount: flat.groupCount,
            },
            normalized: {
              rows: normalized.rows.slice(0, show),
              total: normalized.total,
              groupCount: normalized.groupCount,
            },
            anomalies,
            summary,
          },
        };
      } catch (error) {
        logDatabaseFailure(`compare_designs:${comparison}`, error);
        return toolError(databaseUnavailableMessage(`compare_designs (${comparison})`));
      }
    },
  );

  registerProductionTools(server, identity, tenant);
}
