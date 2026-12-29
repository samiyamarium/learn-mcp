// Copies the demo company's sales data into your own company, so the tools
// show rows for the account you sign in with.
//
// Run it from the step folder, after the migrations:
//   npm run db:seed -- <your-org-id>
//
// Where to find your org id:
//   * In Claude or ChatGPT, ask for `list_company_members` (you are an admin of
//     your personal company). The result includes companyId.
//   * Or read it from D1:
//     npx wrangler d1 execute learn-mcp-step-04-auth --remote \
//       --command 'SELECT organizationId, userId FROM member'
//
// The demo rows keep their ids (1, 2, 3, ...). Each company has its own primary
// key space because every key starts with org_id, so copying ids into another
// company cannot collide with it. Re-running the script is safe: staging rows
// for your company are replaced, and the other tables skip existing rows.

import { neon } from "@neondatabase/serverless";

// Like the migration runner, this script runs as the OWNER role and uses the
// direct host. The owner role keeps BYPASSRLS on Neon, so copying demo rows
// into another company works while forced RLS stays on for the connector role.
// The Worker itself never uses this connection string.
const databaseUrl = process.env.DATABASE_URL_OWNER;
if (!databaseUrl) {
  console.error(
    "No owner connection string is set. Put DATABASE_URL_OWNER in .dev.vars " +
      "(neon connection-string step-06-dev --role-name neondb_owner), then run `npm run db:seed` again.",
  );
  process.exit(1);
}

const orgId = process.argv[2]?.trim();
if (!orgId) {
  console.error("Pass your company id, for example: npm run db:seed -- org_abc123");
  process.exit(1);
}
if (orgId === "demo") {
  console.error("That is the demo company itself. Pass your own company id.");
  process.exit(1);
}

const DEMO = "demo";
const sql = neon(databaseUrl);

const [demoRows] = await sql`
  SELECT count(*)::int AS count FROM sales.customers WHERE org_id = ${DEMO}
`;
if (demoRows.count === 0) {
  console.error(
    "No demo data found. Run `npm run db:migrate` before seeding your company.",
  );
  process.exit(1);
}

console.log(`Copying demo sales data into company ${orgId} ...`);

await sql.transaction([
  // Staging rows have no business ids to preserve, so replace this company's
  // copy instead of risking duplicates on a second run.
  sql`DELETE FROM staging.flat_sales WHERE org_id = ${orgId}`,
  sql`
    INSERT INTO staging.flat_sales (
      org_id, order_ref, order_date, customer_name, customer_email,
      customer_city, product_name, category_name, unit_price, quantity
    )
    SELECT
      ${orgId}, order_ref, order_date, customer_name, customer_email,
      customer_city, product_name, category_name, unit_price, quantity
    FROM staging.flat_sales
    WHERE org_id = ${DEMO}
  `,

  // Normalized tables: copy in dependency order, reusing the same ids.
  sql`
    INSERT INTO sales.customers (org_id, customer_id, name, email, city)
    SELECT ${orgId}, customer_id, name, email, city
    FROM sales.customers
    WHERE org_id = ${DEMO}
    ON CONFLICT DO NOTHING
  `,
  sql`
    INSERT INTO sales.categories (org_id, category_id, name, description)
    SELECT ${orgId}, category_id, name, description
    FROM sales.categories
    WHERE org_id = ${DEMO}
    ON CONFLICT DO NOTHING
  `,
  sql`
    INSERT INTO sales.products (
      org_id, product_id, product_name, current_price, category_id
    )
    SELECT ${orgId}, product_id, product_name, current_price, category_id
    FROM sales.products
    WHERE org_id = ${DEMO}
    ON CONFLICT DO NOTHING
  `,
  sql`
    INSERT INTO sales.orders (
      org_id, order_id, order_ref, order_date, customer_id
    )
    SELECT ${orgId}, order_id, order_ref, order_date, customer_id
    FROM sales.orders
    WHERE org_id = ${DEMO}
    ON CONFLICT DO NOTHING
  `,
  sql`
    INSERT INTO sales.order_items (
      org_id, order_id, line_no, product_id, quantity, unit_price
    )
    SELECT ${orgId}, order_id, line_no, product_id, quantity, unit_price
    FROM sales.order_items
    WHERE org_id = ${DEMO}
    ON CONFLICT DO NOTHING
  `,

  // Keep the identity sequences ahead of the copied ids, so a later write tool
  // cannot collide with a row that was inserted with an explicit id.
  sql`
    SELECT setval(
      pg_get_serial_sequence('sales.customers', 'customer_id'),
      GREATEST((SELECT COALESCE(max(customer_id), 1) FROM sales.customers), 1)
    )
  `,
  sql`
    SELECT setval(
      pg_get_serial_sequence('sales.categories', 'category_id'),
      GREATEST((SELECT COALESCE(max(category_id), 1) FROM sales.categories), 1)
    )
  `,
  sql`
    SELECT setval(
      pg_get_serial_sequence('sales.products', 'product_id'),
      GREATEST((SELECT COALESCE(max(product_id), 1) FROM sales.products), 1)
    )
  `,
  sql`
    SELECT setval(
      pg_get_serial_sequence('sales.orders', 'order_id'),
      GREATEST((SELECT COALESCE(max(order_id), 1) FROM sales.orders), 1)
    )
  `,
]);

const [counts] = await sql`
  SELECT
    (SELECT count(*)::int FROM staging.flat_sales WHERE org_id = ${orgId}) AS flat_rows,
    (SELECT count(*)::int FROM sales.customers WHERE org_id = ${orgId}) AS customers,
    (SELECT count(*)::int FROM sales.categories WHERE org_id = ${orgId}) AS categories,
    (SELECT count(*)::int FROM sales.products WHERE org_id = ${orgId}) AS products,
    (SELECT count(*)::int FROM sales.orders WHERE org_id = ${orgId}) AS orders,
    (SELECT count(*)::int FROM sales.order_items WHERE org_id = ${orgId}) AS order_items
`;

console.log(
  `Done. ${orgId} now has ${counts.customers} customers, ${counts.categories} categories, ` +
    `${counts.products} products, ${counts.orders} orders, ${counts.order_items} order lines, ` +
    `and ${counts.flat_rows} raw spreadsheet rows.`,
);
console.log(
  "Reconnect the server in Claude or ChatGPT (or start a new chat) before asking about sales.",
);
