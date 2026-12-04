import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

function formatTime(timeZone?: string): string {
  const now = new Date();
  const options: Intl.DateTimeFormatOptions = {
    dateStyle: "full",
    timeStyle: "long",
  };
  if (timeZone) {
    options.timeZone = timeZone;
  }

  try {
    return new Intl.DateTimeFormat("en-US", options).format(now);
  } catch {
    throw new Error(
      `Invalid IANA timezone: "${timeZone}". Example: "America/New_York".`,
    );
  }
}

function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "0.1.0",
  });

  server.registerTool(
    "greet",
    {
      description:
        "Return a friendly greeting for a person by name. Use when the user asks to greet someone or test the MCP server.",
      inputSchema: z.object({
        name: z
          .string()
          .min(1, "name is required")
          .describe("The name of the person to greet."),
      }),
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to your first remote MCP server on Cloudflare Workers.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting, name },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      description:
        "Return the current time. Optionally provide an IANA timezone such as 'UTC' or 'America/Chicago'. Use when the user asks for the current time or wants to verify the server is responding.",
      inputSchema: z.object({
        timezone: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Optional IANA timezone, for example 'UTC' or 'America/New_York'. Defaults to the server runtime timezone.",
          ),
      }),
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ timezone }) => {
      const time = formatTime(timezone);
      const resolvedTimezone = timezone ?? "server default";
      const text = `Current time (${resolvedTimezone}): ${time}`;
      return {
        content: [{ type: "text", text }],
        structuredContent: {
          timezone: resolvedTimezone,
          iso: new Date().toISOString(),
          formatted: time,
        },
      };
    },
  );

  return server;
}

// Create the stateless MCP handler once at module scope. The factory runs per
// request and must not keep request-specific state in module scope.
const handler = createMcpHandler(createServer, {
  route: "/mcp",
});

export default {
  fetch(request: Request, env: unknown, ctx: ExecutionContext): Promise<Response> {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler;
