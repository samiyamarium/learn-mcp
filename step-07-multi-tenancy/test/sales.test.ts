import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { mcpHandler } from "../src/index";

const MCP_URL = "https://example.com/mcp";
const PROTOCOL_VERSION = "2026-07-28";

/** The three callers the tests act as. The role is only the starting state. */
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
  tools?: Array<{
    name: string;
    description?: string;
    annotations?: {
      readOnlyHint?: boolean;
      destructiveHint?: boolean;
      idempotentHint?: boolean;
      openWorldHint?: boolean;
    };
  }>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: JsonRpcResult;
  error?: { code: number; message: string; data?: unknown };
}

/**
 * Calls the MCP handler directly with a verified-looking AuthInfo.
 *
 * The token check itself is covered by the HTTP tests; here the point is what
 * the tools do once a request is authenticated. The Workers unit-test runtime
 * has no Neon connection (pg is replaced by a stub in vitest.config.ts), so
 * these tests cover tool registration, schemas, validation, annotations, the
 * admin path and the safe database-failure message. The SQL and row-level
 * security are exercised against the real step-06-dev branch by the data
 * matrix: `npm run test:matrix`.
 */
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
            "io.modelcontextprotocol/clientInfo": {
              name: "step-05-test",
              version: "0.0.0",
            },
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

  expect(response.status).toBe(200);
  const body = await response.text();

  if (body.startsWith("event:") || body.startsWith("data:")) {
    const dataLines = body
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .filter(Boolean);
    const last = dataLines.at(-1);
    if (last === undefined) throw new Error(`No SSE data in response: ${body}`);
    return JSON.parse(last) as JsonRpcResponse;
  }

  return JSON.parse(body) as JsonRpcResponse;
}

function callTool(
  name: string,
  args: Record<string, unknown>,
  who: Caller = ADMIN,
  id = 1,
): Promise<JsonRpcResponse> {
  return callMcp("tools/call", { name, arguments: args }, name, id, who);
}

function textOf(response: JsonRpcResponse): string {
  return (
    response.result?.content
      ?.filter((item) => item.type === "text")
      .map((item) => item.text ?? "")
      .join("\n") ?? ""
  );
}

/** The auth tables the tools read: two companies, three people, three roles. */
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
    env.DB.prepare(
      'INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES (?, ?, ?, ?, ?)',
    ).bind("member-outsider", "org-b", "user-outsider", "admin", now),
  ]);
}

beforeEach(async () => {
  // The D1 database is shared by every test in this file, so remove the rows a
  // previous test may have changed (roles, memberships, invitations) before
  // re-seeding.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM invitation"),
    env.DB.prepare("DELETE FROM member"),
    env.DB.prepare('DELETE FROM "user"'),
    env.DB.prepare("DELETE FROM organization"),
  ]);
  await seedAuthData();

  // Company settings are cached in KV under the tenant-scoped key. Seed a
  // distinct value for each company so the tools can be tested without Neon
  // (the unit runtime stubs pg out).
  await env.KV.delete("org:org-a:settings");
  await env.KV.delete("org:org-b:settings");
  await env.KV.put(
    "org:org-a:settings",
    JSON.stringify({ currency: "EUR", fiscalYearStartDay: 15, salesThreshold: 1000 }),
  );
  await env.KV.put(
    "org:org-b:settings",
    JSON.stringify({ currency: "USD", fiscalYearStartDay: 1, salesThreshold: 0 }),
  );
});

function wasRejected(result: JsonRpcResponse): boolean {
  return result.result?.isError === true || result.error !== undefined;
}

