import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { mcpHandler } from "../src/index";
import { forTenant } from "../src/db";
import {
  resolveTenantContext,
  tenantKey,
  tenantObjectName,
  type TenantEnvelope,
  isDedicatedTier,
  isSharedTier,
  type TenantContext,
} from "../src/tenant";
import type { Identity } from "../src/identity";

const MCP_URL = "https://example.com/mcp";
const PROTOCOL_VERSION = "2026-07-28";

const ADMIN = { userId: "user-admin", orgId: "org-a" };
const MEMBER = { userId: "user-member", orgId: "org-a" };
const OUTSIDER = { userId: "user-outsider", orgId: "org-b" };

interface Caller {
  userId: string;
  orgId: string;
}

interface JsonRpcResult {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: JsonRpcResult;
  error?: { code: number; message: string; data?: unknown };
  status: number;
}

async function callMcp(
  method: string,
  params: Record<string, unknown>,
  name?: string,
  id = 1,
  who: Caller = ADMIN,
): Promise<JsonRpcResponse> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
  };
  if (name !== undefined) headers["mcp-name"] = name;

  const response = await mcpHandler.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientInfo": { name: "step-07-test", version: "0.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
    {
      authInfo: {
        token: "test-token",
        clientId: "test-client",
        scopes: [],
        extra: { userId: who.userId, orgId: who.orgId },
      },
    },
  );

  const body = await response.text();
  if (body.startsWith("event:") || body.startsWith("data:")) {
    const dataLines = body
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .filter(Boolean);
    const last = dataLines.at(-1);
    if (last === undefined) throw new Error(`No SSE data in response: ${body}`);
    return { ...(JSON.parse(last) as Omit<JsonRpcResponse, "status">), status: response.status };
  }
  return { ...(JSON.parse(body) as Omit<JsonRpcResponse, "status">), status: response.status };
}

async function seedAuthData(): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO "user" (id, name, email, "emailVerified", image, "createdAt", "updatedAt") VALUES (?, ?, ?, 0, NULL, ?, ?)',
    ).bind("user-admin", "Ada Admin", "ada@example.com", now, now),
    env.DB.prepare(
      'INSERT INTO "user" (id, name, email, "emailVerified", image, "createdAt", "updatedAt") VALUES (?, ?, ?, 0, NULL, ?, ?)',
    ).bind("user-member", "Mo Member", "mo@example.com", now, now),
    env.DB.prepare(
      'INSERT INTO "user" (id, name, email, "emailVerified", image, "createdAt", "updatedAt") VALUES (?, ?, ?, 0, NULL, ?, ?)',
    ).bind("user-outsider", "Oz Outsider", "oz@example.com", now, now),
    env.DB.prepare(
      'INSERT INTO organization (id, name, slug, "createdAt") VALUES (?, ?, ?, ?)',
    ).bind("org-a", "Acme Distribution", "acme", now),
    env.DB.prepare(
      'INSERT INTO organization (id, name, slug, "createdAt") VALUES (?, ?, ?, ?)',
    ).bind("org-b", "Other Company", "other", now),
    env.DB.prepare(
      'INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES (?, ?, ?, ?, ?)',
    ).bind("member-admin", "org-a", "user-admin", "admin", now),
    env.DB.prepare(
      'INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES (?, ?, ?, ?, ?)',
    ).bind("member-member", "org-a", "user-member", "member", now),
    // user-outsider has no membership in org-b on purpose.
  ]);
}

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM invitation"),
    env.DB.prepare("DELETE FROM member"),
    env.DB.prepare('DELETE FROM "user"'),
    env.DB.prepare("DELETE FROM organization"),
  ]);
  await seedAuthData();
});

function textOf(response: JsonRpcResponse): string {
  return (
    response.result?.content
      ?.filter((item) => item.type === "text")
      .map((item) => item.text ?? "")
      .join("\n") ?? ""
  );
}

