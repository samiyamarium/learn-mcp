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
  // previous test may have changed (roles, memberships) before re-seeding.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM member"),
    env.DB.prepare('DELETE FROM "user"'),
    env.DB.prepare("DELETE FROM organization"),
  ]);
  await seedAuthData();
});

function wasRejected(result: JsonRpcResponse): boolean {
  return result.result?.isError === true || result.error !== undefined;
}

describe("sales toolset", () => {
  it("advertises the sales tools, the production tools and the admin tool", async () => {
    const listed = await callMcp("tools/list", {});
    expect(listed.error).toBeUndefined();

    const tools = listed.result?.tools ?? [];
    const names = tools.map((tool) => tool.name).sort();
    expect(names).toEqual([
      "answer_business_question",
      "compare_designs",
      "create_order",
      "describe_schema",
      "get_sales_summary",
      "list_company_members",
      "list_orders",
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
    ]) {
      const tool = tools.find((item) => item.name === name);
      expect(tool?.annotations?.readOnlyHint).toBe(true);
      expect(tool?.annotations?.openWorldHint).toBe(false);
    }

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
