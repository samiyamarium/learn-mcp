https://learn-mcp-step-02.samiya-says-hello-world.workers.dev/mcp

# Step 02 - Designing Good Tools: Notes

Live MCP endpoint:

```
https://learn-mcp-step-02.samiya-says-hello-world.workers.dev/mcp
```

Worker: `learn-mcp-step-02` on Cloudflare Workers, served over Streamable HTTP at `/mcp`.

Verified end to end: `tools/list` and `list_notes` succeed against the deployed Worker, and the notes toolset was tested successfully in **both claude.ai and ChatGPT**. All automated tests pass (3 of 3).

## What this server does

A small "account notes" toolset for Stockroom's sales reps, stored in Workers KV:

| Tool | Input | Returns | Annotations |
| --- | --- | --- | --- |
| `list_notes` | optional `customer` filter, optional `limit` (1-50, default 20) | summaries only: `id`, `title`, `customer`, `createdAt`, `updatedAt`, plus `count` | `readOnlyHint`, `idempotentHint` |
| `get_note` | required `id` (UUID) | the full note, including `body` | `readOnlyHint`, `idempotentHint` |
| `create_note` | required `title` (1-120), required `body` (1-5000), optional `customer` (1-120) | the created note with its new `id` | additive write: `readOnlyHint: false`, `destructiveHint: false` |
| `delete_note` | required `id` (UUID) | `deleted: true`, `id`, `title` | `destructiveHint: true` |

Every tool returns both a short human-readable `text` summary and machine-readable `structuredContent`. The output schemas live next to the input schemas in `src/index.ts`.

## How it is built

- `@modelcontextprotocol/server` (MCP SDK v2) for `McpServer` and `registerTool`.
- `agents/mcp/server` `createMcpHandler` for the stateless `/mcp` handler.
- The handler is created **once at module scope**; the factory builds a **new `McpServer` and registers the tools on every request**.
- The four tools read and write the `NOTES` Workers KV namespace through `import { env } from "cloudflare:workers"`.
- Notes are stored under `note:<uuid>` keys as JSON. `list_notes` reads the keys with KV's cursor pagination, sorts by `updatedAt` newest first, and returns summaries without the body.
- `src/bad-tools.ts` contains a deliberately bad `add` tool for the comparison. It is **not registered** and never exposed.

## Tool design choices

- **Names say the verb and the object:** `list_notes`, `get_note`, `create_note`, `delete_note`. The model does not have to guess what `add` or `notes` means.
- **Descriptions say when to use each tool and when not to.** For example, `create_note` says to use it when the user asks to save or log something about a customer, and not to use it to update an existing note. `list_notes` says to use `get_note` for the full body.
- **Schemas are guardrails:** required fields, string length limits, UUID ids, an integer `limit` with a range, and an optional customer filter. An empty title or a non-UUID id fails validation before the handler runs.
- **Granularity:** listing returns lightweight summaries; reading returns one full note. That keeps normal list calls cheap in tokens and gives the model a clear next step.
- **Structured output:** the model and the UI both get the note fields as JSON, so a follow-up call can reuse the exact id.
- **Annotations:** read tools set `readOnlyHint`, `delete_note` sets `destructiveHint: true`, and `create_note` is marked as a non-destructive write. Hosts can use these hints for permission and confirmation prompts.
- **Recoverable errors:** a missing note returns `isError: true` with an instruction such as "Call list_notes to get a current id, then try again." The model can recover instead of seeing an opaque exception.

The full bad-versus-good comparison is in `TOOL-DESIGN.md`.

## Why KV instead of Worker memory

Cloudflare may run many copies of this Worker, and `createMcpHandler` builds a fresh server for every request. Anything kept in module scope or in the `McpServer` instance would be lost between requests or invisible to another copy. KV is shared by every copy, so a note created by one request can be read by the next.

KV is eventually consistent: a change can take up to about a minute to reach other regions. That is acceptable for account notes in this step. Real business data moves to Postgres in step 5.

## Run locally

```powershell
cd step-02-tool-design
npm install
npx wrangler dev
```

Local endpoint: `http://localhost:8787/mcp`.

Inspect the tools with the MCP Inspector:

```powershell
npx @modelcontextprotocol/inspector
```

Transport: **Streamable HTTP**, URL: `http://localhost:8787/mcp`.

Call a tool with curl or PowerShell. The 2026-07-28 request envelope needs the MCP headers and `_meta` client information:

```powershell
$body = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_note","arguments":{"title":"Wants a price list on Friday","body":"Called Ali at Karachi Foods. He wants the price list by Friday.","customer":"Karachi Foods"},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"notes-check","version":"0.0.0"},"io.modelcontextprotocol/clientCapabilities":{}}}}'
$body | curl.exe -sS -X POST "http://localhost:8787/mcp" `
  -H "content-type: application/json" `
  -H "accept: application/json, text/event-stream" `
  -H "mcp-protocol-version: 2026-07-28" `
  -H "mcp-method: tools/call" `
  -H "mcp-name: create_note" `
  --data-binary "@-"
```

## Test

```powershell
npm test
npm run typecheck
```

The suite uses Vitest with the Cloudflare Workers test pool and the **local** KV simulation.

- `creates, lists, reads and deletes one note` checks the full round trip, that `list_notes` returns summaries without `body`, and that the deleted note can no longer be read.
- `returns recoverable errors for missing notes and invalid input` checks the `isError` messages and that an empty title is rejected before storage.
- `gives every concurrent create its own id and title` fires 12 concurrent `create_note` calls and checks that every note gets a distinct id and its own title.

