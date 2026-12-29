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
  dateStringSchema,
  formatNumber,
  isCalendarDate,
  likePattern,
  markdownTable,
  roundMoney,
  rowsSchema,
  todayIso,
  type ResultRow,
} from "./sales-common";
import { missingIdentity, toolError } from "./tool-errors";

/**
 * Step 06: the production data tools.
 *
 *  - list_orders: filters + cursor pagination, small pages for the model.
 *  - get_sales_summary: totals by month, product or customer.
 *  - create_order: validated, transactional write scoped to the signed-in user.
 *
 * All three run through forTenant(), so every query runs in a transaction
 * whose company comes from the verified token. Every SQL statement still names
 * `org_id = $1` as the application-level lock beside row-level security.
 */

// ---------------------------------------------------------------------------
// Cursors for list_orders
// ---------------------------------------------------------------------------

/**
 * A cursor is the (order_date, order_id) of the last row on the previous page,
 * encoded so the model treats it as opaque. Ordering by that pair is unique, so
 * a page boundary never repeats or skips an order.
 */
function encodeCursor(orderDate: string, orderId: number): string {
  return btoa(`${orderDate}|${orderId}`)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function decodeCursor(raw: string): { orderDate: string; orderId: number } | null {
  try {
    const base64 = raw.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const text = atob(padded);
    const match = /^(\d{4}-\d{2}-\d{2})\|(\d{1,18})$/.exec(text);
    if (match === null || !isCalendarDate(match[1])) return null;
    const orderId = Number(match[2]);
    if (!Number.isSafeInteger(orderId) || orderId < 1) return null;
    return { orderDate: match[1], orderId };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// list_orders
// ---------------------------------------------------------------------------

const listOrdersInput = z.object({
  from: dateStringSchema
    .optional()
    .describe("Earliest order date to include, inclusive, as YYYY-MM-DD."),
  to: dateStringSchema
    .optional()
    .describe("Latest order date to include, inclusive, as YYYY-MM-DD."),
  customer: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe("Customer name or email to filter by. Partial, case-insensitive matches are allowed."),
  product: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe("Product name to filter by: returns orders that contain a matching product. Partial, case-insensitive matches are allowed."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe("Page size from 1 to 50. Defaults to 10."),
  cursor: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe("Opaque cursor copied from the previous page's nextCursor. Omit it for the first page."),
});

const listOrdersOutput = z.object({
  orders: z.array(
    z.object({
      order_id: z.number().int(),
      order_ref: z.string(),
      order_date: z.string(),
      customer: z.string(),
      lines: z.number().int().min(1),
      units: z.number().int().min(1),
      total: z.number(),
    }),
  ),
  count: z.number().int().min(0),
  limit: z.number().int().min(1),
  hasMore: z.boolean(),
  nextCursor: z.string().nullable(),
  filters: z.object({
    from: z.string().nullable(),
    to: z.string().nullable(),
    customer: z.string().nullable(),
    product: z.string().nullable(),
  }),
});

type OrderRow = {
  order_id: number;
  order_ref: string;
  order_date: string;
  customer: string;
  lines: number;
  units: number;
  total: number;
};

const LIST_ORDERS_SQL = `
  SELECT
    o.order_id::int AS order_id,
    o.order_ref AS order_ref,
    to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
    c.name AS customer,
    count(oi.line_no)::int AS lines,
    sum(oi.quantity)::int AS units,
    round(sum(oi.quantity * oi.unit_price)::numeric, 2)::float8 AS total
  FROM sales.orders o
  JOIN sales.customers c
    ON c.org_id = o.org_id
   AND c.customer_id = o.customer_id
  JOIN sales.order_items oi
    ON oi.org_id = o.org_id
   AND oi.order_id = o.order_id
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
    AND (
      $4::text IS NULL
      OR c.name ILIKE $4 ESCAPE '\\'
      OR c.email ILIKE $4 ESCAPE '\\'
    )
    AND (
      $5::text IS NULL
      OR EXISTS (
        SELECT 1
        FROM sales.order_items match_item
        JOIN sales.products match_product
          ON match_product.org_id = match_item.org_id
         AND match_product.product_id = match_item.product_id
        WHERE match_item.org_id = o.org_id
          AND match_item.order_id = o.order_id
          AND match_product.product_name ILIKE $5 ESCAPE '\\'
      )
    )
    AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::bigint))
  GROUP BY o.org_id, o.order_id, o.order_ref, o.order_date, c.name
  ORDER BY o.order_date DESC, o.order_id DESC
  LIMIT $8
`;

function listOrdersText(
  orders: OrderRow[],
  filters: { from: string | null; to: string | null; customer: string | null; product: string | null },
  nextCursor: string | null,
): string {
  const filterParts: string[] = [];
  if (filters.from !== null) filterParts.push(`from ${filters.from}`);
  if (filters.to !== null) filterParts.push(`to ${filters.to}`);
  if (filters.customer !== null) filterParts.push(`customer matching "${filters.customer}"`);
  if (filters.product !== null) filterParts.push(`containing product matching "${filters.product}"`);
  const filterLine =
    filterParts.length === 0 ? "" : `\nFilters: ${filterParts.join(", ")}.`;

  if (orders.length === 0) {
    return (
      `No orders matched for your company, newest first.${filterLine}\n\n` +
      (filterParts.length === 0
        ? "Your company may not have any orders yet. If you expected data, ask an administrator to seed it."
        : "Try widening or removing a filter, or start again without a cursor.")
    );
  }

  const heading =
    `Orders for your company, newest first. Showing ${orders.length} order${orders.length === 1 ? "" : "s"} on this page.${filterLine}`;
  const table = markdownTable(orders as unknown as ResultRow[]);
  const more =
    nextCursor === null
      ? "\n\nThat is the last page; there are no more orders."
      : `\n\nMore orders exist. Call list_orders again with the same filters and cursor: "${nextCursor}".`;

  return `${heading}\n\n${table}${more}`;
}

// ---------------------------------------------------------------------------
// get_sales_summary
// ---------------------------------------------------------------------------

const summaryBySchema = z.enum(["month", "product", "customer"]);

const getSalesSummaryInput = z.object({
  by: summaryBySchema.describe(
    "What to group the totals by: month (calendar month as YYYY-MM), product, or customer.",
  ),
  from: dateStringSchema
    .optional()
    .describe("Earliest order date to include, inclusive, as YYYY-MM-DD."),
  to: dateStringSchema
    .optional()
    .describe("Latest order date to include, inclusive, as YYYY-MM-DD."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe("Maximum rows: 1 to 50. Defaults to 12 for month (the most recent 12) and 10 for product or customer."),
});

const summaryTotalsSchema = z.object({
  orders: z.number().int().min(0),
  units: z.number().int().min(0),
  revenue: z.number(),
  averageOrderValue: z.number(),
});

const getSalesSummaryOutput = z.object({
  by: summaryBySchema,
  columns: z.array(z.string()),
  rows: rowsSchema,
  rowCount: z.number().int().min(0),
  totals: summaryTotalsSchema,
});

const SUMMARY_TOTALS_SQL = `
  SELECT
    count(DISTINCT o.order_id)::int AS orders,
    coalesce(sum(oi.quantity), 0)::int AS units,
    coalesce(round(sum(oi.quantity * oi.unit_price)::numeric, 2), 0)::float8 AS revenue
  FROM sales.orders o
  JOIN sales.order_items oi
    ON oi.org_id = o.org_id
   AND oi.order_id = o.order_id
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
`;

// The most recent `limit` months, then shown in date order.
const SUMMARY_BY_MONTH_SQL = `
  SELECT
    to_char(recent.month_start, 'YYYY-MM') AS month,
    recent.orders AS orders,
    recent.units AS units,
    recent.revenue AS revenue
  FROM (
    SELECT
      date_trunc('month', o.order_date) AS month_start,
      count(DISTINCT o.order_id)::int AS orders,
      sum(oi.quantity)::int AS units,
      round(sum(oi.quantity * oi.unit_price)::numeric, 2)::float8 AS revenue
    FROM sales.orders o
    JOIN sales.order_items oi
      ON oi.org_id = o.org_id
     AND oi.order_id = o.order_id
    WHERE o.org_id = $1
      AND ($2::date IS NULL OR o.order_date >= $2::date)
      AND ($3::date IS NULL OR o.order_date <= $3::date)
    GROUP BY date_trunc('month', o.order_date)
    ORDER BY month_start DESC
    LIMIT $4
  ) recent
  ORDER BY recent.month_start
`;

const SUMMARY_BY_PRODUCT_SQL = `
  SELECT
    p.product_name AS product,
    count(DISTINCT o.order_id)::int AS orders,
    sum(oi.quantity)::int AS units,
    round(sum(oi.quantity * oi.unit_price)::numeric, 2)::float8 AS revenue
  FROM sales.products p
  JOIN sales.order_items oi
    ON oi.org_id = p.org_id
   AND oi.product_id = p.product_id
  JOIN sales.orders o
    ON o.org_id = oi.org_id
   AND o.order_id = oi.order_id
  WHERE p.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
  GROUP BY p.org_id, p.product_id, p.product_name
  ORDER BY revenue DESC, product
  LIMIT $4
`;

const SUMMARY_BY_CUSTOMER_SQL = `
  SELECT
    c.name AS customer,
    c.city AS city,
    count(DISTINCT o.order_id)::int AS orders,
    sum(oi.quantity)::int AS units,
    round(sum(oi.quantity * oi.unit_price)::numeric, 2)::float8 AS revenue
  FROM sales.customers c
  JOIN sales.orders o
    ON o.org_id = c.org_id
   AND o.customer_id = c.customer_id
  JOIN sales.order_items oi
    ON oi.org_id = o.org_id
   AND oi.order_id = o.order_id
  WHERE c.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
  GROUP BY c.org_id, c.customer_id, c.name, c.city
  ORDER BY revenue DESC, customer
  LIMIT $4
`;

function summaryQuery(by: z.infer<typeof summaryBySchema>): {
  text: string;
  columns: string[];
} {
  switch (by) {
    case "month":
      return {
        text: SUMMARY_BY_MONTH_SQL,
        columns: ["month", "orders", "units", "revenue"],
      };
    case "product":
      return {
        text: SUMMARY_BY_PRODUCT_SQL,
        columns: ["product", "orders", "units", "revenue"],
      };
    case "customer":
      return {
        text: SUMMARY_BY_CUSTOMER_SQL,
        columns: ["customer", "city", "orders", "units", "revenue"],
      };
  }
}

function rangeText(from: string | null, to: string | null): string {
  if (from === null && to === null) return "all dates";
  if (from !== null && to !== null) return `${from} to ${to}`;
  if (from !== null) return `from ${from} onward`;
  return `up to ${to}`;
}

// ---------------------------------------------------------------------------
// create_order
// ---------------------------------------------------------------------------

const createOrderItemInput = z
  .object({
    product: z
      .union([z.string().trim().min(1).max(120), z.number().int().positive()])
      .describe("Product name (exact, case-insensitive) or numeric product id."),
    quantity: z
      .number()
      .int()
      .min(1)
      .max(10000)
      .describe("Number of units, from 1 to 10,000."),
  })
  .strict();

const createOrderInput = z
  .object({
    customer: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .describe("Customer name, email, or numeric customer id. Use the exact values from the company's data."),
    orderDate: dateStringSchema
      .optional()
      .describe("Order date as YYYY-MM-DD. Defaults to today in UTC."),
    items: z
      .array(createOrderItemInput)
      .min(1)
      .max(50)
      .describe("One or more order lines. Each product may appear only once; combine quantities instead of repeating it."),
  })
  .strict();

const createOrderOutput = z.object({
  order_id: z.number().int(),
  order_ref: z.string(),
  order_date: z.string(),
  customer_id: z.number().int(),
  customer: z.string(),
  items: z.array(
    z.object({
      line_no: z.number().int().min(1),
      product_id: z.number().int(),
      product: z.string(),
      quantity: z.number().int().min(1),
      unit_price: z.number(),
      line_total: z.number(),
    }),
  ),
  units: z.number().int().min(1),
  total: z.number(),
});

/**
 * A problem with what the user asked for, not a database failure. The message
 * is safe to show the model and always ends with the same "Nothing was
 * created" promise, because forTenant() rolls the whole transaction back.
 */
class OrderInputError extends Error {}

const FIND_CUSTOMER_EXACT_SQL = `
  SELECT customer_id::int AS customer_id, name AS name, email AS email
  FROM sales.customers
  WHERE org_id = $1
    AND (
      lower(email) = lower($2)
      OR lower(name) = lower($2)
      OR customer_id::text = $2
    )
  ORDER BY customer_id
  LIMIT 3
`;

const FIND_CUSTOMER_PARTIAL_SQL = `
  SELECT customer_id::int AS customer_id, name AS name, email AS email
  FROM sales.customers
  WHERE org_id = $1
    AND (name ILIKE $2 ESCAPE '\\' OR email ILIKE $2 ESCAPE '\\')
  ORDER BY name, customer_id
  LIMIT 2
`;

// The not-found message never echoes the input and never says whether a row
// exists for another company: a missing row and a hidden row look identical.
const CUSTOMER_NOT_FOUND =
  "No matching customer exists in your company. Nothing was created. Check the customer name, email, or id, or ask for the top_customers summary to see your customers.";

const PRODUCT_NOT_FOUND =
  "No matching product exists in your company's catalog. Nothing was created. Check the product name or id, or ask for the top_products summary to see product names.";

const FIND_PRODUCT_EXACT_SQL = `
  SELECT
    product_id::int AS product_id,
    product_name AS product_name,
    current_price::float8 AS current_price
  FROM sales.products
  WHERE org_id = $1
    AND (lower(product_name) = lower($2) OR product_id::text = $2)
  ORDER BY product_id
  LIMIT 3
`;

const FIND_PRODUCT_PARTIAL_SQL = `
  SELECT
    product_id::int AS product_id,
    product_name AS product_name,
    current_price::float8 AS current_price
  FROM sales.products
  WHERE org_id = $1
    AND product_name ILIKE $2 ESCAPE '\\'
  ORDER BY product_name, product_id
  LIMIT 2
`;

type CustomerRow = { customer_id: number; name: string; email: string };
type ProductRow = { product_id: number; product_name: string; current_price: number };

async function resolveCustomer(db: TenantDb, input: string): Promise<CustomerRow> {
  const exact = await db.query<CustomerRow>(FIND_CUSTOMER_EXACT_SQL, [input]);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    throw new OrderInputError(
      'More than one customer matches that value. Use the customer\'s email or numeric id. Nothing was created.',
    );
  }

  const partial = await db.query<CustomerRow>(FIND_CUSTOMER_PARTIAL_SQL, [likePattern(input)]);
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    throw new OrderInputError(
      "More than one customer matches that name. Use the customer's exact name, email, or numeric id. Nothing was created.",
    );
  }
  throw new OrderInputError(CUSTOMER_NOT_FOUND);
}

async function resolveProduct(db: TenantDb, input: string | number): Promise<ProductRow> {
  const text = String(input);
  const exact = await db.query<ProductRow>(FIND_PRODUCT_EXACT_SQL, [text]);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    throw new OrderInputError(
      "More than one product matches that value. Use the product's exact name or numeric id. Nothing was created.",
    );
  }

  const partial = await db.query<ProductRow>(FIND_PRODUCT_PARTIAL_SQL, [likePattern(text)]);
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    throw new OrderInputError(
      "More than one product matches that name. Use the product's exact name or numeric id. Nothing was created.",
    );
  }
  throw new OrderInputError(PRODUCT_NOT_FOUND);
}

// The order id comes from the same sequence the seed data uses. The reference
// keeps the seed's SO-<year>-<id> shape and embeds the unique order id, so it
// cannot collide with another order in the same company.
const INSERT_ORDER_SQL = `
  WITH new_order AS (
    SELECT nextval(pg_get_serial_sequence('sales.orders', 'order_id')) AS order_id
  )
  INSERT INTO sales.orders (org_id, order_id, order_ref, order_date, customer_id)
  SELECT
    $1,
    new_order.order_id,
    'SO-' || to_char($2::date, 'YYYY') || '-' ||
      lpad(
        new_order.order_id::text,
        greatest(4, length(new_order.order_id::text)),
        '0'
      ),
    $2::date,
    $3
  FROM new_order
  RETURNING
    order_id::int AS order_id,
    order_ref AS order_ref,
    to_char(order_date, 'YYYY-MM-DD') AS order_date
`;

// unit_price is copied from the product's current_price inside the same
// statement, so the historical price on the line is the catalog price at the
// moment of sale (the deliberate copy from step 5).
const INSERT_ORDER_ITEM_SQL = `
  INSERT INTO sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
  SELECT $1, $2, $3, p.product_id, $4, p.current_price
  FROM sales.products p
  WHERE p.org_id = $1
    AND p.product_id = $5
  RETURNING
    line_no::int AS line_no,
    product_id::int AS product_id,
    quantity::int AS quantity,
    unit_price::float8 AS unit_price
`;

const ORDER_TOTALS_SQL = `
  SELECT
    coalesce(sum(quantity), 0)::int AS units,
    coalesce(round(sum(quantity * unit_price)::numeric, 2), 0)::float8 AS total
  FROM sales.order_items
  WHERE org_id = $1
    AND order_id = $2
`;

type CreatedOrderRow = { order_id: number; order_ref: string; order_date: string };
type CreatedItemRow = {
  line_no: number;
  product_id: number;
  quantity: number;
  unit_price: number;
};

async function createOrderInTenant(
  db: TenantDb,
  input: z.infer<typeof createOrderInput>,
): Promise<z.infer<typeof createOrderOutput>> {
  const customer = await resolveCustomer(db, input.customer);

  const resolved: Array<{ product: ProductRow; quantity: number }> = [];
  const seen = new Set<number>();
  for (const item of input.items) {
    const product = await resolveProduct(db, item.product);
    if (seen.has(product.product_id)) {
      throw new OrderInputError(
        "The same product appears more than once in items. Combine its quantities into one item. Nothing was created.",
      );
    }
    seen.add(product.product_id);
    resolved.push({ product, quantity: item.quantity });
  }

  const orderDate = input.orderDate ?? todayIso();
  const order = await db.first<CreatedOrderRow>(INSERT_ORDER_SQL, [
    orderDate,
    customer.customer_id,
  ]);
  if (order === undefined) {
    throw new Error("order insert returned no row");
  }

  const items: Array<z.infer<typeof createOrderOutput>["items"][number]> = [];
  for (const [index, line] of resolved.entries()) {
    const inserted = await db.first<CreatedItemRow>(INSERT_ORDER_ITEM_SQL, [
      order.order_id,
      index + 1,
      line.quantity,
      line.product.product_id,
    ]);
    if (inserted === undefined) {
      // The product existed a moment ago in this same transaction; if it is
      // gone now, treat it exactly like any other missing product.
      throw new OrderInputError(PRODUCT_NOT_FOUND);
    }
    items.push({
      line_no: inserted.line_no,
      product_id: inserted.product_id,
      product: line.product.product_name,
      quantity: inserted.quantity,
      unit_price: inserted.unit_price,
      line_total: roundMoney(inserted.quantity * inserted.unit_price),
    });
  }

  const totals = await db.first<{ units: number; total: number }>(ORDER_TOTALS_SQL, [
    order.order_id,
  ]);

  return {
    order_id: order.order_id,
    order_ref: order.order_ref,
    order_date: order.order_date,
    customer_id: customer.customer_id,
    customer: customer.name,
    items,
    units: totals?.units ?? 0,
    total: totals?.total ?? 0,
  };
}

function createdOrderText(order: z.infer<typeof createOrderOutput>): string {
  const lines = order.items
    .map(
      (item) =>
        `- ${item.quantity} × ${item.product} @ ${formatNumber(item.unit_price)} = ${formatNumber(item.line_total)}`,
    )
    .join("\n");
  return [
    `Created order ${order.order_ref} (order id ${order.order_id}) for ${order.customer} on ${order.order_date}.`,
    "",
    lines,
    "",
    `Total: ${order.units} unit${order.units === 1 ? "" : "s"}, ${formatNumber(order.total)}.`,
    "",
    "The order and its lines were saved together in one transaction, and each unit price was copied from the product's price at the time of sale.",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

export function registerProductionTools(
  server: McpServer,
  identity: Identity | null,
  tenant: TenantContext | null,
): void {
  server.registerTool(
    "list_orders",
    {
      title: "List orders (filtered and paginated)",
      description:
        "List the signed-in user's company's sales orders, newest first, with order id, reference, date, customer, line count, units and total. Optionally filter by a date range (from/to as YYYY-MM-DD), customer (name or email, partial match), or product (name, partial match). Returns a small page and a nextCursor; to get the next page, call list_orders again with the same filters and cursor set to that nextCursor. Use this when the user asks to see, browse, search or page through orders. Read-only.",
      inputSchema: listOrdersInput,
      outputSchema: listOrdersOutput,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ from, to, customer, product, limit, cursor }) => {
      if (identity === null) return missingIdentity();

      if (from !== undefined && to !== undefined && from > to) {
        return toolError(
          "`from` must be on or before `to`. Nothing was read. Swap the dates or leave one out and try again.",
        );
      }

      let position: { orderDate: string; orderId: number } | null = null;
      if (cursor !== undefined) {
        position = decodeCursor(cursor);
        if (position === null) {
          return toolError(
            "That cursor is not valid. Nothing was read. Start again without a cursor, then pass the exact nextCursor from the previous response.",
          );
        }
      }

      if (!salesDatabaseConfigured()) {
        return toolError(databaseUnavailableMessage("list_orders"));
      }

      const pageSize = limit ?? 10;
      const filters = {
        from: from ?? null,
        to: to ?? null,
        customer: customer ?? null,
        product: product ?? null,
      };

      try {
        const rows = await forTenant(identity, (db) =>
          db.query<OrderRow>(LIST_ORDERS_SQL, [
            filters.from,
            filters.to,
            customer === undefined ? null : likePattern(customer),
            product === undefined ? null : likePattern(product),
            position?.orderDate ?? null,
            position?.orderId ?? null,
            pageSize + 1,
          ]),
        );

        const hasMore = rows.length > pageSize;
        const orders = rows.slice(0, pageSize);
        const last = orders.at(-1);
        const nextCursor =
          hasMore && last !== undefined
            ? encodeCursor(last.order_date, last.order_id)
            : null;

        return {
          content: [{ type: "text", text: listOrdersText(orders, filters, nextCursor) }],
          structuredContent: {
            orders,
            count: orders.length,
            limit: pageSize,
            hasMore,
            nextCursor,
            filters,
          },
        };
      } catch (error) {
        logDatabaseFailure("list_orders", error);
        return toolError(databaseUnavailableMessage("list_orders"));
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales by month, product or customer",
      description:
        "Return a compact sales summary for the signed-in user's company: overall totals (orders, units, revenue, average order value) plus totals grouped by month (YYYY-MM), product, or customer. Optionally restrict to a date range (from/to as YYYY-MM-DD). Returns at most 50 rows (default 12 months or 10 products/customers), so it fits the model's context. Use this when the user asks for revenue totals, a sales summary, best products or customers, or monthly performance rather than individual orders. Read-only.",
      inputSchema: getSalesSummaryInput,
      outputSchema: getSalesSummaryOutput,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ by, from, to, limit }) => {
      if (identity === null) return missingIdentity();

      if (from !== undefined && to !== undefined && from > to) {
        return toolError(
          "`from` must be on or before `to`. Nothing was read. Swap the dates or leave one out and try again.",
        );
      }

      if (!salesDatabaseConfigured()) {
        return toolError(databaseUnavailableMessage("get_sales_summary"));
      }

      const query = summaryQuery(by);
      const rowLimit = limit ?? (by === "month" ? 12 : 10);
      const fromValue = from ?? null;
      const toValue = to ?? null;

      try {
        const { rows, totals } = await forTenant(identity, async (db) => {
          const totalRow = await db.first<{ orders: number; units: number; revenue: number }>(
            SUMMARY_TOTALS_SQL,
            [fromValue, toValue],
          );
          const summaryRows = await db.query<ResultRow>(query.text, [
            fromValue,
            toValue,
            rowLimit,
          ]);
          return {
            rows: summaryRows,
            totals: totalRow ?? { orders: 0, units: 0, revenue: 0 },
          };
        });

        const averageOrderValue =
          totals.orders > 0 ? roundMoney(totals.revenue / totals.orders) : 0;
        const summaryTotals = {
          orders: totals.orders,
          units: totals.units,
          revenue: totals.revenue,
          averageOrderValue,
        };

        const heading = `Sales summary by ${by} for your company (${rangeText(fromValue, toValue)}).`;
        const totalsLine =
          `Orders: ${summaryTotals.orders} · Units: ${summaryTotals.units} · ` +
          `Revenue: ${formatNumber(summaryTotals.revenue)} · Average order value: ${formatNumber(summaryTotals.averageOrderValue)}`;
        const table =
          rows.length === 0
            ? "No sales matched this date range."
            : markdownTable(rows);
        const note =
          by === "month" && rows.length > 0 && rows.length === rowLimit
            ? `\n\nShowing the most recent ${rowLimit} month${rowLimit === 1 ? "" : "s"} in date order.`
            : "";

        return {
          content: [
            { type: "text", text: `${heading}\n${totalsLine}\n\n${table}${note}` },
          ],
          structuredContent: {
            by,
            columns: query.columns,
            rows,
            rowCount: rows.length,
            totals: summaryTotals,
          },
        };
      } catch (error) {
        logDatabaseFailure(`get_sales_summary:${by}`, error);
        return toolError(databaseUnavailableMessage(`get_sales_summary (${by})`));
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create a sales order",
      description:
        "Record a new sales order for the signed-in user's company. This tool WRITES to the database, so call it only when the user has clearly asked to create or record an order and has confirmed the customer, products and quantities; never call it just to explore. Give the customer by name, email or numeric id, and one or more items, each with a product (exact product name, case-insensitive, or numeric product id) and a quantity from 1 to 10,000. orderDate is optional (YYYY-MM-DD, defaults to today in UTC). The order id and reference are generated automatically; prices are copied from the products' current prices; the order and all its lines are saved in one transaction, so either all of it is saved or none of it. Returns the created order with its id, reference and totals, or a clear error explaining what to fix. The company comes from the sign-in token and is never an argument.",
      inputSchema: createOrderInput,
      outputSchema: createOrderOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      if (identity === null) return missingIdentity();

      if (!salesDatabaseConfigured()) {
        return toolError(databaseUnavailableMessage("create_order"));
      }

      try {
        const order = await forTenant(identity, (db) => createOrderInTenant(db, args));
        return {
          content: [{ type: "text", text: createdOrderText(order) }],
          structuredContent: order,
        };
      } catch (error) {
        if (error instanceof OrderInputError) {
          // A user-fixable problem; the transaction has already been rolled back.
          return toolError(error.message);
        }
        logDatabaseFailure("create_order", error);
        return toolError(databaseUnavailableMessage("create_order"));
      }
    },
  );
}
