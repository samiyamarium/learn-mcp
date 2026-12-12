https://learn-mcp-step-04.samiya-says-hello-world.workers.dev/mcp

# Step 04 - Authorization with Better Auth and D1: Notes

Live MCP endpoint (after `npm run deploy`; replace the subdomain with yours):

```
https://learn-mcp-step-04.samiya-says-hello-world.workers.dev/mcp
```

Worker: `learn-mcp-step-04` on Cloudflare Workers, served over Streamable HTTP at `/mcp`.
Authorization server: the same Worker, under `/api/auth`, using Better Auth, OAuth 2.1,
PKCE, JWT access tokens and a Cloudflare D1 database.

This is the step 3 notes server with authentication and tenancy added. `/mcp` now
requires an OAuth access token. Every note belongs to one user inside one company, and
one new admin-only tool lists the members of the signed-in user's company.

## What changed from step 3

| Area | Step 03 | Step 04 |
| --- | --- | --- |
| `/mcp` access | Open to anyone | Bearer JWT required, verified against Better Auth's JWKS |
| Notes key | `note:<uuid>` | `org:<orgId>:user:<userId>:note:<uuid>` |
| Identity | None | User id and company id from the verified token |
| Company/role | None | `organization` + `member` tables in D1 |
| New tool | - | `list_company_members` (admin only) |
| New routes | `/mcp` | `/sign-in`, `/consent`, `/api/auth/*`, `/.well-known/*` |

The four notes tools, the `note://{id}` resource and the `summarize_notes` prompt are
unchanged apart from the tenant-scoped key prefix.

## The authorization model

Better Auth is both:

1. the **authorization server** that Claude/ChatGPT talk to (`/api/auth`), and
2. the source of the **JWT signing keys** that `/mcp` verifies.

The MCP client flow is standard MCP authorization:

1. The client calls `POST /mcp` without a token.
2. `requireMcpAuth` returns `401` with
   `WWW-Authenticate: Bearer resource_metadata="https://<worker>/.well-known/oauth-protected-resource/mcp"`.
3. The client reads the RFC 9728 metadata, discovers the issuer, and registers itself.
4. The browser is sent through `/api/auth/oauth2/authorize`, which redirects to our
   `/sign-in` page, then `/consent`.
5. The client exchanges the code (with PKCE) at `/api/auth/oauth2/token` for a short-lived
   JWT access token.
6. Every `/mcp` request carries that token. The Worker verifies signature, issuer,
   audience (the `/mcp` resource), expiry and DPoP if present.

The `mcp()` plugin plus `jwt()` provide this. `disabledPaths: ["/token"]` is not used in
the final code because the MCP/OAuth provider registers the only token endpoint; the JWT
plugin is configured with `disableSettingJwtHeader: true` so session tokens are not
leaked into auth responses.

### Why the auth instance is built per request

`src/auth.ts` exports `createAuth(origin)` rather than a module-level `auth` object. The
issuer, discovery URLs, cookies and the MCP `resource` all depend on the origin the client
actually called. Building the instance per request means:

- local dev works at `http://localhost:8787` (loopback HTTP is allowed),
- tests work at `https://example.com` with no network,
- production works at the deployed `*.workers.dev` or custom domain,

with no `BETTER_AUTH_URL` to forget. D1 is passed straight in as `database: env.AUTH_DB`.

## Companies, roles and the first user

Better Auth's **organization** plugin is used as the company/tenant model:

- `organization` is the company.
- `member` links a user to a company with a `role` (`admin` or `member`).
- `creatorRole: "admin"` makes the person who creates a company its admin.

A `databaseHooks.user.create.after` hook creates a personal company for every new user
(`auth.api.createOrganization({ body: { ..., userId } })`). The hook re-checks membership
if two sign-ups race. Users who join a company later get the default `member` role.

**The role is read from the `member` row on every MCP request.** It is not trusted from
the token or from tool arguments. This means a demoted or removed member loses access as
soon as the row changes, instead of keeping an old role until the token expires. The
`member` lookup lives in `src/tenancy.ts`.

### What goes into the token

`customAccessTokenClaims` adds two claims to every access token:

- `org_id` - the user's company (oldest membership; this step has one company per user)
- `email` - for display and logging

The `/mcp` route reads `sub` and `org_id` from the verified token. It then **re-reads the
`member` row** for that `(org_id, sub)` pair. A token for a company the user no longer
belongs to gets a 403-style JSON-RPC error before any tool runs.

## Tenant isolation

