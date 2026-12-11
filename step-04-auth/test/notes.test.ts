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
  resources?: Array<Record<string, unknown>>;
  resourceTemplates?: Array<Record<string, unknown>>;
  contents?: Array<{ uri: string; mimeType?: string; text?: string }>;
  prompts?: Array<{
    name: string;
    description?: string;
    arguments?: Array<{ name: string; required?: boolean }>;
  }>;
  messages?: Array<{
    role: string;
    content: { type: string; text?: string };
  }>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: JsonRpcResult;
  error?: { code: number; message: string; data?: unknown };
}

interface Note {
  id: string;
  title: string;
  body: string;
  customer: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Calls the MCP handler directly with a verified-looking AuthInfo.
 *
 * The token check itself is covered by the HTTP tests; here the point is what
 * the tools do once a request is authenticated. Keeping the test off the real
 * OAuth token exchange also keeps it fast and independent of D1 session state.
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
              name: "step-04-test",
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

function noteOf(response: JsonRpcResponse): Note {
  expect(response.error).toBeUndefined();
  const note = response.result?.structuredContent?.note;
  expect(note).toBeTypeOf("object");
  return note as Note;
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
  // Keep every test independent even if the pool reuses local storage.
  const page = await env.NOTES.list({ prefix: "org:" });
  await Promise.all(page.keys.map((key) => env.NOTES.delete(key.name)));

  // The D1 database is shared by every test in this file, so remove the rows
  // a previous test may have changed (roles, memberships) before re-seeding.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM member"),
    env.DB.prepare('DELETE FROM "user"'),
    env.DB.prepare("DELETE FROM organization"),
  ]);
  await seedAuthData();
});