describe("sales toolset", () => {
  it("advertises the sales tools, the production tools and the company tools", async () => {
    const listed = await callMcp("tools/list", {});
    expect(listed.error).toBeUndefined();

    const tools = listed.result?.tools ?? [];
    const names = tools.map((tool) => tool.name).sort();
    expect(names).toEqual([
      "answer_business_question",
      "compare_designs",
      "create_order",
      "describe_schema",
      "get_company_details",
      "get_company_settings",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "remove_member",
      "update_company_settings",
      "update_member_role",
    ]);

    // The notes tools from steps 2 to 4 are gone in this step.
    expect(names).not.toContain("list_notes");
    expect(names).not.toContain("create_note");

    for (const name of [
      "answer_business_question",
      "compare_designs",
      "describe_schema",
      "get_sales_summary",
      "list_orders",
      "get_company_details",
      "get_company_settings",
      "list_my_companies",
      "list_company_members",
    ]) {
      const tool = tools.find((item) => item.name === name);
      expect(tool?.annotations?.readOnlyHint).toBe(true);
      expect(tool?.annotations?.openWorldHint).toBe(false);
    }

    for (const name of [
      "update_company_settings",
      "invite_member",
      "remove_member",
      "update_member_role",
    ]) {
      const tool = tools.find((item) => item.name === name);
      expect(tool?.annotations?.readOnlyHint).toBe(false);
      expect(tool?.annotations?.openWorldHint).toBe(false);
    }
    expect(
      tools.find((item) => item.name === "update_company_settings")?.annotations?.destructiveHint,
    ).toBe(true);
    expect(
      tools.find((item) => item.name === "remove_member")?.annotations?.destructiveHint,
    ).toBe(true);

    // create_order writes, so it must not be marked read-only or destructive
    // (it adds an order; it never deletes or overwrites one) and is not
    // idempotent (calling twice creates two orders).
    const create = tools.find((item) => item.name === "create_order");
    expect(create?.annotations?.readOnlyHint).toBe(false);
    expect(create?.annotations?.destructiveHint).toBe(false);
    expect(create?.annotations?.idempotentHint).toBe(false);
    expect(create?.description).toContain("WRITES");
  });

  it("returns a safe error when the sales database cannot be reached", async () => {
    // pg is stubbed in unit tests, so this takes the database-failure path.
    // The model must get a clear, safe message, never the raw driver error.
    const result = await callTool("describe_schema", {});
    expect(result.result?.isError).toBe(true);
    expect(textOf(result)).toContain("could not complete describe_schema");
    expect(textOf(result)).toContain("Nothing was changed");
    expect(textOf(result)).not.toContain("database is not available in unit tests");
    expect(textOf(result)).not.toContain("DATABASE_URL");
  });

  it("refuses customer_orders without a customer before touching the database", async () => {
    const result = await callTool("answer_business_question", {
      question: "customer_orders",
    });
    expect(result.result?.isError).toBe(true);
    expect(textOf(result)).toContain("customer_orders needs a customer");
    expect(textOf(result)).toContain("top_customers");
  });

  it("rejects a question name that is not in the enum", async () => {
    const result = await callTool("answer_business_question", {
      question: "drop_the_orders_table",
    });
    expect(wasRejected(result)).toBe(true);
  });

  it("rejects a limit outside the allowed range", async () => {
    const result = await callTool("answer_business_question", {
      question: "top_products",
      limit: 0,
    });
    expect(wasRejected(result)).toBe(true);
  });

  it("rejects an unknown comparison", async () => {
    const result = await callTool("compare_designs", { comparison: "everything" });
    expect(wasRejected(result)).toBe(true);
  });
});

describe("list_orders", () => {
  it("rejects a from date after the to date before touching the database", async () => {
    const result = await callTool("list_orders", {
      from: "2026-06-01",
      to: "2026-05-01",
    });
    expect(result.result?.isError).toBe(true);
    expect(textOf(result)).toContain("`from` must be on or before `to`");
  });

  it("rejects a malformed cursor with a recoverable error", async () => {
    const result = await callTool("list_orders", { cursor: "not-a-real-cursor" });
    expect(result.result?.isError).toBe(true);
    expect(textOf(result)).toContain("cursor is not valid");
    expect(textOf(result)).toContain("without a cursor");
  });

  it("rejects an impossible calendar date", async () => {
    const result = await callTool("list_orders", { from: "2026-02-30" });
    expect(wasRejected(result)).toBe(true);
  });

  it("rejects a page size outside 1 to 50", async () => {
    expect(wasRejected(await callTool("list_orders", { limit: 0 }))).toBe(true);
    expect(wasRejected(await callTool("list_orders", { limit: 51 }))).toBe(true);
  });

  it("returns a safe database error when the database cannot be reached", async () => {
    const result = await callTool("list_orders", {});
    expect(result.result?.isError).toBe(true);
    expect(textOf(result)).toContain("could not complete list_orders");
    expect(textOf(result)).not.toContain("database is not available in unit tests");
  });
});