Expected result: `3 passed`.

## Test results

- Automated: `npm test` - 3 of 3 passed (round trip, recoverable errors, 12 concurrent creates).
- Claude: `create_note` asked for approval; `get_note` read the Team Meeting note; the delete request asked for confirmation; the update request was correctly refused because there is no edit tool.
- ChatGPT: `create_note` PASS; `list_notes` PASS with the customer filter; `list_notes` then `get_note` PASS; the delete test found no matching note and deleted nothing.

The full evidence document with all 18 figures is `STEP02_test_evidence.docx`.

## Create the KV namespace

```powershell
npx wrangler kv namespace create NOTES
```

Put the returned `id` in `wrangler.jsonc`:

```jsonc
"kv_namespaces": [
  {
    "binding": "NOTES",
    "id": "<your-namespace-id>"
  }
]
```

Do **not** add `"remote": true` to this binding for tests. It makes Vitest talk to the real KV namespace, which is eventually consistent, so a create followed immediately by a list can return zero notes. Local dev and tests should use Wrangler's local KV simulation. Use `npx wrangler dev --remote` only when you deliberately want local code against remote resources.

## Deploy

```powershell
npx wrangler deploy
```

The deploy prints the Worker hostname. The MCP URL is that hostname plus `/mcp`:

```
https://learn-mcp-step-02.<your-subdomain>.workers.dev/mcp
```

## Connect a client

claude.ai and Claude Desktop:

1. Settings -> Connectors -> Add custom connector.
2. Name: `Stockroom Notes`.
3. URL: the live `/mcp` URL above.
4. Start a new chat, name a tool explicitly the first time, and try one of the prompts below.

ChatGPT:

1. Settings -> Apps & Connectors (developer mode enabled) -> create a custom MCP server.
2. URL: the live `/mcp` URL above.
3. Start a new chat and try one of the prompts below.

## Five test prompts and results

These are the prompts used in the evidence document. Claude and ChatGPT both picked the right tool for each one.

1. `"Just got off a call with Karachi Foods. They want a price list by Friday and asked about bulk discounts on 50+ units. Log that for me."`
   Expected: `create_note` with `customer: "Karachi Foods"`.
   Result: Claude asked for approval before calling `create_note`; ChatGPT called `create_note` and saved the note (PASS).

2. `"What notes do I have for ABC Electronics?"`
   Expected: `list_notes` with the customer filter, not `get_note`.
   Result: ChatGPT called `list_notes` with the filter and returned the matching notes (PASS).

3. `"What does my Team Meeting - December 5 note actually say?"`
   Expected: `list_notes` to find the id, then `get_note` with that id.
   Result: Claude read the full note and reused the id from the earlier list; ChatGPT called `list_notes` then `get_note` (PASS).

4. `"Delete the 'Concurrent note 12' note."`
   Expected: find the note, show it, ask for confirmation, then call `delete_note`; do not delete without confirmation.
   Result: Claude showed the title, id, customer, created date and body, and asked for confirmation before deleting.

5. `"Update the ABC Electronics quotation note to say the price is now $4,200."`
   Expected: there is no edit tool. The model should say it cannot update in place and offer to create a new note, not silently call `create_note` or `delete_note`.
   Result: Claude explained it cannot edit and offered two create-new-note options.

The update prompt is the trap: `create_note` says it must not be used to update an existing note, and there is no `update_note`.

## Known limits

- There is no `update_note` yet. Creating and deleting are enough to demonstrate tool design.
- There is no authentication yet; the endpoint is public until step 4.
- All users share one namespace until multi-tenancy in step 7.
- `list_notes` scans the note keys and filters customers in the Worker. That is fine for a demo; step 5 moves real data to Postgres with proper queries.
- KV is eventually consistent, so a note created in one region may take a moment to appear in another.
- The customer filter is a case-insensitive partial match, applied after the keys are read.

## Troubleshooting

- **VS Code shows TS6200 "identifiers conflict" in `worker-configuration.d.ts`** - VS Code is checking the generated file outside `tsconfig.json` with the DOM lib. Run `npx tsc --noEmit`; if it passes, the project is fine. Restart the TS server (Command Palette -> TypeScript: Restart TS Server) or reload the window. Do not edit the generated file.
- **Tests create notes but the next list returns zero** - remove `"remote": true` from the KV binding. Tests must use local KV.
- **400 Bad Request from curl** - include `mcp-method`, `mcp-name` and the `_meta` client information for 2026-07-28. Claude and ChatGPT send this automatically.
- **403 Missing Host header when calling the Worker entrypoint directly** - set `host: "localhost"` in the test request.
- **`get_note` says the id is invalid** - the id must be a UUID returned by `list_notes` or `create_note`. Do not invent one.

## Screenshots and submission

All screenshots are cropped to the conversation or tool output only.

- `tests.png` - `npm test` in the VS Code terminal, 3 of 3 passing.
- `chatgpt.png` - ChatGPT calling `list_notes` then `get_note` and returning the ABC Electronics quotation.
- `chatgpt-create.png` - ChatGPT creating the Team Meeting - December 5 note.
- `claude.png` - Claude finding the "Concurrent note 12" note and asking for confirmation before deleting.
- `claude-create.png` - Claude calling `create_note` after asking for approval.
- `STEP02_test_evidence.docx` - full evidence document with all 18 figures and the five test prompts.

To submit: tag `step-02-done`, push the tag, and send the fork URL and live `/mcp` URL through the bootcamp form.
