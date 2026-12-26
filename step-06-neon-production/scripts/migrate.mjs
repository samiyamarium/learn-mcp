// Applies the numbered Neon migrations in db/migrations/ once, in order.
//
// Run it from the step folder:
//   npm run db:migrate
//
// It runs as the OWNER role (DATABASE_URL_OWNER), which owns the schema and
// can change it. The Worker never uses this role; it connects through
// Hyperdrive as stockroom_connector. The owner role's connection string comes
// from .dev.vars (loaded by the npm script) or from the environment, so the
// same runner can apply migrations to another branch:
//
//   $env:DATABASE_URL_OWNER = "<step-06 branch owner URL>"
//   npm run db:migrate
//
// Use the direct (unpooled) host for migrations, not Neon's -pooler host:
// PgBouncer's transaction mode does not keep session state.

import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import pg from "pg";

const databaseUrl = process.env.DATABASE_URL_OWNER;
if (!databaseUrl) {
  console.error(
    "No owner connection string is set. Put DATABASE_URL_OWNER in .dev.vars " +
      "(neon connection-string step-06-dev --role-name neondb_owner), then run `npm run db:migrate` again.",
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

const pool = new pg.Pool({ connectionString: databaseUrl });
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