describe("get_sales_summary", () => {
  it("rejects an unknown grouping", async () => {
    const result = await callTool("get_sales_summary", { by: "city" });
    expect(wasRejected(result)).toBe(true);
  });

  it("rejects a from date after the to date", async () => {
    const result = await callTool("get_sales_summary", {
      by: "month",
      from: "2026-12-01",
      to: "2026-01-01",
    });
    expect(result.result?.isError).toBe(true);
    expect(textOf(result)).toContain("`from` must be on or before `to`");
  });

  it("rejects a limit outside 1 to 50", async () => {
    expect(wasRejected(await callTool("get_sales_summary", { by: "product", limit: 0 }))).toBe(true);
    expect(wasRejected(await callTool("get_sales_summary", { by: "product", limit: 51 }))).toBe(true);
  });

  it("returns a safe database error when the database cannot be reached", async () => {
    const result = await callTool("get_sales_summary", { by: "month" });
    expect(result.result?.isError).toBe(true);
    expect(textOf(result)).toContain("could not complete get_sales_summary");
    expect(textOf(result)).not.toContain("database is not available in unit tests");
  });
});

describe("create_order", () => {
  const validOrder = {
    customer: "Ayesha Traders",
    items: [{ product: "A4 Paper", quantity: 2 }],
  };

  it("rejects an order with no items", async () => {
    expect(wasRejected(await callTool("create_order", { customer: "Ayesha Traders", items: [] }))).toBe(true);
  });

  it("rejects a missing items field", async () => {
    expect(wasRejected(await callTool("create_order", { customer: "Ayesha Traders" }))).toBe(true);
  });

  it("rejects a zero, negative, fractional or oversized quantity", async () => {
    for (const quantity of [0, -1, 1.5, 10001]) {
      const result = await callTool("create_order", {
        customer: "Ayesha Traders",
        items: [{ product: "A4 Paper", quantity }],
      });
      expect(wasRejected(result)).toBe(true);
    }
  });

  it("rejects more than 50 lines", async () => {
    const items = Array.from({ length: 51 }, (_, index) => ({
      product: `Product ${index + 1}`,
      quantity: 1,
    }));
    expect(wasRejected(await callTool("create_order", { customer: "Ayesha Traders", items }))).toBe(true);
  });

  it("rejects unknown fields and an invalid order date", async () => {
    expect(
      wasRejected(
        await callTool("create_order", { ...validOrder, orgId: "org-b" }),
      ),
    ).toBe(true);
    expect(
      wasRejected(
        await callTool("create_order", { ...validOrder, orderDate: "2026-13-01" }),
      ),
    ).toBe(true);
  });

  it("refuses a caller with no company identity before touching the database", async () => {
    const result = await callMcp(
      "tools/call",
      { name: "create_order", arguments: validOrder },
      "create_order",
      1,
      { userId: "user-admin", orgId: "" },
    );
    expect(result.result?.isError).toBe(true);
    expect(textOf(result)).toContain("401");
  });

  it("returns a safe database error when the database cannot be reached", async () => {
    const result = await callTool("create_order", validOrder);
    expect(result.result?.isError).toBe(true);
    expect(textOf(result)).toContain("could not complete create_order");
    expect(textOf(result)).toContain("Nothing was changed");
    expect(textOf(result)).not.toContain("database is not available in unit tests");
  });
});

