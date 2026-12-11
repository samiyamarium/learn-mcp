import { env } from "cloudflare:workers";

/** The verified caller: who they are, which company they chose, and their role. */
export interface Identity {
  userId: string;
  orgId: string;
  role: string;
}

/** Roles allowed to use company-wide admin tools. */
const ADMIN_ROLES = new Set(["admin", "owner"]);

export function isAdmin(identity: Identity): boolean {
  return ADMIN_ROLES.has(identity.role);
}

/**
 * Re-read the caller's membership from D1 on every request.
 *
 * The token proves the user ID and the company they chose when they connected.
 * It deliberately does not carry a role the server would trust later: an admin
 * can demote someone, or remove them from the company, and the very next tool
 * call must see that change. A missing row means the person is no longer a
 * member, so the caller gets no identity at all.
 */
export async function resolveIdentity(
  userId: unknown,
  orgId: unknown,
): Promise<Identity | null> {
  if (typeof userId !== "string" || userId.length === 0) return null;
  if (typeof orgId !== "string" || orgId.length === 0) return null;

  const row = await env.DB.prepare(
    'SELECT role FROM member WHERE userId = ? AND organizationId = ?',
  )
    .bind(userId, orgId)
    .first<{ role: string }>();

  if (row === null) return null;
  return { userId, orgId, role: row.role };
}
