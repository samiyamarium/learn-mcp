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

/**
 * Creates the personal company that every account starts in.
 *
 * This runs right after the first sign-in. `createOrganization` also makes the
 * person its admin and, because a session exists, makes that company the
 * session's active one. The active company is what the access token later
 * carries as `org_id`, so no tool ever needs a company argument.
 */
export async function ensurePersonalCompany(
  auth: Auth,
  origin: string,
  user: AccountUser,
  cookieHeader: string,
): Promise<void> {
  const existing = await env.DB.prepare(
    'SELECT "organizationId" FROM member WHERE "userId" = ? LIMIT 1',
  )
    .bind(user.id)
    .first<{ organizationId: string }>();

  if (existing !== null) return;

  const headers = new Headers({ cookie: cookieHeader, origin });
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