describe("admin tool", () => {
  it("lets an admin list only their own company's members", async () => {
    const result = await callTool("list_company_members", {});
    expect(result.error).toBeUndefined();
    expect(result.result?.isError).toBeFalsy();

    const structured = result.result?.structuredContent as {
      companyId: string;
      count: number;
      members: Array<{ userId: string; role: string }>;
    };
    expect(structured.companyId).toBe("org-a");
    expect(structured.count).toBe(2);
    expect(structured.members.map((member) => member.userId).sort()).toEqual([
      "user-admin",
      "user-member",
    ]);
    expect(
      structured.members.find((member) => member.userId === "user-member")?.role,
    ).toBe("member");
  });

  it("refuses a member with a 403-style tool error", async () => {
    const result = await callTool("list_company_members", {}, MEMBER);
    expect(result.result?.isError).toBe(true);
    expect(textOf(result)).toContain("403");
    expect(textOf(result)).toContain("admin");
    expect(result.result?.structuredContent).toBeUndefined();
  });

  it("does not show another company's members to its admin", async () => {
    const result = await callTool("list_company_members", {}, OUTSIDER);
    expect(result.result?.isError).toBeFalsy();
    const structured = result.result?.structuredContent as {
      companyId: string;
      members: Array<{ userId: string }>;
    };
    expect(structured.companyId).toBe("org-b");
    expect(structured.members.map((member) => member.userId)).toEqual([
      "user-outsider",
    ]);
  });

  it("re-reads the role and membership on every request", async () => {
    const before = await callTool("list_company_members", {});
    expect(before.result?.isError).toBeFalsy();

    // Demote the admin between calls. The old token is still valid, but the
    // role must come from the database, not from the token.
    await env.DB.prepare('UPDATE member SET role = ? WHERE id = ?')
      .bind("member", "member-admin")
      .run();

    const demoted = await callTool("list_company_members", {});
    expect(demoted.result?.isError).toBe(true);
    expect(textOf(demoted)).toContain("403");

    // Removing the membership entirely leaves no identity at all, so even a
    // read-only sales tool refuses the request with a 401-style error.
    await env.DB.prepare('DELETE FROM member WHERE id = ?')
      .bind("member-admin")
      .run();

    const removed = await callTool("describe_schema", {});
    expect(removed.result?.isError).toBe(true);
    expect(textOf(removed)).toContain("401");
  });
});