describe("notes toolset", () => {
  it("creates, lists, reads and deletes one note for its owner", async () => {
    const created = await callTool("create_note", {
      title: "Wants a price list on Friday",
      body: "Called Ali at Karachi Foods. He wants the new price list by Friday and will confirm quantities then.",
      customer: "Karachi Foods",
    });

    expect(created.error).toBeUndefined();
    expect(created.result?.isError).toBeFalsy();
    const note = noteOf(created);
    expect(note.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(note.title).toBe("Wants a price list on Friday");
    expect(note.customer).toBe("Karachi Foods");
    expect(note.createdAt).toBe(note.updatedAt);
    expect(textOf(created)).toContain(note.id);

    // The key itself carries the tenant and the owner.
    const stored = await env.NOTES.list({
      prefix: "org:org-a:user:user-admin:note:",
    });
    expect(stored.keys.map((key) => key.name)).toEqual([
      `org:org-a:user:user-admin:note:${note.id}`,
    ]);

    // The list returns summaries: the id and title, but not the body.
    const listed = await callTool("list_notes", { customer: "karachi" });
    expect(listed.error).toBeUndefined();
    expect(listed.result?.structuredContent?.count).toBe(1);
    const summaries = listed.result?.structuredContent?.notes as Array<
      Record<string, unknown>
    >;
    expect(summaries[0]?.id).toBe(note.id);
    expect(summaries[0]?.body).toBeUndefined();

    // get_note returns the whole note.
    const fetched = await callTool("get_note", { id: note.id });
    expect(noteOf(fetched).body).toBe(note.body);
    expect(textOf(fetched)).toContain("Karachi Foods");

    const deleted = await callTool("delete_note", { id: note.id });
    expect(deleted.error).toBeUndefined();
    expect(deleted.result?.structuredContent?.deleted).toBe(true);

    // A second read is a recoverable error that points at list_notes.
    const missing = await callTool("get_note", { id: note.id });
    expect(missing.result?.isError).toBe(true);
    expect(textOf(missing)).toContain("list_notes");

    const empty = await callTool("list_notes", {});
    expect(empty.result?.structuredContent?.count).toBe(0);
    expect(textOf(empty)).toContain("create_note");
  });

  it("keeps one user's notes invisible to another user", async () => {
    const created = await callTool("create_note", {
      title: "Private note for Ada",
      body: "Only Ada should see this.",
    });
    const note = noteOf(created);

    // Mo is in the same company, but notes are per user.
    const listed = await callTool("list_notes", {}, MEMBER);
    expect(listed.result?.structuredContent?.count).toBe(0);

    const read = await callTool("get_note", { id: note.id }, MEMBER);
    expect(read.result?.isError).toBe(true);
    expect(textOf(read)).toContain("No note found");

    const resources = await callMcp("resources/list", {}, undefined, 1, MEMBER);
    expect(resources.result?.resources).toHaveLength(0);

    const readResource = await callMcp(
      "resources/read",
      { uri: `note://${note.id}` },
      `note://${note.id}`,
      1,
      MEMBER,
    );
    expect(readResource.result).toBeUndefined();
    expect(readResource.error?.code).toBe(-32602);

    const deleted = await callTool("delete_note", { id: note.id }, MEMBER);
    expect(deleted.result?.isError).toBe(true);

    // The owner's note is untouched.
    const stillThere = await callTool("get_note", { id: note.id });
    expect(noteOf(stillThere).id).toBe(note.id);
  });

  it("returns recoverable errors for missing notes and invalid input", async () => {
    const missingId = crypto.randomUUID();

    const missing = await callTool("get_note", { id: missingId });
    expect(missing.result?.isError).toBe(true);
    expect(textOf(missing)).toContain(missingId);

    const missingDelete = await callTool("delete_note", { id: missingId });
    expect(missingDelete.result?.isError).toBe(true);
    expect(textOf(missingDelete)).toContain("nothing was deleted");

    // The schema rejects an empty title before the handler runs.
    const invalid = await callTool("create_note", {
      title: "   ",
      body: "This should not be stored.",
    });
    expect(invalid.result?.isError).toBe(true);
    expect(textOf(invalid).toLowerCase()).toContain("title");

    const after = await callTool("list_notes", {});
    expect(after.result?.structuredContent?.count).toBe(0);
  });

  it("gives every concurrent create its own id and title", async () => {
    const titles = Array.from(
      { length: 12 },
      (_, index) => `Concurrent note ${index + 1}`,
    );

    const results = await Promise.all(
      titles.map((title, index) =>
        callTool(
          "create_note",
          { title, body: `Body for ${title}.` },
          ADMIN,
          index + 1,
        ),
      ),
    );

    const ids = results.map((response) => noteOf(response).id);
    expect(new Set(ids).size).toBe(titles.length);

    results.forEach((response, index) => {
      expect(response.result?.isError).toBeFalsy();
      expect(noteOf(response).title).toBe(titles[index]);
    });

    const listed = await callTool("list_notes", { limit: 50 });
    expect(listed.result?.structuredContent?.count).toBe(titles.length);
  });
});

describe("resources", () => {
  it("lists and reads a note as a note:// resource", async () => {
    const created = await callTool("create_note", {
      title: "Wants a price list on Friday",
      body: "Called Ali at Karachi Foods. He wants the new price list by Friday and will confirm quantities then.",
      customer: "Karachi Foods",
    });
    const note = noteOf(created);

    // The template is advertised so a client can build note://<id> URIs.
    const templates = await callMcp("resources/templates/list", {});
    expect(templates.error).toBeUndefined();
    const template = (templates.result?.resourceTemplates ?? []).find(
      (item) => item.uriTemplate === "note://{id}",
    );
    expect(template).toBeDefined();

    // The template's list callback enumerates every note.
    const listed = await callMcp("resources/list", {});
    expect(listed.error).toBeUndefined();
    const resources = listed.result?.resources ?? [];
    expect(resources).toHaveLength(1);
    const resource = resources[0]!;
    expect(resource.uri).toBe(`note://${note.id}`);
    expect(resource.name).toBe(note.title);
    expect(resource.mimeType).toBe("text/markdown");

    // Reading the resource returns the note text, body included.
    const read = await callMcp(
      "resources/read",
      { uri: `note://${note.id}` },
      `note://${note.id}`,
    );
    expect(read.error).toBeUndefined();
    const contents = read.result?.contents ?? [];
    expect(contents[0]?.uri).toBe(`note://${note.id}`);
    expect(contents[0]?.mimeType).toBe("text/markdown");
    expect(contents[0]?.text).toContain(note.title);
    expect(contents[0]?.text).toContain(note.body);
    expect(contents[0]?.text).toContain("Karachi Foods");

    // Deleting the note removes it from the resource list too.
    await callTool("delete_note", { id: note.id });
    const after = await callMcp("resources/list", {});
    expect(after.result?.resources).toHaveLength(0);
  });

  it("returns an invalid-params error for a missing note resource", async () => {
    const uri = `note://${crypto.randomUUID()}`;
    const missing = await callMcp("resources/read", { uri }, uri);
    expect(missing.result).toBeUndefined();
    expect(missing.error?.code).toBe(-32602);
    expect(missing.error?.message).toContain("No note found");

    // A note URI whose id is not a UUID is rejected before touching KV.
    const malformed = await callMcp(
      "resources/read",
      { uri: "note://not-a-uuid" },
      "note://not-a-uuid",
    );
    expect(malformed.error?.code).toBe(-32602);
    expect(malformed.error?.message).toContain("not a note URI");
  });
});

describe("prompts", () => {
  it("lists summarize_notes with an optional tag argument", async () => {
    const listed = await callMcp("prompts/list", {});
    expect(listed.error).toBeUndefined();

    const prompt = (listed.result?.prompts ?? []).find(
      (item) => item.name === "summarize_notes",
    );
    expect(prompt).toBeDefined();
    expect(prompt?.description).toContain("Stockroom");

    const tag = prompt?.arguments?.find((item) => item.name === "tag");
    expect(tag).toBeDefined();
    expect(tag?.required).toBe(false);
  });

  it("returns a message that points the model at the notes tools and resources", async () => {
    const got = await callMcp(
      "prompts/get",
      { name: "summarize_notes", arguments: { tag: "Karachi Foods" } },
      "summarize_notes",
    );

    expect(got.error).toBeUndefined();
    const text = got.result?.messages?.[0]?.content?.text ?? "";
    expect(text).toContain("Karachi Foods");
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain("note://");
  });

  it("works without the optional tag", async () => {
    const got = await callMcp(
      "prompts/get",
      { name: "summarize_notes", arguments: {} },
      "summarize_notes",
    );

    expect(got.error).toBeUndefined();
    const text = got.result?.messages?.[0]?.content?.text ?? "";
    expect(text).toContain("this week's Stockroom account notes");
    expect(text).toContain("last 7 days");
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
      structured.members.find((member) => member.userId === "user-member")
        ?.role,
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

    // Removing the membership entirely leaves no identity at all.
    await env.DB.prepare('DELETE FROM member WHERE id = ?')
      .bind("member-admin")
      .run();

    const removed = await callTool("list_notes", {});
    expect(removed.result?.isError).toBe(true);
    expect(textOf(removed)).toContain("401");
  });
});