Notes live in the existing `NOTES` KV namespace under:

```
org:<orgId>:user:<userId>:note:<noteId>
```

The key contains both the company and the user, so:

- two users in the same company cannot see each other's notes,
- the same user in two companies gets two separate note sets,
- guessing a note id is not enough: the key also needs the caller's ids.

`list_notes`, `get_note`, `delete_note`, `resources/list` and `resources/read` all go
through the same prefix. The note `id` in a tool argument is never used to build a key
without the caller's `orgId` and `userId`.

Old `note:<uuid>` keys from steps 2 and 3 remain in KV but are invisible to the
authenticated server. Nothing deletes them automatically; that is deliberate, so a later
migration can choose to import or discard them.

## The admin-only tool

`list_company_members` returns every member of the caller's company with their role.

- It checks `isCompanyAdmin(membership)` first.
- A member gets an MCP tool error whose text starts with `403 Forbidden:` and a
  `_meta` status of 403. MCP tools have no HTTP status of their own, so this is the
  clearest mapping the protocol allows.
- The role compared is the one read from `member` on this request; a `role: "admin"`
  field in the tool arguments is ignored (and rejected by the input schema).

```json
{
  "members": [
    {
      "userId": "user_...",
      "name": "Amina Admin",
      "email": "amina@example.com",
      "role": "admin",
      "roles": ["admin"],
      "joinedAt": "2026-12-07T09:00:00.000Z"
    }
  ],
  "count": 1
}
```

## Client registration: CIMD vs DCR

MCP 2026-07-28 prefers **Client ID Metadata Documents (CIMD)**: the client uses an HTTPS
URL as its `client_id`, and the authorization server fetches that URL to learn the
client's metadata. The safer form of that fetch pins DNS and refuses private addresses,
because the URL comes from an unauthenticated caller. Cloudflare Workers' global `fetch`
does not expose a DNS-pinning transport, so this deployment does **not** enable CIMD.

The fallback is **Dynamic Client Registration (DCR)** (RFC 7591), which this server
enables:

```ts
allowDynamicClientRegistration: true,
allowUnauthenticatedClientRegistration: true,
clientRegistrationDefaultApplicationType: "infer",
clientRegistrationDefaultScopes: DEFAULT_SCOPES,
```

As of this step:

- **Claude** (claude.ai and Claude Desktop connectors) uses the MCP authorization flow and
  DCR for dynamically registered connectors. CIMD support depends on the client version.
- **ChatGPT** custom connectors use the same discovery + DCR path.
- Neither client requires CIMD to connect to this server; both can register through
  `/api/auth/oauth2/register`.

If CIMD becomes a hard requirement, the fix is an application-owned metadata fetcher
(`fetchClientMetadataResource`) with DNS pinning, not a change to the notes model. The
`cimd()` plugin accepts such a fetcher; see `@better-auth/cimd`.

DCR is deprecated by the MCP specification because any anonymous caller can register a
client. That is acceptable here because registration alone grants no data access: the user
still signs in and consents, and every tool call is bound to their user and company.

## The two HTML pages

- `/sign-in` renders a sign-in and sign-up form. Both post to Better Auth with the signed
  `oauth_query`, so a successful sign-in resumes the authorization request.
- `/consent` verifies the signed query with `verifyOAuthQueryParams` before rendering the
  client name, redirect host and scopes. Accept/deny posts to
  `/api/auth/oauth2/consent`, then follows the returned client redirect.

The pages are plain HTML with inline scripts. They are intentionally not a React app:
the point of the step is the authorization flow, and the CSP in `src/pages.ts` allows only
same-origin connections.

## Database and migrations

`migrations/0001_auth.sql` is the Better Auth schema for:

- core auth: `user`, `session`, `account`, `verification`
- JWT: `jwks`
- organization: `organization`, `member`, `invitation`
- OAuth provider: `oauthClient`, `oauthResource`, `oauthClientResource`,
  `oauthAccessToken`, `oauthRefreshToken`, `oauthConsent`, `oauthClientAssertion`

The SQL is generated from the live plugin configuration, not copied by hand:

```powershell
node scripts/generate-migrations.mjs > migrations/0001_auth.sql
```

The generator uses `node:sqlite` (`DatabaseSync`) in Node, which speaks the same SQLite
dialect as D1. Regenerate it whenever a Better Auth plugin or version changes the schema.
The tests read the same files with `readD1Migrations` and apply them with
`applyD1Migrations`, so a broken migration fails the suite.

## Run locally

