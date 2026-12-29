#!/usr/bin/env node
/**
 * Static query check (book lesson 19.12, "the query check").
 *
 * Row-level security hides another company's rows even when a query forgets
 * its company filter, so the data matrix alone cannot notice a missing
 * `WHERE org_id = $1`. This check reads the SQL template literals in src/ and
 * refuses any business query that does not name the company parameter:
 *
 *  - SELECTs over sales.* or staging.* must contain `org_id = $1`.
 *  - INSERTs must list org_id and bind $1 as the company value.
 *  - UPDATEs and DELETEs must contain `org_id = $1`.
 *  - src/db.ts must set app.tenant_id with set_config(..., $1, true) from
 *    the verified identity, inside BEGIN/COMMIT with a ROLLBACK on failure.
 *  - Nothing in src/ may import the Neon serverless driver any more: the
 *    Worker reaches Postgres only through the HYPERDRIVE binding with pg.
 *
 * It is deliberately a simple text check: it catches the class of mistake
 * (a forgotten company predicate) without trying to parse SQL. The data
 * matrix proves the database enforces the same boundary at runtime.
 *
 * Usage: npm run check:queries
 * Exit code 0 = every query is scoped; 1 = at least one problem (listed).
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "src");

/** Finds every template literal (the only way SQL is written in src/). */
function templateLiterals(source) {
  const found = [];
  const pattern = /`(?:[^`\\]|\\.)*`/gs;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    const line = source.slice(0, match.index).split("\n").length;
    found.push({ text: match[0].slice(1, -1), line });
  }
  return found;
}

const BUSINESS_TABLE =
  /\b(?:FROM|JOIN|INTO|UPDATE)\s+(?:sales|staging)\.(?:\w+)/i;
const DELETE_BUSINESS =
  /\bDELETE\s+FROM\s+(?:sales|staging)\.\w+/i;
const CATALOG_QUERY = /\b(?:information_schema|pg_catalog)\b/i;

function isBusinessQuery(sql) {
  return (
    (BUSINESS_TABLE.test(sql) || DELETE_BUSINESS.test(sql)) &&
    !CATALOG_QUERY.test(sql)
  );
}

function snippet(sql) {
  return sql.replace(/\s+/g, " ").trim().slice(0, 80);
}

/**
 * Runs the static checks and returns a list of human-readable problems.
 * Exported so a test could call it directly; the CLI prints them.
 */
export function checkQueries() {
  const problems = [];
  const files = readdirSync(SRC)
    .filter((name) => name.endsWith(".ts"))
    .sort();

  // 1. The Neon serverless HTTP driver is gone; only Hyperdrive + pg remains.
  for (const name of files) {
    const source = readFileSync(join(SRC, name), "utf8");
    if (source.includes("@neondatabase/serverless") || /\bneon\s*\(/.test(source)) {
      problems.push(
        `${name}: uses @neondatabase/serverless; business data must go through Hyperdrive (pg Client on env.HYPERDRIVE).`,
      );
    }
  }

  // 2. forTenant() is the one place that opens a connection and sets the tenant.
  const dbSource = readFileSync(join(SRC, "db.ts"), "utf8");
  const dbCode = dbSource.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  if (!/export\s+async\s+function\s+forTenant\b/.test(dbCode)) {
    problems.push("db.ts: forTenant() is missing. Every tool must run inside it.");
  }
  if (!/set_config\(\s*['"]app\.tenant_id['"]\s*,\s*\$1\s*,\s*true\s*\)/.test(dbCode)) {
    problems.push(
      "db.ts: forTenant() must call set_config('app.tenant_id', $1, true) so the company lasts only for this transaction.",
    );
  }
  if (!/\[\s*identity\.orgId\s*,?\s*\]/.test(dbCode)) {
    problems.push(
      "db.ts: the tenant value must be bound from identity.orgId (the verified token), never from tool input.",
    );
  }
  for (const keyword of ["BEGIN", "COMMIT", "ROLLBACK"]) {
    if (!new RegExp(`["'\`]${keyword}["'\`]`).test(dbCode)) {
      problems.push(`db.ts: forTenant() never sends ${keyword}; it is not a transaction.`);
    }
  }

  // 3. Every business SQL literal must name the company parameter.
  for (const name of files) {
    const source = readFileSync(join(SRC, name), "utf8");
    for (const { text: sql, line } of templateLiterals(source)) {
      if (!isBusinessQuery(sql)) continue;
      const where = `${name}:${line}`;
      const compact = sql.replace(/\s+/g, " ");
      const isInsert = /\bINSERT\s+INTO\s+(?:sales|staging)\./i.test(compact);
      const isUpdate = /\bUPDATE\s+(?:sales|staging)\./i.test(compact);
      const isDelete = /\bDELETE\s+FROM\s+(?:sales|staging)\./i.test(compact);

      if (isInsert) {
        if (!/\borg_id\b/.test(compact) || !/\$1\b/.test(compact)) {
          problems.push(
            `${where}: INSERT must include org_id and bind the company as $1 — "${snippet(sql)}"`,
          );
        }
      } else {
        const scoped = /\borg_id\s*=\s*\$1\b/i.test(compact);
        if (!scoped) {
          problems.push(
            `${where}: business ${isUpdate ? "UPDATE" : isDelete ? "DELETE" : "SELECT"} is missing \`org_id = $1\` — "${snippet(sql)}"`,
          );
        }
        if (!isUpdate && !isDelete && !/\bWHERE\b/i.test(compact)) {
          problems.push(`${where}: business SELECT has no WHERE clause — "${snippet(sql)}"`);
        }
      }
    }
  }

  return problems;
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const problems = checkQueries();
  if (problems.length > 0) {
    console.error(`Query check failed (${problems.length} problem${problems.length === 1 ? "" : "s"}):`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  console.log("Query check passed: every business query binds org_id = $1 and forTenant() sets the tenant per transaction.");
}
