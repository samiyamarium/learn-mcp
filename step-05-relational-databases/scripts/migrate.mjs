// Applies the numbered Neon migrations in db/migrations/ once, in order.
//
// Run it from the step folder:
//   npm run db:migrate
//
// The connection string comes from .dev.vars (loaded by the npm script) or
// from the environment, for example when you run it against a production
// branch in CI.
//
// Migrations want the direct (unpooled) URL. Neon's pooled URL goes through
// PgBouncer in transaction mode, which does not keep session state, so
// DATABASE_URL_UNPOOLED is preferred and DATABASE_URL is the fallback.
//
// It uses the Neon serverless driver's Pool over WebSockets. Unlike the HTTP
// query function, Pool supports an interactive transaction, which lets each
// file and its schema_migrations row commit together: a failed migration is
// rolled back instead of leaving a half-applied schema.

import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Pool } from "@neondatabase/serverless";

const databaseUrl =
  process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error(
    "No Neon connection string is set. Pull it with `neon env pull` (or copy DATABASE_URL from .env.local into .dev.vars), then run `npm run db:migrate` again.",
  );
  process.exit(1);
}

const migrationsDir = resolve("db", "migrations");
const files = (await readdir(migrationsDir))
  .filter((file) => file.endsWith(".sql"))
  .sort();

if (files.length === 0) {
  console.error(`No .sql files found in ${migrationsDir}.`);
  process.exit(1);
}

const pool = new Pool({ connectionString: databaseUrl });
const client = await pool.connect();

try {
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      filename text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  for (const file of files) {
    const already = await client.query(
      "SELECT 1 FROM public.schema_migrations WHERE filename = $1",
      [file],
    );
    if (already.rowCount > 0) {
      console.log(`skip   ${file} (already applied)`);
      continue;
    }

    const text = await readFile(join(migrationsDir, file), "utf8");

    // One transaction per file: the schema change and the record that it ran
    // become visible together, or not at all.
    await client.query("BEGIN");
    try {
      await client.query(text);
      await client.query(
        "INSERT INTO public.schema_migrations (filename) VALUES ($1)",
        [file],
      );
      await client.query("COMMIT");
      console.log(`apply  ${file}`);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }

  console.log("Done. Every migration is applied.");
} finally {
  client.release();
  await pool.end();
}
