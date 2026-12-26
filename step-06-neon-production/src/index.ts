// Keep this first: it makes zod initialise before the MCP SDK defines its
// schemas. See src/zod-init.ts for why the order matters.
import "./zod-init";
import { McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { getAuth } from "./auth";
import { isAdmin, resolveIdentity, type Identity } from "./identity";
import { registerSalesTools } from "./sales";
import { missingIdentity, toolError } from "./tool-errors";
import {
  renderBlockedPage,
  renderConsentPage,
  renderMessagePage,
  renderSignInPage,
} from "./pages";
import {
  cookieHeaderFrom,
  ensurePersonalCompany,
  readSignedInUser,
  signInWithPassword,
} from "./session";

/**
 * Step 06: production data tools on Neon.
 *
 * Auth still lives in D1. Business data lives in Neon Postgres and is reached
 * only through the HYPERDRIVE binding as the least-privilege connector role.
 * Every sales tool runs inside forTenant() (src/db.ts): one transaction with
 * `app.tenant_id` set from the verified token, under forced row-level
 * security. The tools in src/sales.ts and src/sales-production.ts are:
 * describe_schema, answer_business_question, compare_designs, list_orders,
 * get_sales_summary and create_order. The company never comes from a tool
 * argument, and the role is re-read from D1 on every request.
 */

const listCompanyMembersInput = z.object({});

const companyMemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.string(),
});

const listCompanyMembersOutput = z.object({
  companyId: z.string(),
  members: z.array(companyMemberSchema),
  count: z.number().int().min(0),
});

function createServer(identity: Identity | null): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-06",
    version: "0.1.0",
  });

  // The role check lives on the server. A member who calls this tool gets a
  // clear refusal, not an empty list that looks like a successful call.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admin only)",
      description:
        "List everyone in the signed-in user's company with their role and email. This is an admin-only tool. It returns a 403-style error for members, so call it only when the user has said they are an admin or asks who is in the company. The company comes from the sign-in token; it is never an argument.",
      inputSchema: listCompanyMembersInput,
      outputSchema: listCompanyMembersOutput,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (identity === null) return missingIdentity();

      if (!isAdmin(identity)) {
        return toolError(
          `Forbidden (403): only a company admin can list company members. Your role is "${identity.role}". Ask an admin if you need this list.`,
        );
      }

      try {
        const { results } = await env.DB.prepare(
          'SELECT m."userId" AS userId, m.role AS role, u.name AS name, u.email AS email FROM member m JOIN "user" u ON u.id = m."userId" WHERE m."organizationId" = ? ORDER BY u.name COLLATE NOCASE',
        )
          .bind(identity.orgId)
          .all<{
            userId: string;
            role: string;
            name: string;
            email: string;
          }>();

        const members = results.map((row) => ({
          userId: row.userId,
          name: row.name,
          email: row.email,
          role: row.role,
        }));

        return {
          content: [
            {
              type: "text",
              text:
                members.length === 0
                  ? "This company has no members."
                  : `${members.length} member${members.length === 1 ? "" : "s"}:\n${members
                      .map((member) => `- ${member.name} (${member.email}) — ${member.role}`)
                      .join("\n")}`,
            },
          ],
          structuredContent: {
            companyId: identity.orgId,
            members,
            count: members.length,
          },
        };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return toolError(
          `Could not list company members because the auth database failed: ${detail}. Try again.`,
        );
      }
    },
  );

  registerSalesTools(server, identity);

  return server;
}

/**
 * One handler for the Worker's lifetime. It builds a fresh McpServer per
 * request, and the factory's `await` is where the caller's role is re-read:
 * a token issued yesterday must not still act like an admin after a demotion.
 */
export const mcpHandler = createMcpHandler(
  async (ctx) => {
    const userId = authInfoExtra(ctx.authInfo, "userId");
    const orgId = authInfoExtra(ctx.authInfo, "orgId");
    const identity = await resolveIdentity(userId, orgId);

    // A token minted without its company and a token for a removed member give
    // the client the same 401, so log which claim was missing. Only presence is
    // recorded, never the IDs themselves.
    if (identity === null) {
      console.warn("MCP caller has no usable identity", {
        hasUserId: typeof userId === "string" && userId.length > 0,
        hasOrgId: typeof orgId === "string" && orgId.length > 0,
      });
    }

    return createServer(identity);
  },
  {
    route: "/mcp",
  },
);

