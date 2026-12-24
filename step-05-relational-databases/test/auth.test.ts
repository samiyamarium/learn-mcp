import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { companyForAccessToken } from "../src/auth";
import { renderConsentPage, renderMessagePage, renderSignInPage } from "../src/pages";

const ORIGIN = "https://example.com";

describe("protected MCP endpoint", () => {
  it("answers an unauthenticated request with discovery information", async () => {
    const response = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      }),
    });

    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain("resource_metadata");
    expect(challenge).toContain("/.well-known/oauth-protected-resource");
  });
});

describe("OAuth discovery", () => {
  it("publishes the protected resource metadata MCP clients read first", async () => {
    const response = await SELF.fetch(
      `${ORIGIN}/.well-known/oauth-protected-resource`,
    );
    expect(response.status).toBe(200);

    const metadata = (await response.json()) as {
      resource?: string;
      authorization_servers?: string[];
      bearer_methods_supported?: string[];
    };
    expect(metadata.resource).toBe(`${ORIGIN}/mcp`);
    // Better Auth mounts its OAuth endpoints under /api/auth, so that is the
    // issuer a client must read the authorization-server metadata from.
    expect(metadata.authorization_servers).toEqual([`${ORIGIN}/api/auth`]);
    expect(metadata.bearer_methods_supported).toContain("header");
  });

  it("serves the resource-specific metadata path too", async () => {
    const response = await SELF.fetch(
      `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
    );
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as { resource?: string };
    expect(metadata.resource).toBe(`${ORIGIN}/mcp`);
  });

  it("publishes authorization-server metadata with the OAuth endpoints", async () => {
    // RFC 8414 inserts the issuer's path into the well-known URL, so an issuer
    // of /api/auth publishes its metadata here.
    const response = await SELF.fetch(
      `${ORIGIN}/.well-known/oauth-authorization-server/api/auth`,
    );
    expect(response.status).toBe(200);

    const metadata = (await response.json()) as {
      issuer?: string;
      authorization_endpoint?: string;
      token_endpoint?: string;
      code_challenge_methods_supported?: string[];
    };
    expect(metadata.issuer).toBe(`${ORIGIN}/api/auth`);
    expect(metadata.authorization_endpoint).toBe(
      `${ORIGIN}/api/auth/oauth2/authorize`,
    );
    expect(metadata.token_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/token`);
    expect(metadata.code_challenge_methods_supported).toContain("S256");
  });
});

describe("sign-in pages", () => {
  it("renders a sign-in form that carries the signed OAuth query", async () => {
    const query = "client_id=test-client&sig=abc123";
    const response = await SELF.fetch(`${ORIGIN}/sign-in?${query}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");

    const html = await response.text();
    expect(html).toContain("Sign in to Stockroom");
    // The query is echoed into the form HTML-escaped, so & becomes &amp;.
    expect(html).toContain(
      'name="oauth_query" value="client_id=test-client&amp;sig=abc123"',
    );
    expect(html).toContain('name="intent" value="sign-up"');
  });

  it("sends a direct consent visit back to sign in first", async () => {
    const response = await SELF.fetch(
      `${ORIGIN}/consent?client_id=test-client`,
      { redirect: "manual" },
    );

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      `${ORIGIN}/sign-in?client_id=test-client`,
    );
  });

  it("rejects a form post from another origin", async () => {
    const response = await SELF.fetch(`${ORIGIN}/sign-in`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://evil.example",
      },
      body: "email=a%40b.com&password=password1&intent=sign-in",
    });

    expect(response.status).toBe(403);
  });

  it("rejects Origin: null, which a sandboxed page sends", async () => {
    const response = await SELF.fetch(`${ORIGIN}/sign-in`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "null",
      },
      body: "email=a%40b.com&password=password1&intent=sign-in",
    });

    expect(response.status).toBe(403);
  });

  it("explains a blocked post instead of a bare Forbidden", async () => {
    const response = await SELF.fetch(`${ORIGIN}/sign-in`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://evil.example",
      },
      body: "email=a%40b.com&password=password1&intent=sign-in",
    });

    const html = await response.text();
    expect(html).toContain("Sign-in blocked");
    expect(html).toContain("https://evil.example");
    expect(html).not.toBe("Forbidden");
  });

  // A browser serves the form post with `Origin: null` when the page sets
  // Referrer-Policy: no-referrer, which the login-CSRF check refuses. Keeping
  // the page on `same-origin` is what keeps real sign-ins working.
  it("does not use a referrer policy that turns Origin into null", async () => {
    const response = await SELF.fetch(`${ORIGIN}/sign-in`);
    expect(response.headers.get("referrer-policy")).not.toBe("no-referrer");
  });
});

describe("consent page headers", () => {
  // Chrome and Safari apply `form-action` to the redirect that follows a form
  // post, and the console message names the form's own URL when they block the
  // redirect. The consent post answers 303 to the client's callback origin, so
  // `form-action 'self'` stops the OAuth flow at the very last step.
  it("leaves form-action out, because the post redirects to the client", () => {
    const response = renderConsentPage({
      oauthQuery: "client_id=test-client",
      userEmail: "a@b.com",
      clientId: "test-client",
      scopes: ["openid"],
    });

    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).not.toContain("form-action");
    // The rest of the policy stays tight.
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it("still keeps form-action 'self' on the sign-in page", () => {
    const response = renderSignInPage({ oauthQuery: "client_id=test-client" });
    expect(response.headers.get("content-security-policy")).toContain(
      "form-action 'self'",
    );
  });
});

describe("access token company claim", () => {
  const userId = "user-token-claim";
  const orgId = "org-token-claim";

  beforeAll(async () => {
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)',
      ).bind(userId, "Token Claim", "token-claim@example.com", now, now),
      env.DB.prepare(
        "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)",
      ).bind(orgId, "Token Claim Co", "token-claim-co", now),
      env.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
      ).bind("member-token-claim", orgId, userId, "admin", now),
    ]);
  });

  it("keeps the company the consent recorded", async () => {
    await expect(
      companyForAccessToken({ referenceId: "org-from-consent", userId }),
    ).resolves.toBe("org-from-consent");
  });

  it("falls back to the membership when the consent has no company", async () => {
    // This is the case behind the 401: a consent approved by a session with no
    // active company recorded no referenceId, so the token lost org_id.
    await expect(companyForAccessToken({ userId })).resolves.toBe(orgId);
    await expect(companyForAccessToken({ referenceId: "", userId })).resolves.toBe(
      orgId,
    );
  });

  it("returns no company for a user who has no membership", async () => {
    await expect(
      companyForAccessToken({ userId: "user-with-no-company" }),
    ).resolves.toBeUndefined();
    await expect(companyForAccessToken({})).resolves.toBeUndefined();
  });
});

describe("message pages", () => {
  it("shows the reason and a retry link, both escaped", async () => {
    const response = renderMessagePage(
      "Could not finish sign-in",
      "That approval could not be completed.",
      {
        hint: "Reason: invalid_signature",
        action: {
          href: "https://example.com/api/auth/oauth2/authorize?client_id=a&state=b",
          label: "Try again with a fresh page",
        },
      },
    );

    const html = await response.text();
    expect(html).toContain("Reason: invalid_signature");
    expect(html).toContain(
      'href="https://example.com/api/auth/oauth2/authorize?client_id=a&amp;state=b"',
    );
    expect(html).toContain("Try again with a fresh page");
  });
});
