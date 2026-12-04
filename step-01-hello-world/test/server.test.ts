import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
  };
  error?: {
    code: number;
    message: string;
  };
}

async function callTool(
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<JsonRpcResponse> {
  const response = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": {
            name: "step-01-test",
            version: "0.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

  expect(response.status).toBe(200);
  const text = await response.text();
  // createMcpHandler may return JSON or SSE depending on mode; handle both.
  if (text.startsWith("event:") || text.startsWith("data:")) {
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .filter(Boolean);
    const last = dataLines[dataLines.length - 1];
    if (!last) throw new Error(`No SSE data in response: ${text}`);
    return JSON.parse(last) as JsonRpcResponse;
  }

  return JSON.parse(text) as JsonRpcResponse;
}

describe("step-01 MCP server", () => {
  it("returns each greet response with its own name under concurrency", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Learner-${i + 1}`);
    const responses = await Promise.all(
      names.map((name, index) => callTool(index + 1, "greet", { name })),
    );

    responses.forEach((response, index) => {
      expect(response.error).toBeUndefined();
      const expectedName = names[index];
      const text = response.result?.content?.[0]?.text ?? "";
      expect(text).toContain(expectedName);
      expect(response.result?.structuredContent?.name).toBe(expectedName);
    });
  });

  it("returns current time for an explicit timezone", async () => {
    const response = await callTool(100, "get_time", { timezone: "UTC" });
    expect(response.error).toBeUndefined();
    expect(response.result?.structuredContent?.timezone).toBe("UTC");
    expect(String(response.result?.content?.[0]?.text)).toContain("UTC");
  });
});