/**
 * The protected `/mcp` handler, cached per public origin. `requireMcpAuth`
 * verifies the bearer token against this Worker's own signing keys, checks the
 * issuer and the `/mcp` audience, and only then forwards the verified claims.
 */
const protectedHandlers = new Map<
  string,
  (request: Request) => Promise<Response>
>();

function protectedMcpFor(origin: string): (request: Request) => Promise<Response> {
  const cached = protectedHandlers.get(origin);
  if (cached !== undefined) return cached;

  const handler = requireMcpAuth(
    getAuth(origin),
    (request, claims) =>
      mcpHandler.fetch(request, {
        authInfo: toAuthInfo(request, claims),
      }),
    { resource: `${origin}/mcp` },
  );

  protectedHandlers.set(origin, handler);
  return handler;
}

function authInfoExtra(
  authInfo: AuthInfo | undefined,
  key: string,
): unknown {
  return authInfo?.extra?.[key];
}

/**
 * The protocols' AuthInfo shape. The token itself is passed through only so
 * SDK helpers that inspect it keep working; nothing in this server trusts it
 * after `requireMcpAuth` has already checked it.
 */
function toAuthInfo(request: Request, claims: { [key: string]: unknown }): AuthInfo {
  const authorization = request.headers.get("authorization") ?? "";
  const token = authorization.replace(/^Bearer\s+/i, "");
  const scope = stringClaim(claims, "scope");

  return {
    token,
    clientId: stringClaim(claims, "azp") ?? "",
    scopes: scope === undefined ? [] : scope.split(" ").filter(Boolean),
    extra: {
      userId: stringClaim(claims, "sub"),
      orgId: stringClaim(claims, "org_id"),
    },
  };
}

