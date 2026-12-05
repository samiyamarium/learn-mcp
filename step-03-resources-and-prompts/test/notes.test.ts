import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

const MCP_URL = "https://example.com/mcp";
const PROTOCOL_VERSION = "2026-07-28";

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
 * Calls any MCP method through the 2026-07-28 per-request envelope.
 * `name` fills the Mcp-Name header, which the protocol requires for
 * tools/call (tool name), prompts/get (prompt name) and resources/read (uri).
 */
async function callMcp(
  method: string,
  params: Record<string, unknown>,
  name?: string,
  id = 1,
): Promise<JsonRpcResponse> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
  };
  if (name !== undefined) headers["mcp-name"] = name;

  const response = await SELF.fetch(MCP_URL, {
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
            name: "step-03-test",
            version: "0.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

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
  id = 1,
): Promise<JsonRpcResponse> {
  return callMcp("tools/call", { name, arguments: args }, name, id);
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

beforeEach(async () => {
  // Keep every test independent even if the pool reuses local KV storage.
  const page = await env.NOTES.list({ prefix: "note:" });
  await Promise.all(page.keys.map((key) => env.NOTES.delete(key.name)));
});

describe("notes toolset", () => {
  it("creates, lists, reads and deletes one note", async () => {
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
        callTool("create_note", { title, body: `Body for ${title}.` }, index + 1),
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