describe("Tenant context resolution", () => {
  it("resolves the tenant context from a verified token and D1 membership", async () => {
    const admin = await resolveTenantContext("user-admin", "org-a");
    expect(admin).toMatchObject({ userId: "user-admin", orgId: "org-a", role: "admin" });

    const member = await resolveTenantContext("user-member", "org-a");
    expect(member).toMatchObject({ userId: "user-member", orgId: "org-a", role: "member" });
  });

  it("returns null for a company the user does not belong to", async () => {
    expect(await resolveTenantContext("user-outsider", "org-b")).toBeNull();
    expect(await resolveTenantContext("user-admin", "org-b")).toBeNull();
  });

  it("returns null when the member has been removed", async () => {
    await env.DB.prepare('DELETE FROM member WHERE id = ?').bind("member-admin").run();
    expect(await resolveTenantContext("user-admin", "org-a")).toBeNull();

    const response = await callMcp(
      "tools/call",
      { name: "list_my_companies", arguments: {} },
      "list_my_companies",
      1,
      ADMIN,
    );
    expect(response.result?.isError).toBe(true);
    expect(textOf(response)).toContain("401");
  });

  it("passes the verified tenant context to a working tool", async () => {
    const response = await callMcp(
      "tools/call",
      { name: "list_my_companies", arguments: {} },
      "list_my_companies",
      1,
      ADMIN,
    );
    expect(response.status).toBe(200);
    expect(response.result?.isError).toBeFalsy();
    expect(response.result?.structuredContent).toEqual({
      companies: [
        {
          orgId: "org-a",
          name: "Acme Distribution",
          slug: "acme",
          role: "admin",
          memberCount: 2,
          active: true,
        },
      ],
    });
  });
});

describe("Tenant helpers", () => {
  it("tenantKey prefixes with orgId", () => {
    const ctx: TenantContext = { orgId: "org-a", userId: "user-admin", role: "admin", tier: "shared" };
    expect(tenantKey(ctx, "some", "key")).toBe("org:org-a:some:key");
  });

  it("tenantObjectName generates durable object name", () => {
    const ctx: TenantContext = { orgId: "org-a", userId: "user-admin", role: "admin", tier: "shared" };
    expect(tenantObjectName(ctx)).toBe("tenant:org-a");
  });

  it("isDedicatedTier narrows tier", () => {
    const dedicatedCtx: TenantContext = { orgId: "org-a", userId: "user-admin", role: "admin", tier: "dedicated" };
    const sharedCtx: TenantContext = { orgId: "org-a", userId: "user-admin", role: "admin", tier: "shared" };
    expect(isDedicatedTier(dedicatedCtx)).toBe(true);
    expect(isDedicatedTier(sharedCtx)).toBe(false);
  });

  it("isSharedTier narrows tier", () => {
    const dedicatedCtx: TenantContext = { orgId: "org-a", userId: "user-admin", role: "admin", tier: "dedicated" };
    const sharedCtx: TenantContext = { orgId: "org-a", userId: "user-admin", role: "admin", tier: "shared" };
    expect(isSharedTier(sharedCtx)).toBe(true);
    expect(isSharedTier(dedicatedCtx)).toBe(false);
  });
});

describe("TenantEnvelope type", () => {
  it("has required fields", () => {
    const envelope: TenantEnvelope = {
      orgId: "org-a",
      userId: "user-admin",
      requestId: "req-123",
    };
    expect(envelope.orgId).toBe("org-a");
    expect(envelope.userId).toBe("user-admin");
    expect(envelope.requestId).toBe("req-123");
  });
});

describe("forTenant database isolation", () => {
  it("does not run the callback when the database is unreachable", async () => {
    // The unit runtime replaces pg with a stub that throws, so forTenant must
    // fail before handing out a tenant-scoped handle. The real transaction and
    // RLS checks run against Neon in the data matrix (npm run test:matrix).
    const identity: Identity = { userId: "user-admin", orgId: "org-a", role: "admin" };
    let called = false;
    await expect(
      forTenant(identity, async () => {
        called = true;
        return "unexpected";
      }),
    ).rejects.toThrow("database is not available in unit tests");
    expect(called).toBe(false);
  });

  it("accepts a minimal company context from the verified token", async () => {
    await expect(forTenant({ orgId: "org-a" }, async () => "ok")).rejects.toThrow(
      "database is not available in unit tests",
    );
  });
});