describe("company tools: reading own company", () => {
  it("get_company_details returns only the caller's company and its settings", async () => {
    const result = await callTool("get_company_details", {}, ADMIN);
    expect(result.result?.isError).toBeFalsy();
    const structured = result.result?.structuredContent as {
      orgId: string;
      name: string;
      slug: string;
      currency: string;
      fiscalYearStartDay: number;
      salesThreshold: number;
      memberCount: number;
      createdAt: string;
    };
    expect(structured).toMatchObject({
      orgId: "org-a",
      name: "Acme Distribution",
      slug: "acme",
      currency: "EUR",
      fiscalYearStartDay: 15,
      salesThreshold: 1000,
      memberCount: 2,
    });
    expect(structured.createdAt).not.toBe("");
    expect(textOf(result)).not.toContain("org-b");

    const other = await callTool("get_company_details", {}, OUTSIDER);
    expect(other.result?.isError).toBeFalsy();
    const structuredOther = other.result?.structuredContent as {
      orgId: string;
      name: string;
      memberCount: number;
      currency: string;
    };
    expect(structuredOther).toMatchObject({
      orgId: "org-b",
      name: "Other Company",
      memberCount: 1,
      currency: "USD",
    });
    // org-b never sees org-a's name, members or cached settings.
    expect(textOf(other)).not.toContain("Acme");
    expect(textOf(other)).not.toContain("EUR");
  });

  it("get_company_settings returns each company's own cached settings to members", async () => {
    const a = await callTool("get_company_settings", {}, MEMBER);
    expect(a.result?.isError).toBeFalsy();
    expect(a.result?.structuredContent).toEqual({
      currency: "EUR",
      fiscalYearStartDay: 15,
      salesThreshold: 1000,
    });

    const b = await callTool("get_company_settings", {}, OUTSIDER);
    expect(b.result?.isError).toBeFalsy();
    expect(b.result?.structuredContent).toEqual({
      currency: "USD",
      fiscalYearStartDay: 1,
      salesThreshold: 0,
    });
  });

  it("list_my_companies lists the caller's memberships and tells them to reconnect to switch", async () => {
    const now = new Date().toISOString();
    await env.DB.prepare(
      'INSERT INTO member (id, "organizationId", "userId", role, "createdAt") VALUES (?, ?, ?, ?, ?)',
    )
      .bind("member-admin-b", "org-b", "user-admin", "member", now)
      .run();

    const result = await callTool("list_my_companies", {}, ADMIN);
    expect(result.result?.isError).toBeFalsy();
    const structured = result.result?.structuredContent as {
      companies: Array<{
        orgId: string;
        name: string;
        slug: string | null;
        role: string;
        memberCount: number;
        active: boolean;
      }>;
    };
    expect(structured.companies).toEqual([
      {
        orgId: "org-a",
        name: "Acme Distribution",
        slug: "acme",
        role: "admin",
        memberCount: 2,
        active: true,
      },
      {
        orgId: "org-b",
        name: "Other Company",
        slug: "other",
        role: "member",
        memberCount: 2,
        active: false,
      },
    ]);
    expect(textOf(result)).toContain("Acme Distribution");
    expect(textOf(result)).toContain("reconnect");

    const onlyOne = await callTool("list_my_companies", {}, MEMBER);
    const structuredOne = onlyOne.result?.structuredContent as {
      companies: Array<{
        orgId: string;
        name: string;
        slug: string | null;
        role: string;
        memberCount: number;
        active: boolean;
      }>;
    };
    expect(structuredOne.companies).toEqual([
      {
        orgId: "org-a",
        name: "Acme Distribution",
        slug: "acme",
        role: "member",
        memberCount: 2,
        active: true,
      },
    ]);
  });

  it("refuses company ID or user ID arguments on every company tool", async () => {
    const attempts = [
      callTool("list_my_companies", { userId: "user-outsider" }),
      callTool("get_company_details", { orgId: "org-b" }),
      callTool("get_company_settings", { orgId: "org-b" }),
      callTool("update_company_settings", {
        currency: "USD",
        fiscalYearStartDay: 1,
        salesThreshold: 0,
        orgId: "org-b",
      }),
      callTool("invite_member", { email: "new@example.com", orgId: "org-b" }),
      callTool("remove_member", { email: "mo@example.com", orgId: "org-b" }),
      callTool("remove_member", { email: "mo@example.com", userId: "user-member" }),
      callTool("update_member_role", {
        email: "mo@example.com",
        role: "admin",
        targetUserId: "user-member",
      }),
      callTool("list_company_members", { orgId: "org-b" }),
    ];
    for (const attempt of await Promise.all(attempts)) {
      expect(wasRejected(attempt)).toBe(true);
    }
  });
});

describe("update_company_settings", () => {
  it("refuses a member with a 403 and leaves the cached settings unchanged", async () => {
    const result = await callTool(
      "update_company_settings",
      { currency: "USD", fiscalYearStartDay: 1, salesThreshold: 50 },
      MEMBER,
    );
    expect(result.result?.isError).toBe(true);
    expect(textOf(result)).toContain("403");
    expect(result.result?.structuredContent).toBeUndefined();

    const settings = await callTool("get_company_settings", {}, MEMBER);
    expect(settings.result?.structuredContent).toEqual({
      currency: "EUR",
      fiscalYearStartDay: 15,
      salesThreshold: 1000,
    });
  });

  it("validates settings before touching the database", async () => {
    const invalid = [
      { currency: "eur", fiscalYearStartDay: 1, salesThreshold: 0 },
      { currency: "USD", fiscalYearStartDay: 0, salesThreshold: 0 },
      { currency: "USD", fiscalYearStartDay: 32, salesThreshold: 0 },
      { currency: "USD", fiscalYearStartDay: 1, salesThreshold: -1 },
    ];
    for (const args of invalid) {
      expect(wasRejected(await callTool("update_company_settings", args))).toBe(true);
    }
  });

  it("returns a safe error when Neon cannot be reached", async () => {
    const result = await callTool("update_company_settings", {
      currency: "USD",
      fiscalYearStartDay: 1,
      salesThreshold: 50,
    });
    expect(result.result?.isError).toBe(true);
    expect(textOf(result)).toContain("Could not update company settings");
    expect(textOf(result)).not.toContain("database is not available in unit tests");
    expect(textOf(result)).not.toContain("DATABASE_URL");
  });
});