function stringClaim(
  claims: { [key: string]: unknown },
  key: string,
): string | undefined {
  const value = claims[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;

    // Better Auth serves `/api/auth/*` plus the discovery documents MCP
    // clients look for (both `/.well-known` paths are handled by its plugins).
    if (
      url.pathname === "/api/auth" ||
      url.pathname.startsWith("/api/auth/") ||
      url.pathname.startsWith("/.well-known/")
    ) {
      return getAuth(origin).handler(request);
    }

    if (url.pathname === "/mcp") {
      return protectedMcpFor(origin)(request);
    }

    if (url.pathname === "/sign-in") {
      if (request.method === "GET" || request.method === "HEAD") {
        return handleSignInPage(request, origin);
      }
      if (request.method === "POST") {
        return handleSignInSubmit(request, origin);
      }
      return methodNotAllowed("GET, HEAD, POST");
    }

    if (url.pathname === "/consent") {
      if (request.method === "GET" || request.method === "HEAD") {
        return handleConsentPage(request, origin);
      }
      if (request.method === "POST") {
        return handleConsentSubmit(request, origin);
      }
      return methodNotAllowed("GET, HEAD, POST");
    }

    if (url.pathname === "/") {
      return renderMessagePage(
        "Stockroom MCP server",
        "This is a remote MCP server. Add /mcp as a connector in Claude or ChatGPT; those clients will open the sign-in page when they need it.",
      );
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler;

/** The signed query string Better Auth appended to the page's URL. */
function oauthQueryOf(url: URL): string {
  return url.search.startsWith("?") ? url.search.slice(1) : "";
}

async function handleSignInPage(
  request: Request,
  origin: string,
): Promise<Response> {
  const url = new URL(request.url);
  const oauthQuery = oauthQueryOf(url);
  const auth = getAuth(origin);

  const user = await readSignedInUser(auth, request.headers);
  if (user === null) {
    return renderSignInPage({ oauthQuery });
  }

  // An already signed-in person gets their company repaired here if an older
  // account predates this step, then continues straight back to the client.
  try {
    await ensurePersonalCompany(
      auth,
      origin,
      user,
      request.headers.get("cookie") ?? "",
    );
  } catch (error) {
    console.error("personal company check failed", error);
    return renderSignInPage({
      oauthQuery,
      email: user.email,
      error: "Could not prepare your company. Try again.",
    });
  }

  return redirect(
    oauthQuery.length === 0
      ? new URL("/", origin).toString()
      : authorizeUrl(origin, oauthQuery),
  );
}

async function handleSignInSubmit(
  request: Request,
  origin: string,
): Promise<Response> {
  if (!isSameOrigin(request, origin)) return forbidden(request, origin);

  const form = await readForm(request);
  if (form === null) {
    return renderSignInPage({
      oauthQuery: "",
      error: "Send the sign-in form from this page.",
    });
  }

  const oauthQuery = formString(form, "oauth_query") ?? "";
  const email = (formString(form, "email") ?? "").trim().toLowerCase();
  const password = formString(form, "password") ?? "";
  const name = (formString(form, "name") ?? "").trim();
  const createAccount = formString(form, "intent") === "sign-up";

  if (email.length === 0 || password.length === 0) {
    return renderSignInPage({
      oauthQuery,
      email,
      error: "Enter your email and password.",
    });
  }

  const auth = getAuth(origin);
  const outcome = await signInWithPassword(auth, request, {
    email,
    password,
    name,
    createAccount,
  });

  if (!outcome.ok) {
    return renderSignInPage({
      oauthQuery,
      email,
      error: outcome.message,
    });
  }

  try {
    await ensurePersonalCompany(
      auth,
      origin,
      outcome.user,
      cookieHeaderFrom(outcome.setCookies),
    );
  } catch (error) {
    console.error("personal company creation failed", error);
    return renderSignInPage({
      oauthQuery,
      email,
      error:
        "You are signed in, but your company could not be set up. Try signing in again.",
    });
  }

  const target =
    oauthQuery.length === 0
      ? new URL("/", origin).toString()
      : authorizeUrl(origin, oauthQuery);

  return redirectWithCookies(target, outcome.setCookies);
}

async function handleConsentPage(
  request: Request,
  origin: string,
): Promise<Response> {
  const url = new URL(request.url);
  const oauthQuery = oauthQueryOf(url);

  if (oauthQuery.length === 0) {
    return renderMessagePage(
      "Nothing to approve",
      "Open the server from Claude or ChatGPT so the client can start sign-in.",
    );
  }

  const auth = getAuth(origin);
  const user = await readSignedInUser(auth, request.headers);
  if (user === null) {
    // The authorize endpoint normally sends people to sign in first; this
    // covers a direct visit or a session that expired in another tab.
    return redirect(`${origin}/sign-in?${oauthQuery}`);
  }

  // Approving here mints the access token, and the token copies the session's
  // active company into `org_id`. A session that arrived from an earlier step's
  // Worker has none, so it is repaired before the approval page is shown.
  try {
    await ensurePersonalCompany(
      auth,
      origin,
      user,
      request.headers.get("cookie") ?? "",
    );
  } catch (error) {
    console.error("company check before consent failed", error);
    return renderMessagePage(
      "Could not prepare your company",
      "Your sign-in is valid but its company could not be loaded. Try the connector again.",
    );
  }

  return renderConsentPage({
    oauthQuery,
    userEmail: user.email,
    clientId: url.searchParams.get("client_id") ?? "",
    scopes: (url.searchParams.get("scope") ?? "").split(" ").filter(Boolean),
  });
}

async function handleConsentSubmit(
  request: Request,
  origin: string,
): Promise<Response> {
  if (!isSameOrigin(request, origin)) return forbidden(request, origin);

  const form = await readForm(request);
  if (form === null) {
    return renderMessagePage(
      "Could not finish sign-in",
      "Send the consent form from the approval page.",
    );
  }

  const oauthQuery = formString(form, "oauth_query") ?? "";
  const accept = formString(form, "decision") === "allow";

  if (oauthQuery.length === 0) {
    return renderMessagePage(
      "Could not finish sign-in",
      "The approval request was missing. Start again from Claude or ChatGPT.",
    );
  }

  try {
    const auth = getAuth(origin);

    // Same repair as the approval page: the token is minted a few lines below,
    // so the active company has to be right before `oauth2Consent` runs.
    const user = await readSignedInUser(auth, request.headers);
    if (user === null) {
      return redirect(`${origin}/sign-in?${oauthQuery}`);
    }
    await ensurePersonalCompany(
      auth,
      origin,
      user,
      request.headers.get("cookie") ?? "",
    );

    const result = await auth.api.oauth2Consent({
      body: { accept, oauth_query: oauthQuery },
      headers: request.headers,
    });

    return redirect(safeRedirect(result.url, origin));
  } catch (error) {
    const detail = errorDetail(error);
    console.error("consent failed", detail);

    // Better Auth signs the query on the page URL and rejects it once it is
    // older than ten minutes (`codeExpiresIn`), which is easy to hit when the
    // approval page sits open while the person signs in. The retry link goes
    // back to /authorize with the same, unsigned parameters, which makes
    // Better Auth issue a fresh approval page.
    const retry = consentRetryUrl(origin, oauthQuery);
    return renderMessagePage(
      "Could not finish sign-in",
      "That approval could not be completed. Approval pages are valid for ten minutes, so one left open for a while has to be restarted.",
      {
        hint: `Reason: ${detail}`,
        action:
          retry === null
            ? undefined
            : { href: retry, label: "Try again with a fresh page" },
      },
    );
  }
}

/**
 * Rebuilds the original authorize request from a signed page query, so it can
 * be replayed after the signature has expired. The signature only protects the
 * page round-trip; /authorize validates the client and its redirect URI again
 * and signs a new query.
 *
 * A `prompt=login` request is not replayed: without the signed-issued-at time
 * Better Auth cannot tell that the sign-in happened after the request, and the
 * person would bounce between the sign-in page and this page forever.
 */
function consentRetryUrl(origin: string, oauthQuery: string): string | null {
  const params = new URLSearchParams(oauthQuery);
  if (params.get("client_id") === null || params.get("redirect_uri") === null) {
    return null;
  }
  if ((params.get("prompt") ?? "").split(" ").includes("login")) return null;

  for (const key of ["sig", "exp", "ba_iat", "ba_pl"]) params.delete(key);
  return `${origin}/api/auth/oauth2/authorize?${params.toString()}`;
}

/**
 * A Better Auth error carries its code and description on `body`, not in
 * `message`, so `String(error)` alone would only ever say "APIError".
 */
function errorDetail(error: unknown): string {
  if (error !== null && typeof error === "object") {
    const body = (
      error as {
        body?: { error_description?: unknown; message?: unknown; error?: unknown };
      }
    ).body;
    if (body !== undefined) {
      for (const value of [body.error_description, body.message, body.error]) {
        if (typeof value === "string" && value.length > 0) return value;
      }
    }
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number" || typeof status === "string") {
      return `HTTP ${String(status)}`;
    }
  }
  return error instanceof Error && error.message.length > 0
    ? error.message
    : "unknown error";
}

/** Better Auth redirects to this page with the signed query it must resume. */
function authorizeUrl(origin: string, oauthQuery: string): string {
  return `${origin}/api/auth/oauth2/authorize?${oauthQuery}`;
}

function redirect(location: string): Response {
  return new Response(null, {
    status: 303,
    headers: { location, "cache-control": "no-store" },
  });
}

/**
 * A 303 keeps the cookie headers from sign-in while turning the POST into a
 * GET of the authorize endpoint, which is what the browser should do next.
 */
function redirectWithCookies(location: string, setCookies: string[]): Response {
  const headers = new Headers({
    location,
    "cache-control": "no-store",
  });
  for (const cookie of setCookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 303, headers });
}

/** Allows only http(s) redirect targets, so a bad URL cannot become script. */
function safeRedirect(target: string, origin: string): string {
  try {
    const url = new URL(target, origin);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return url.toString();
    }
  } catch {
    // Fall through to the safe default.
  }
  return new URL("/", origin).toString();
}

