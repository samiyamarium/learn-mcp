import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { env } from "cloudflare:workers";

/**
 * The Better Auth instance is the OAuth authorization server for this Worker:
 *
 * - `mcp()` turns the OAuth provider into one bound to the `/mcp` resource, so
 *   issued tokens carry that resource as their audience and MCP clients can
 *   discover the server through protected-resource metadata.
 * - `jwt()` supplies the signing keys. Its `set-auth-jwt` header is disabled
 *   so session JWTs cannot be mistaken for access tokens.
 * - `organization()` gives every user a company and a role. The first person
 *   in a company is its `admin`.
 *
 * Client registration goes through Dynamic Client Registration. Client ID
 * Metadata Documents (the `@better-auth/cimd` plugin, see the note in
 * `plugins` and src/oauth-network.ts) are switched off because the ChatGPT
 * metadata document refuses fetches from the Workers runtime; when the flag is
 * advertised, ChatGPT picks CIMD and every connection fails at /authorize.
 *
 * Each instance is cached per origin, because the base URL (and therefore the
 * issuer and resource identifiers) is the public origin of the incoming
 * request. Local development, tests and production all work without hard-coding
 * a URL.
 */
const authCache = new Map<string, Auth>();

export type Auth = ReturnType<typeof buildAuth>;

export function getAuth(origin: string): Auth {
  const cached = authCache.get(origin);
  if (cached !== undefined) return cached;

  const auth = buildAuth(origin);
  authCache.set(origin, auth);
  return auth;
}

function buildAuth(origin: string) {
  return betterAuth({
    appName: "Stockroom",
    baseURL: origin,
    secret: getSecret(),
    database: env.DB,
    emailAndPassword: {
      enabled: true,
      // This is a bootcamp server, so a short password is fine; real client
      // work should raise this and add email verification.
      minPasswordLength: 8,
    },
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      organization({ creatorRole: "admin" }),
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        resource: `${origin}/mcp`,
        // CIMD is off (see the commented plugin below), so registration goes
        // through Dynamic Client Registration, which the spec still allows for
        // clients that cannot use a metadata document.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
        postLogin: {
          // `shouldRedirect` always returns false, so this page is never
          // shown. The hook's real job is `consentReferenceId`: it ties consent
          // to the user's active company. `customAccessTokenClaims` below then
          // copies that company into the access token as `org_id`.
          page: "/sign-in",
          shouldRedirect: () => false,
          consentReferenceId: ({ session }) => {
            const organizationId = session.activeOrganizationId;
            return typeof organizationId === "string" &&
              organizationId.length > 0
              ? organizationId
              : undefined;
          },
        },
        customAccessTokenClaims: async ({ user, referenceId }) => {
          const orgId = await companyForAccessToken({
            referenceId,
            userId: user?.id,
          });
          return orgId === undefined ? {} : { org_id: orgId };
        },
      }),
      // Client ID Metadata Documents are off on purpose.
      //
      // With the flag advertised, ChatGPT sends
      // `https://chatgpt.com/oauth/client.json` as its client_id, and the
      // authorization server must fetch that document. OpenAI answers the
      // Workers runtime with a 403 bot-block page (and a redirect when the
      // request leaves a Cloudflare edge), so the fetch fails and /authorize
      // returns `invalid_client` for every ChatGPT connection. Nothing we can
      // send changes that verdict; it is decided on the TLS fingerprint.
      //
      // Without the flag, clients use Dynamic Client Registration, which the
      // MCP spec keeps for exactly this case. Re-enable this plugin (and the
      // import) if OpenAI starts serving the document to Workers.
      //
      // cimd({
      //   fetchClientMetadataResource,
      //   metadataProfile: "mcp-2026-07-28",
      // }),
    ],
    // The JWT plugin's /token endpoint would let a session mint a JWT that
    // looks like an access token. The OAuth provider issues tokens instead.
    disabledPaths: ["/token"],
  });
}

/**
 * The company an access token should name as `org_id`.
 *
 * `referenceId` is the company the consent was approved for. It is empty when
 * the approving session had no active company, which happens to a session that
 * an earlier step's Worker created (every step is its own origin, so every step
 * has its own session) and to a consent approved before the company was
 * repaired. A token without `org_id` is refused by every tool with a 401, and a
 * refresh token minted from that consent keeps producing empty tokens, so
 * reconnecting alone can look like it did nothing.
 *
 * Falling back to the membership row makes the token name a company the user is
 * really in; `resolveIdentity` still re-checks the role and membership on every
 * request, so a later removal takes effect immediately.
 */
export async function companyForAccessToken(input: {
  referenceId?: string;
  userId?: string;
}): Promise<string | undefined> {
  if (typeof input.referenceId === "string" && input.referenceId.length > 0) {
    return input.referenceId;
  }
  if (typeof input.userId !== "string" || input.userId.length === 0) {
    return undefined;
  }

  try {
    const row = await env.DB.prepare(
      'SELECT "organizationId" FROM member WHERE "userId" = ? ORDER BY "createdAt" ASC LIMIT 1',
    )
      .bind(input.userId)
      .first<{ organizationId: string }>();
    return row?.organizationId;
  } catch (error) {
    // Issuing a token without a company is better than failing the whole
    // sign-in on a transient D1 error; the tool then explains the 401 clearly.
    console.error(
      "could not look up the user's company while minting an access token",
      error,
    );
    return undefined;
  }
}

function getSecret(): string {
  const secret = env.BETTER_AUTH_SECRET;
  if (typeof secret !== "string" || secret.length < 32) {
    throw new Error(
      "BETTER_AUTH_SECRET must be set to at least 32 characters. " +
        "For local development put it in .dev.vars; in production use " +
        "`wrangler secret put BETTER_AUTH_SECRET`.",
    );
  }
  return secret;
}