describe("invite_member", () => {
  it("creates a pending Better Auth invitation without adding a member or user", async () => {
    const result = await callTool("invite_member", {
      email: "New@Example.com",
      role: "admin",
    });
    expect(result.result?.isError).toBeFalsy();
    expect(result.result?.structuredContent).toMatchObject({
      success: true,
      email: "new@example.com",
      role: "admin",
    });

    const invitation = await env.DB.prepare(
      'SELECT "organizationId" AS organizationId, email, role, status, "expiresAt" AS expiresAt, "inviterId" AS inviterId FROM invitation WHERE email = ?',
    )
      .bind("new@example.com")
      .first<{
        organizationId: string;
        email: string;
        role: string;
        status: string;
        expiresAt: string;
        inviterId: string;
      }>();
    expect(invitation).toMatchObject({
      organizationId: "org-a",
      email: "new@example.com",
      role: "admin",
      status: "pending",
      inviterId: "user-admin",
    });
    expect(new Date(invitation?.expiresAt ?? 0).getTime()).toBeGreaterThan(Date.now());

    const user = await env.DB.prepare(
      'SELECT id FROM "user" WHERE lower(email) = ?',
    )
      .bind("new@example.com")
      .first<{ id: string }>();
    expect(user).toBeNull();

    const member = await env.DB.prepare(
      'SELECT m.id AS id FROM member m JOIN "user" u ON u.id = m."userId" WHERE m."organizationId" = ? AND lower(u.email) = ?',
    )
      .bind("org-a", "new@example.com")
      .first<{ id: string }>();
    expect(member).toBeNull();
  });

  it("refuses an existing member and does not create an invitation", async () => {
    const result = await callTool("invite_member", { email: "mo@example.com" });
    expect(result.result?.isError).toBeFalsy();
    expect(result.result?.structuredContent).toMatchObject({ success: false });
    expect(textOf(result)).toContain("already a member");
    const row = await env.DB.prepare(
      "SELECT count(*) AS cnt FROM invitation WHERE email = ?",
    )
      .bind("mo@example.com")
      .first<{ cnt: number }>();
    expect(row?.cnt).toBe(0);
  });

  it("does not create a duplicate pending invitation", async () => {
    const first = await callTool("invite_member", { email: "new@example.com" });
    expect(first.result?.structuredContent).toMatchObject({ success: true });
    const second = await callTool("invite_member", { email: "new@example.com" });
    expect(second.result?.structuredContent).toMatchObject({ success: false });
    expect(textOf(second)).toContain("already pending");
    const row = await env.DB.prepare(
      "SELECT count(*) AS cnt FROM invitation WHERE email = ?",
    )
      .bind("new@example.com")
      .first<{ cnt: number }>();
    expect(row?.cnt).toBe(1);
  });

  it("refuses a member with 403 and rejects roles outside member/admin", async () => {
    const forbidden = await callTool(
      "invite_member",
      { email: "new@example.com" },
      MEMBER,
    );
    expect(forbidden.result?.isError).toBe(true);
    expect(textOf(forbidden)).toContain("403");
    const row = await env.DB.prepare(
      "SELECT count(*) AS cnt FROM invitation",
    ).first<{ cnt: number }>();
    expect(row?.cnt).toBe(0);

    expect(
      wasRejected(
        await callTool("invite_member", { email: "new@example.com", role: "owner" }),
      ),
    ).toBe(true);
  });
});

