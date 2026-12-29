import { env } from "cloudflare:workers";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { forTenant } from "./db";
import type { Identity } from "./identity";
import { isAdmin } from "./identity";
import { tenantKey } from "./tenant";
import { toolError } from "./tool-errors";

/**
 * Per-company settings (step 07).
 *
 * The source of truth is `sales.company_settings` in Neon, protected by the
 * same row-level security as every other business table. Workers KV caches
 * the row under a tenant-scoped key (`org:<orgId>:settings`) so reads are fast.
 * The cache is cleared whenever the settings are updated, so the next read
 * fetches the fresh row.
 *
 * Settings fields:
 *   - currency: ISO 4217 currency code (e.g. "USD", "EUR").
 *   - fiscalYearStartDay: day of month when the fiscal year starts (1-31).
 *   - salesThreshold: minimum order total (in the company's currency) that
 *     triggers follow-up or alerts.
 */
export interface CompanySettings {
  currency: string;
  fiscalYearStartDay: number;
  salesThreshold: number;
}

/** Default settings for a company that has no saved row yet. */
export const DEFAULT_COMPANY_SETTINGS: CompanySettings = {
  currency: "USD",
  fiscalYearStartDay: 1,
  salesThreshold: 0,
};

/** A company-scoped context (the verified identity always has this shape). */
export type CompanyContext = Pick<Identity, "orgId">;

interface SettingsRow {
  currency: string;
  fiscal_year_start: number;
  sales_threshold: string | number;
}

function isCompanySettings(value: unknown): value is CompanySettings {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.currency === "string" &&
    typeof record.fiscalYearStartDay === "number" &&
    Number.isFinite(record.fiscalYearStartDay) &&
    typeof record.salesThreshold === "number" &&
    Number.isFinite(record.salesThreshold)
  );
}

function settingsKey(ctx: CompanyContext): string {
  return tenantKey(ctx, "settings");
}

/** The KV binding is present in the Worker; the data matrix runs without it. */
function settingsKv(): KVNamespace | null {
  return env.KV ?? null;
}

/**
 * Read the company's current settings.
 *
 * Checks Workers KV first, then falls back to the Neon row inside
 * forTenant() (so row-level security applies). If no row exists yet, the
 * defaults are returned and cached.
 */
export async function readCompanySettings(
  ctx: CompanyContext,
): Promise<CompanySettings> {
  const key = settingsKey(ctx);
  const kv = settingsKv();

  if (kv !== null) {
    try {
      const cached: unknown = await kv.get(key, "json");
      if (isCompanySettings(cached)) return cached;
    } catch (error) {
      // A cache problem must not break the tool: fall through to Neon.
      console.warn("company settings cache read failed", errorName(error));
    }
  }

  const row = await forTenant(ctx, (db) =>
    db.first<SettingsRow>(
      `SELECT currency, fiscal_year_start, sales_threshold
       FROM sales.company_settings
       WHERE org_id = $1`,
    ),
  );

  const settings: CompanySettings =
    row === undefined
      ? { ...DEFAULT_COMPANY_SETTINGS }
      : {
          currency: row.currency,
          fiscalYearStartDay: Number(row.fiscal_year_start),
          salesThreshold: Number(row.sales_threshold),
        };

  if (kv !== null) {
    try {
      await kv.put(key, JSON.stringify(settings));
    } catch (error) {
      console.warn("company settings cache write failed", errorName(error));
    }
  }

  return settings;
}

/**
 * Save the company's settings in Neon, then clear the KV cache so the next
 * read comes from the database. Returns the saved values.
 */
export async function writeCompanySettings(
  ctx: CompanyContext,
  settings: CompanySettings,
): Promise<CompanySettings> {
  validateCompanySettings(settings);

  const row = await forTenant(ctx, (db) =>
    db.first<SettingsRow>(
      `INSERT INTO sales.company_settings
         (org_id, currency, fiscal_year_start, sales_threshold, created_at, updated_at)
       VALUES ($1, $2, $3, $4, now(), now())
       ON CONFLICT (org_id) DO UPDATE SET
         currency = EXCLUDED.currency,
         fiscal_year_start = EXCLUDED.fiscal_year_start,
         sales_threshold = EXCLUDED.sales_threshold,
         updated_at = now()
       RETURNING currency, fiscal_year_start, sales_threshold`,
      [settings.currency, settings.fiscalYearStartDay, settings.salesThreshold],
    ),
  );

  if (row === undefined) {
    throw new Error("company settings were not saved");
  }

  const saved: CompanySettings = {
    currency: row.currency,
    fiscalYearStartDay: Number(row.fiscal_year_start),
    salesThreshold: Number(row.sales_threshold),
  };

  await invalidateCompanySettingsCache(ctx);
  return saved;
}

/** Clear the cached settings after an update so the next read refreshes it. */
export async function invalidateCompanySettingsCache(
  ctx: CompanyContext,
): Promise<void> {
  const kv = settingsKv();
  if (kv === null) return;
  try {
    await kv.delete(settingsKey(ctx));
  } catch (error) {
    // The Neon write already succeeded; log the cache problem and continue.
    console.warn("company settings cache clear failed", errorName(error));
  }
}

/**
 * Validate a company settings object.
 *
 * - currency must be an ISO 4217 style three-letter uppercase code.
 * - fiscalYearStartDay must be an integer 1-31.
 * - salesThreshold must be a finite non-negative number.
 */
export function validateCompanySettings(
  settings: unknown,
): asserts settings is CompanySettings {
  if (typeof settings !== "object" || settings === null) {
    throw new Error("Company settings must be an object.");
  }
  const s = settings as Record<string, unknown>;
  if (typeof s.currency !== "string" || !/^[A-Z]{3}$/.test(s.currency)) {
    throw new Error("currency must be a three-letter uppercase ISO 4217 code, e.g. USD.");
  }
  if (
    typeof s.fiscalYearStartDay !== "number" ||
    !Number.isInteger(s.fiscalYearStartDay) ||
    s.fiscalYearStartDay < 1 ||
    s.fiscalYearStartDay > 31
  ) {
    throw new Error(
      `fiscalYearStartDay must be an integer between 1 and 31, got ${String(
        s.fiscalYearStartDay,
      )}.`,
    );
  }
  if (
    typeof s.salesThreshold !== "number" ||
    !Number.isFinite(s.salesThreshold) ||
    s.salesThreshold < 0
  ) {
    throw new Error(
      `salesThreshold must be a non-negative number, got ${String(s.salesThreshold)}.`,
    );
  }
}

/**
 * Return a 403 tool error when a signed-in member is not an admin or owner,
 * or null when the caller may use an admin-only tool.
 */
export function adminGuard(identity: Identity): CallToolResult | null {
  if (!isAdmin(identity)) {
    return toolError(
      `Forbidden (403): only a company admin can manage company settings and members. Your role is "${identity.role}".`,
    );
  }
  return null;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown_error";
}
