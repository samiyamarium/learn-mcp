import { env } from "cloudflare:workers";
import type { Identity } from "./identity";

/**
 * The tenant context resolved once per request from the verified token.
 *
 * The company (orgId) comes only from the token — never from tool input.
 * The role is re-read from the membership table on every request, so a
 * demotion or removal takes effect immediately.
 * The tier determines the isolation model: "shared" uses shared tables with
 * RLS, "dedicated" uses a per-company Neon database.
 */
export interface TenantContext {
  orgId: string;
  userId: string;
  role: string;
  tier: "shared" | "dedicated";
}

/**
 * Resolve the tenant context from the verified token on every request.
 *
 * 1. Read userId and orgId from the auth info (they come from the token).
 * 2. Re-read the membership row from D1 to verify the user is still a member
 *    and to get their current role.
 * 3. Determine the tier from the organization's settings (shared vs dedicated).
 *
 * Throws if the user has no valid membership, which will result in a 401 for
 * the caller. This check must happen before any tool that touches business data.
 */
export async function resolveTenantContext(
  userId: unknown,
  orgId: unknown,
): Promise<TenantContext | null> {
  if (typeof userId !== "string" || userId.length === 0) return null;
  if (typeof orgId !== "string" || orgId.length === 0) return null;

  // Re-read the membership row from D1 to verify the user is still a member
  // and to get their current role. This is the key step that closes the gap
  // noted in book lesson 18.14: a removed person's token may still work until
  // it expires, but checking the database on every request ensures immediate effect.
  const membershipRow = await env.DB.prepare(
    'SELECT role FROM member WHERE userId = ? AND organizationId = ?',
  )
    .bind(userId, orgId)
    .first<{ role: string }>();

  if (membershipRow === null) return null;

  // Determine the tier. In a full implementation this would read from a
  // tenants table. For now we infer the tier from the org_id prefix or a
  // per-company setting. Shared-tier companies use shared tables with RLS;
  // dedicated-tier companies have their own Neon database.
  // TODO: Replace with a proper tenants table lookup.
  const tier: "shared" | "dedicated" = "shared"; // default for step 07

  return {
    orgId,
    userId,
    role: membershipRow.role,
    tier,
  };
}

/** Build a Workers KV key that is scoped to the tenant. */
export function tenantKey(
  ctx: Pick<TenantContext, "orgId">,
  ...parts: string[]
): string {
  return `org:${ctx.orgId}:${parts.join(":")}`;
}

/** Build a Durable Object name that is scoped to the tenant. */
export function tenantObjectName(ctx: TenantContext): string {
  return `tenant:${ctx.orgId}`;
}

/** The envelope carried with every background message, Workflow run, task
 *  and event. The handler re-checks orgId and userId before touching data. */
export type TenantEnvelope = {
  orgId: string;
  userId: string;
  requestId: string;
};

/** Check whether the tenant context has the "dedicated" tier, meaning this
 * company has its own Neon database behind its own Hyperdrive config. */
export function isDedicatedTier(ctx: TenantContext): ctx is TenantContext & { tier: "dedicated" } {
  return ctx.tier === "dedicated";
}

/** Check whether the tenant context has the "shared" tier, meaning this
 * company uses shared tables with row-level security. */
export function isSharedTier(ctx: TenantContext): ctx is TenantContext & { tier: "shared" } {
  return ctx.tier === "shared";
}

export type { Identity };