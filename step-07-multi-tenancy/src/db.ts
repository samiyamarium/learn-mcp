import { Client, type QueryResultRow } from "pg";
import { env } from "cloudflare:workers";
import type { Identity } from "./identity";
import { isDedicatedTier, isSharedTier, type TenantContext } from "./tenant";

/** One row of a query result. */
export type Row = Record<string, unknown>;

/** A value that can safely go into a tool's structuredContent. */
export type Cell = string | number | boolean | null;

/**
 * The only database handle a tool ever receives.
 *
 * It exists only inside a forTenant() transaction, so:
 *  - the connection is already authenticated as the least-privilege connector
 *    role through Hyperdrive, and
 *  - `app.tenant_id` has been set for this transaction from the verified token.
 *
 * `query` always puts the caller's company in $1. A tool cannot forget it and
 * cannot pass a different one: the only company value available is the one
 * from the token. The SQL still names `org_id = $1` explicitly as a second
 * lock beside row-level security.
 */
export interface TenantDb {
  /** Runs a parameterized business query for the caller's company. Company is $1. */
  query<T extends QueryResultRow = Row>(text: string, params?: unknown[]): Promise<T[]>;
  /** Like query, but returns the first row or undefined. */
  first<T extends QueryResultRow = Row>(text: string, params?: unknown[]): Promise<T | undefined>;
  /**
   * Runs a schema-catalog query (information_schema / pg_catalog). Never for
   * business rows: no company parameter is added.
   */
  metadata<T extends QueryResultRow = Row>(text: string): Promise<T[]>;
}

/** True when the Hyperdrive binding is available (set in wrangler.jsonc). */
export function salesDatabaseConfigured(): boolean {
  return (
    typeof env.HYPERDRIVE?.connectionString === "string" &&
    env.HYPERDRIVE.connectionString.length > 0
  );
}

/**
 * Runs `fn` inside one transaction on one Hyperdrive-backed connection, with
 * the company set for that transaction only.
 *
 * Every tool calls this helper; there is no other route to business rows. The
 * steps are the lesson 19.9 pattern:
 *   BEGIN
 *   SELECT set_config('app.tenant_id', $1, true)   -- true = local to this tx
 *   ...the tool's queries...
 *   COMMIT                                         -- the setting disappears
 *
 * Why a fresh Client per call? A Worker cannot keep a socket open between
 * requests. `env.HYPERDRIVE.connectionString` points at Cloudflare's nearby
 * Hyperdrive endpoint, and Hyperdrive keeps the real pool of connections to
 * Neon warm and reuses it across requests. When COMMIT ends the transaction,
 * the connection goes back to the pool with no company left on it.
 *
 * The tenant value is always bound as a parameter ($1), and only from the
 * verified Identity. It is never read from tool input.
 */
export async function forTenant<T>(
  identity: Pick<Identity, "orgId">,
  fn: (db: TenantDb) => Promise<T>,
): Promise<T> {
  if (!salesDatabaseConfigured()) {
    throw new Error("HYPERDRIVE binding is not configured");
  }

  const client = new Client({ connectionString: env.HYPERDRIVE?.connectionString });
  await client.connect();

  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      identity.orgId,
    ]);

    const db: TenantDb = {
      async query<R extends QueryResultRow = Row>(
        text: string,
        params: unknown[] = [],
      ): Promise<R[]> {
        const result = await client.query<R>(text, [identity.orgId, ...params]);
        return result.rows;
      },
      async first<R extends QueryResultRow = Row>(
        text: string,
        params: unknown[] = [],
      ): Promise<R | undefined> {
        const rows = await db.query<R>(text, params);
        return rows[0];
      },
      async metadata<R extends QueryResultRow = Row>(text: string): Promise<R[]> {
        const result = await client.query<R>(text);
        return result.rows;
      },
    };

    const value = await fn(db);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // The connection may already be gone; there is nothing left to roll back.
    }
    throw error;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * A short SQLSTATE (for example 42501 or 23505) or error name, safe to log.
 * Never return error.message: PostgreSQL messages can include row values
 * ("Key (email)=(someone@example.com) already exists"), and logs must not hold
 * company rows (book lesson 19.10).
 */
export function databaseFailureCode(error: unknown): string {
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return error instanceof Error ? error.name : "unknown_error";
}

/** Logs which operation failed and its SQLSTATE, never the row-bearing message. */
export function logDatabaseFailure(operation: string, error: unknown): void {
  console.error("sales database failure", {
    operation,
    code: databaseFailureCode(error),
  });
}

/** The model-facing message when a database call fails. Safe to show. */
export function databaseUnavailableMessage(operation: string): string {
  if (!salesDatabaseConfigured()) {
    return "The sales database is not configured: the HYPERDRIVE binding is missing. Nothing was changed.";
  }
  return `The sales database could not complete ${operation}. Nothing was changed. Try again in a moment.`;
}