```powershell
cd step-04-auth
npm install
copy .dev.vars.example .dev.vars   # then edit BETTER_AUTH_SECRET
npx wrangler d1 migrations apply AUTH_DB --local
npx wrangler dev
```

Open `http://localhost:8787/mcp` in an MCP client. The client starts the OAuth flow; the
sign-in page is at `http://localhost:8787/sign-in`.

Run the tests (7 tests: tenant isolation, admin tool, MCP auth gate, full OAuth flow):

```powershell
npm test
```

Typecheck (regenerates `worker-configuration.d.ts` first):

```powershell
npm run typecheck
```

The OAuth test signs up a user, asserts the personal company and admin role, registers a
DCR client, runs authorize -> consent -> PKCE token exchange, checks the `org_id` claim,
and calls `/mcp` with the resulting JWT. It uses a real D1 database created from the
committed migration.

## Deploy

```powershell
# 1. Create the D1 database once, then paste the id into wrangler.jsonc.
npx wrangler d1 create learn-mcp-step-04-auth

# 2. Apply the schema to the remote database.
npm run db:migrate:remote

# 3. Set the cookie/OAuth-query signing secret.
npx wrangler secret put BETTER_AUTH_SECRET

# 4. Deploy and put the resulting /mcp URL at the top of this file.
npm run deploy
```

The `NOTES` KV namespace is the same one used by steps 2 and 3. Local dev and tests use
Wrangler's local KV and D1 simulations; they never touch the real namespace or database.

## Testing in Claude and ChatGPT

1. Add a remote MCP connector pointing at the deployed `/mcp` URL.
2. Complete the sign-in page (create an account if needed) and the consent page.
3. Ask the client to create a note, then list notes. The note belongs only to that user.
4. Ask the client to call `list_company_members`. The first user of a personal company is
   an admin, so it succeeds. To see the 403 path, add a second user to the same company
   with the `member` role and sign in as them.

Screenshots `claude.png` and `chatgpt.png` still need to be captured in those clients and
committed to this folder before the step is submitted. Tag the submission `step-04-done`
after the screenshots and the live URL are in place.

## Optional: SSO vs Enterprise-Managed Authorization

`@better-auth/sso` adds per-company OIDC/SAML identity providers stored in `ssoProvider`.
With SSO, a company proves **who the person is**; the `member` row still decides **what
they may do**. It is a good fit for a customer that already has an IdP.

It is **not enabled in this step**:

- The SSO plugin's SAML parser imports `@xmldom/xmldom`, a CommonJS package that the
  Workers test bundler cannot load (`Module not found: ./conventions`).
- SSO also needs a place to register providers safely (domain verification, an admin
  policy, and a way to stop open self-registration), which is its own design task.

To enable it later: add `@better-auth/sso`, add `sso()` to the plugin list, regenerate the
migration (it adds `ssoProvider`), and restrict registration with `providersLimit` and/or
domain checks. OIDC-only providers can alternatively use the generic OAuth plugin.

**Enterprise-Managed Authorization (EMA)** is a different idea. SSO answers "which human
is this?". EMA lets an enterprise control **which MCP servers and tools** its members may
use, usually through a central policy or identity provider. It is about the organization's
control plane, not about replacing the user's sign-in. A future step would combine:

- SSO for identity,
- the `member` table for tenant roles,
- an enterprise policy layer (or an IdP-issued authorization signal) for which tools are
  allowed.

That is also why this step keeps authorization decisions in one place (`src/tenancy.ts`)
and reads the role fresh on every request: an EMA layer can change a role or policy
without having to reissue tokens.

## File map

- `src/index.ts` - routes: `/mcp`, `/sign-in`, `/consent`, `/api/auth/*`, `/.well-known/*`
- `src/auth.ts` - per-request Better Auth instance, JWT + MCP + organization plugins,
  personal-company hook, `org_id` claim
- `src/mcp.ts` - `requireMcpAuth` wrapper, token-to-`AuthInfo` mapping, CORS
- `src/server.ts` - notes tools, `note://` resource, `summarize_notes`, admin tool
- `src/tenancy.ts` - KV key shape and `member` lookups
- `src/pages.ts` - the sign-in and consent screens
- `src/env.d.ts` - `BETTER_AUTH_SECRET` type
- `migrations/0001_auth.sql` - Better Auth schema for D1
- `scripts/generate-migrations.mjs` - regenerates the schema from the plugin config
- `src/bad-tools.ts` - the deliberately bad `add` tool from step 2, still unregistered