describe("remove_member", () => {
  it("removes a member, and their next call is refused with 401", async () => {
    const result = await callTool("remove_member", { email: "mo@example.com" });
    expect(result.result?.isError).toBeFalsy();
    expect(result.result?.structuredContent).toMatchObject({
      success: true,
      email: "mo@example.com",
    });

    const remaining = await env.DB.prepare(
      'SELECT count(*) AS cnt FROM member WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind("org-a", "user-member")
      .first<{ cnt: number }>();
    expect(remaining?.cnt).toBe(0);

    const nextCall = await callTool("get_company_settings", {}, MEMBER);
    expect(nextCall.result?.isError).toBe(true);
    expect(textOf(nextCall)).toContain("401");
  });

  it("refuses to remove the last admin", async () => {
    const result = await callTool("remove_member", { email: "ada@example.com" });
    expect(result.result?.isError).toBeFalsy();
    expect(result.result?.structuredContent).toMatchObject({ success: false });
    expect(textOf(result)).toContain("last admin");
    const row = await env.DB.prepare(
      'SELECT count(*) AS cnt FROM member WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind("org-a", "user-admin")
      .first<{ cnt: number }>();
    expect(row?.cnt).toBe(1);
  });

  it("cannot remove a member of another company and refuses a member with 403", async () => {
    const cross = await callTool("remove_member", { email: "oz@example.com" });
    expect(cross.result?.isError).toBeFalsy();
    expect(cross.result?.structuredContent).toMatchObject({ success: false });
    const oz = await env.DB.prepare(
      'SELECT count(*) AS cnt FROM member WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind("org-b", "user-outsider")
      .first<{ cnt: number }>();
    expect(oz?.cnt).toBe(1);

    const forbidden = await callTool(
      "remove_member",
      { email: "ada@example.com" },
      MEMBER,
    );
    expect(forbidden.result?.isError).toBe(true);
    expect(textOf(forbidden)).toContain("403");
  });
});

describe("update_member_role", () => {
  it("promotes and demotes a member, and the new role applies on the next call", async () => {
    const promote = await callTool("update_member_role", {
      email: "mo@example.com",
      role: "admin",
    });
    expect(promote.result?.isError).toBeFalsy();
    expect(promote.result?.structuredContent).toMatchObject({
      success: true,
      email: "mo@example.com",
      role: "admin",
    });

    const roleRow = await env.DB.prepare(
      'SELECT role FROM member WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind("org-a", "user-member")
      .first<{ role: string }>();
    expect(roleRow?.role).toBe("admin");

    // The promoted user can now use an admin-only tool.
    const listed = await callTool("list_company_members", {}, MEMBER);
    expect(listed.result?.isError).toBeFalsy();
    expect(listed.result?.structuredContent).toMatchObject({ count: 2 });

    const demote = await callTool("update_member_role", {
      email: "mo@example.com",
      role: "member",
    });
    expect(demote.result?.structuredContent).toMatchObject({
      success: true,
      role: "member",
    });

    const refused = await callTool("list_company_members", {}, MEMBER);
    expect(refused.result?.isError).toBe(true);
    expect(textOf(refused)).toContain("403");
  });

  it("refuses to demote the last admin", async () => {
    const result = await callTool("update_member_role", {
      email: "ada@example.com",
      role: "member",
    });
    expect(result.result?.isError).toBeFalsy();
    expect(result.result?.structuredContent).toMatchObject({ success: false });
    expect(textOf(result)).toContain("last admin");
    const row = await env.DB.prepare(
      'SELECT role FROM member WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind("org-a", "user-admin")
      .first<{ role: string }>();
    expect(row?.role).toBe("admin");
  });

  it("cannot change another company's member, refuses members with 403 and rejects unknown roles", async () => {
    const cross = await callTool("update_member_role", {
      email: "oz@example.com",
      role: "member",
    });
    expect(cross.result?.isError).toBeFalsy();
    expect(cross.result?.structuredContent).toMatchObject({ success: false });
    const oz = await env.DB.prepare(
      'SELECT role FROM member WHERE "organizationId" = ? AND "userId" = ?',
    )
      .bind("org-b", "user-outsider")
      .first<{ role: string }>();
    expect(oz?.role).toBe("admin");

    const forbidden = await callTool(
      "update_member_role",
      { email: "ada@example.com", role: "member" },
      MEMBER,
    );
    expect(forbidden.result?.isError).toBe(true);
    expect(textOf(forbidden)).toContain("403");

    expect(
      wasRejected(
        await callTool("update_member_role", {
          email: "mo@example.com",
          role: "owner",
        }),
      ),
    ).toBe(true);
  });
});
