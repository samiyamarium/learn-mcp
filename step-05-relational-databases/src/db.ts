import { neon } from "@neondatabase/serverless";
import { env } from "cloudflare:workers";
import type { Identity } from "./identity";

/** One row of a query result. The Neon driver returns plain objects. */
export type Row = Record<string, unknown>;

/** A value that can safely go into a tool's structuredContent. */
export type Cell = string | number | boolean | null;

/** True when the Neon connection string secret is present. */
export function salesDatabaseConfigured(): boolean {
  return typeof env.DATABASE_URL === "string" && env.DATABASE_URL.length > 0;
}

/**
 * Runs one fixed, parameterized query for the caller's company.
 *
 * The company is always $1, and every business query filters on it. No tool
 * accepts SQL from the model, so this helper is the only way a request can
 * reach the sales data. A missing WHERE clause is therefore a bug we can see in
 * this file, not something the model can cause.
 */
export async function queryForOrg<T = Row>(
  identity: Identity,
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  const sql = neon(env.DATABASE_URL);
  const rows = await sql.query(text, [identity.orgId, ...params]);
  return rows as unknown as T[];
}

/**
 * Runs a query with no company parameter. This is only for schema metadata
 * (information_schema), never for business rows.
 */
export async function queryMetadata<T = Row>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  const sql = neon(env.DATABASE_URL);
  const rows = await sql.query(text, params);
  return rows as unknown as T[];
}

/**
 * A short, useful message for a tool result. The model should quote the reason
 * to the user rather than claim the data was empty.
 */
export function databaseErrorMessage(error: unknown): string {
  if (!salesDatabaseConfigured()) {
    return "The sales database is not configured. Ask the administrator to set the DATABASE_URL secret, then try again.";
  }
  return error instanceof Error ? error.message : String(error);
}


