import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

/**
 * The default export of the Worker under test. The Workers test pool exposes
 * it through `cloudflare:workers`, so we can call its `fetch` handler directly
 * without starting a dev server.
 */
interface WorkerFetcher {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: number;
  result: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: { name?: string };
    isError?: boolean;
  };
}

interface JsonRpcError {
  jsonrpc: "2.0";
  id: number;
  error: { code: number; message: string };
}

type JsonRpcResponse = JsonRpcSuccess | JsonRpcError;

const MCP_URL = "http://localhost/mcp";

function worker(): WorkerFetcher {
  return (exports as unknown as { default: WorkerFetcher }).default;
}

/**
 * The Streamable HTTP transport may answer with a plain JSON body or with an
 * SSE stream, depending on the request and the handler's response mode.
 */
function parseRpcResponse(body: string, contentType: string | null): JsonRpcResponse {
  if (contentType?.includes("text/event-stream")) {
    const dataEvents = body
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .filter((data) => data.length > 0);

    const lastEvent = dataEvents.at(-1);
    if (lastEvent === undefined) {
      throw new Error(`No data event in SSE response:\n${body}`);
    }

    return JSON.parse(lastEvent) as JsonRpcResponse;
  }

  return JSON.parse(body) as JsonRpcResponse;
}

function greetingFrom(response: JsonRpcResponse): string {
  if ("error" in response) {
    throw new Error(`MCP error ${response.error.code}: ${response.error.message}`);
  }

  if (response.result.isError === true) {
    const text = response.result.content
      ?.map((item) => (item.type === "text" ? item.text ?? "" : ""))
      .join("\n");
    throw new Error(`greet returned a tool error: ${text ?? "no details"}`);
  }

  const structuredName = response.result.structuredContent?.name;
  if (structuredName !== undefined) {
    return structuredName;
  }

  return (
    response.result.content
      ?.map((item) => (item.type === "text" ? item.text ?? "" : ""))
      .join("\n") ?? ""
  );
}

describe("greet under concurrent requests", () => {
  it(
    "gives every one of 20 concurrent calls its own name",
    { timeout: 30_000 },
    async () => {
    const names = Array.from(
      { length: 20 },
      (_, index) => `caller-${String(index).padStart(2, "0")}`,
    );

    // Start all 20 calls before awaiting any of them, so they really overlap.
    const results = await Promise.all(
      names.map(async (name, index) => {
        const id = index + 1;
        const response = await worker().fetch(MCP_URL, {
          method: "POST",
          headers: {
            // The MCP handler validates the Host header for DNS-rebinding
            // protection. A direct call into the Worker entrypoint bypasses
            // the layer that normally sets Host from the URL, so set it here.
            host: "localhost",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: {
              name: "greet",
              arguments: { name },
            },
          }),
        });

        expect(response.status).toBe(200);

        const message = parseRpcResponse(
          await response.text(),
          response.headers.get("content-type"),
        );

        // A response must belong to the request that asked for it.
        expect(message.id).toBe(id);

        return { name, greeting: greetingFrom(message) };
      }),
    );

    for (const { name, greeting } of results) {
      // The response must carry the name from this request ...
      expect(greeting).toContain(name);

      // ... and none of the other 19 names, which would mean one request's
      // state leaked into another request's response.
      for (const otherName of names) {
        if (otherName !== name) {
          expect(greeting).not.toContain(otherName);
        }
      }
    }
  });
});
