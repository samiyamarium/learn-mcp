https://learn-mcp-step-01.samiya-says-hello-world.workers.dev/mcp
# Step 01 — Hello World: Notes

Live MCP endpoint:

```
https://learn-mcp-step-01.samiya-says-hello-world.workers.dev/mcp
```

Worker: `learn-mcp-step-01` on Cloudflare Workers, served over Streamable HTTP.

Verified end to end: the connector is added and the tools are called successfully from both **Claude** and **ChatGPT**.

## What this server does

A minimal stateless remote MCP server with two tools:

| Tool | Input | Returns |
| --- | --- | --- |
| `greet` | required `name` string | a friendly greeting (text + `structuredContent.name`) |
| `get_time` | optional IANA `timezone` string | the current date/time |

Responses arrive as `text/event-stream` (SSE), with the JSON-RPC message on the `data:` line. That is the normal Streamable HTTP shape, not an error.

## How it is built

- `@modelcontextprotocol/server` (MCP SDK v2) for `McpServer` and tool registration.
- `agents/mcp/server` `createMcpHandler` for the stateless `/mcp` handler.
- The handler is created **once at module scope**; the factory (`createServer`) builds a **new `McpServer` and registers tools on every request**.
- No request state lives in module scope. Anything that must survive between calls belongs in KV, D1, Neon, or a Durable Object.

## Run locally

```powershell
cd step-01-hello-world
npm install
npx wrangler dev
```

Local endpoint: `http://localhost:8787/mcp`.

Call a tool:

```powershell
$body = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"greet","arguments":{"name":"alice"}}}'
Invoke-WebRequest -Uri 'http://localhost:8787/mcp' -Method Post `
  -ContentType 'application/json' `
  -Headers @{ accept = 'application/json, text/event-stream' } `
  -Body $body -UseBasicParsing | Select-Object -ExpandProperty Content
```

Inspect with the MCP Inspector:

```powershell
npx @modelcontextprotocol/inspector
```

Transport: **Streamable HTTP**, URL: `http://localhost:8787/mcp`.

## Test

```powershell
npm test
```

The suite runs in Vitest with the Cloudflare Workers test pool (`@cloudflare/vitest-plugin`).

- `test/concurrency.test.ts` imports the Worker through `cloudflare:workers` (`exports.default.fetch`) and fires **20 concurrent `tools/call` requests** with different names to `greet`. It asserts each response is HTTP 200, carries the JSON-RPC `id` of its own request, contains its own name, and contains none of the other 19 names.
- `test/server.test.ts` covers the same concurrency case through `SELF` plus a `get_time` call with an explicit timezone.

Notes from getting the tests green:

- Set `host: "localhost"` when calling the Worker entrypoint directly. The handler's DNS-rebinding protection rejects a missing `Host` header with `403 Missing Host header`.
- Send the SEP-2243 headers that must agree with the JSON-RPC body: `Mcp-Method: tools/call` and `Mcp-Name: <tool>`. Without them the handler returns `400 ... the required Mcp-Method header is absent`.

Type-check:

```powershell
npm run typecheck
```

This runs `wrangler types` (regenerating `worker-configuration.d.ts`) and then `tsc --noEmit`.

## Why the `McpServer` must be per-request

If `new McpServer()` were created once at module scope instead of inside the factory:

- **Transport collision** — an `McpServer` is attached to a transport when it connects. Concurrent requests would fight over one server/transport; the Agents handler rejects reusing an instance that is still serving another request.
- **Response cross-talk** — shared protocol state could route a response or JSON-RPC `id` to the wrong caller, so a response might contain another request's name.
- **State leaks** — tool closures and instance fields would be shared across all requests in the isolate.
- **Broken teardown** — the stateless handler closes the server after each request; one completion would break requests still in flight.
- **Unsafe scaling** — the stateless model assumes any isolate can serve any request concurrently. A module-level server turns the isolate into hidden shared state.

## Deploy

```powershell
cd step-01-hello-world
npx wrangler login
npx wrangler deploy
```

The deploy prints the Worker hostname; the MCP URL is that hostname plus `/mcp`:

```
https://learn-mcp-step-01.<your-subdomain>.workers.dev/mcp
```

## Connect a client

Add the live URL as a custom connector / remote MCP server:

```
https://learn-mcp-step-01.samiya-says-hello-world.workers.dev/mcp
```

Then try:

- `Use the greet tool to greet Samiya.`
- `What time is it right now in Asia/Karachi? Use get_time.`

If a newly added connector does not appear to work, start a **new chat** and name the tool explicitly.

## Troubleshooting

- **`ERR_FUTURE_COMPATIBILITY_DATE`** — the `compatibility_date` in `wrangler.jsonc` is newer than the installed `workerd` supports. This project uses `2026-11-29` so the local runtime accepts it.
- **`403 Missing Host header`** — the Worker entrypoint was called directly (e.g. from a test) without a `Host` header. Set `host: "localhost"`.
- **`400 ... required Mcp-Method header is absent`** — add `Mcp-Method: tools/call` (and `Mcp-Name: <tool>`) so the headers agree with the JSON-RPC body.
- **`Cannot find module .../src/index.ts`** — `wrangler.jsonc` `main` points at a missing file. Make sure `src/index.ts` exists or fix `main`.
- **`npx concurrency.test.ts` → npm 404** — `npx` treats the argument as a package name. Run `npx vitest run test/concurrency.test.ts` or `npm test`.
- **`opencode` / `wrangler` not recognized** — open a new terminal so PATH refreshes, or run the full executable path.
