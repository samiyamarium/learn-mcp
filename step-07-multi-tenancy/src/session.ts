import { env } from "cloudflare:workers";
import type { Auth } from "./auth";

/** The parts of a Better Auth user this server needs. */
export interface AccountUser {
  id: string;
  name: string;
  email: string;
}

export type SignInOutcome =
  | { ok: true; setCookies: string[]; user: AccountUser }
  | { ok: false; message: string };

/**
 * Signs in, or creates an account, through Better Auth's own endpoints.
 *
 * Using `auth.api` rather than a hand-rolled password check keeps hashing,
 * cookie signing and rate limits in one place. `asResponse: true` gives us the
 * Set-Cookie headers unchanged, so the browser ends up with exactly the session
 * Better Auth created.
 */
export async function signInWithPassword(
  auth: Auth,
  request: Request,
  fields: {
    email: string;
    password: string;
    name: string;
    createAccount: boolean;
  },
): Promise<SignInOutcome> {
  const response = fields.createAccount
    ? await auth.api.signUpEmail({
        body: {
          email: fields.email,
          password: fields.password,
          name: fields.name.length > 0 ? fields.name : fields.email.split("@")[0] ?? "Stockroom user",
        },
        headers: request.headers,
        asResponse: true,
      })
    : await auth.api.signInEmail({
        body: {
          email: fields.email,
          password: fields.password,
          rememberMe: true,
        },
        headers: request.headers,
        asResponse: true,
      });

  if (!response.ok) {
    return { ok: false, message: await readAuthError(response) };
  }

  const body = (await response.json()) as { user?: AccountUser };
  const user = body.user;
  if (user === undefined) {
    return {
      ok: false,
      message: "Sign-in succeeded but no user came back. Try again.",
    };
  }

  return { ok: true, setCookies: response.headers.getSetCookie(), user };
}

/** A company the signed-in person belongs to, as stored in D1. */
export interface CompanyMembership {
  id: string;
  name: string;
  slug: string;
  role: string;
}

/** All companies this user belongs to, oldest membership first. */
export async function listMemberships(
  userId: string,
): Promise<CompanyMembership[]> {
  const { results } = await env.DB.prepare(
    `SELECT o.id AS id, o.name AS name, COALESCE(o.slug, '') AS slug, m.role AS role
       FROM member m
       JOIN organization o ON o.id = m."organizationId"
      WHERE m."userId" = ?
      ORDER BY m."createdAt" ASC, o.name COLLATE NOCASE`,
  )
    .bind(userId)
    .all<CompanyMembership>();
  return results ?? [];
}

/** The company this session is currently pointed at, if any. */
export async function readActiveOrganizationId(
  auth: Auth,
  headers: Headers,
): Promise<string | null> {
  const session = await auth.api.getSession({ headers });
  const active = (session?.session as { activeOrganizationId?: unknown } | undefined)
    ?.activeOrganizationId;
  return typeof active === "string" && active.length > 0 ? active : null;
}

/** Point this session at one of the user's companies. */
export async function setActiveCompany(
  auth: Auth,
  headers: Headers,
  organizationId: string,
): Promise<void> {
  await auth.api.setActiveOrganization({
    body: { organizationId },
    headers,
  });
}

/**
 * Makes sure the signed-in person has a company, and that this session knows
 * which company it is.
 *
 * Two jobs, because a missing active company is a silent failure: the access
 * token copies the active company into its `org_id` claim, so a session with
 * none gets a token no tool will accept ("your sign-in no longer belongs to
 * this company"), even though the membership row is right there.
 *
 * - No membership yet (first sign-in ever): `createOrganization` creates the
 *   personal company, makes the person its admin, and sets it active.
 * - Membership exists: keep the active company when it is still a company the
 *   person belongs to, so a company chosen on the picker is not overwritten.
 *   Only repair a missing or invalid active company by selecting the oldest
 *   membership. Every step is its own origin and therefore its own session, so
 *   an account created in step 04 starts step 05's session with no active
 *   company.
 */
export async function ensurePersonalCompany(
  auth: Auth,
  origin: string,
  user: AccountUser,
  cookieHeader: string,
): Promise<void> {
  const memberships = await listMemberships(user.id);
  const headers = new Headers({ cookie: cookieHeader, origin });

  const first = memberships[0];
  if (first !== undefined) {
    const active = await readActiveOrganizationId(auth, headers);
    if (active !== null && memberships.some((company) => company.id === active)) {
      return;
    }
    await setActiveCompany(auth, headers, first.id);
    return;
  }

  await auth.api.createOrganization({
    body: {
      name: companyNameFor(user),
      // Slugs must be unique; a random suffix avoids a collision between two
      // people who both sign up as "Ali".
      slug: `company-${crypto.randomUUID().slice(0, 8)}`,
    },
    headers,
  });
}

/**
 * Rebuilds a Cookie header from the Set-Cookie strings a sign-in returned.
 * Only the `name=value` part matters for the server-side call that follows.
 */
export function cookieHeaderFrom(setCookies: string[]): string {
  return setCookies
    .map((cookie) => cookie.split(";", 1)[0] ?? "")
    .filter((pair) => pair.length > 0)
    .join("; ");
}

export async function readSignedInUser(
  auth: Auth,
  headers: Headers,
): Promise<AccountUser | null> {
  const session = await auth.api.getSession({ headers });
  if (session === null) return null;
  return {
    id: session.user.id,
    name: session.user.name,
    email: session.user.email,
  };
}

function companyNameFor(user: AccountUser): string {
  const name = user.name.trim();
  return name.length > 0 ? `${name}'s company` : "Personal company";
}

async function readAuthError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as {
      message?: unknown;
      error?: unknown;
    };
    if (typeof body.message === "string" && body.message.length > 0) {
      return body.message;
    }
    if (typeof body.error === "string" && body.error.length > 0) {
      return body.error;
    }
  } catch {
    // Fall through to the generic message below.
  }

  if (response.status === 401) {
    return "That email and password did not match. Check them and try again.";
  }
  return "Could not sign you in. Check your details and try again.";
}