/**
 * Browsers send Origin on form posts. This stops another site from signing a
 * visitor in with the attacker's account (login CSRF). Non-browser callers
 * that omit Origin are still allowed, since they cannot carry a browser cookie.
 * A literal `null` is refused: that is what a sandboxed or no-referrer page
 * sends, so it means "some other document", never this one.
 */
function isSameOrigin(request: Request, origin: string): boolean {
  const requestOrigin = request.headers.get("origin");
  return requestOrigin === null || requestOrigin === origin;
}

/**
 * Refuse the post, and say which Origin arrived. A bare "Forbidden" hides the
 * one fact that explains it, and the usual cause is the sign-in page itself:
 * served with `Referrer-Policy: no-referrer`, a browser posts `Origin: null`.
 * src/pages.ts sets `same-origin` for that reason.
 */
function forbidden(request: Request, origin: string): Response {
  const received = request.headers.get("origin") ?? "(missing)";
  console.warn(
    `Blocked a form post with Origin "${received}" (expected "${origin}").`,
  );
  return renderBlockedPage({ origin, received });
}

async function readForm(request: Request): Promise<FormData | null> {
  try {
    return await request.formData();
  } catch {
    return null;
  }
}

function formString(form: FormData, key: string): string | null {
  const value = form.get(key);
  return typeof value === "string" ? value : null;
}

function methodNotAllowed(allow: string): Response {
  return new Response("Method not allowed", {
    status: 405,
    headers: { allow },
  });
}
