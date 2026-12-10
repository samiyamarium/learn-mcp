https://learn-mcp-step-03.samiya-says-hello-world.workers.dev/mcp

# Step 03 - Resources and Prompts: Notes

Live MCP endpoint (after `npm run deploy`; replace the subdomain if yours differs):

```
https://learn-mcp-step-03.samiya-says-hello-world.workers.dev/mcp
```

Worker: `learn-mcp-step-03` on Cloudflare Workers, served over Streamable HTTP at `/mcp`.

This is the step 2 notes server with two new primitives: every note is also a
`note://<id>` resource, and the server offers one prompt, `summarize_notes`. The four
notes tools stay, so the same data is reachable three ways.

## The three MCP primitives, and who controls each

| Primitive | Who decides when it is used | What it is in this server |
| --- | --- | --- |
| Tool | The **model** chooses a tool call | `list_notes`, `get_note`, `create_note`, `delete_note` |
| Resource | The **host app or user** chooses to attach/read it | Each note at `note://<id>`, plus the `note://{id}` template |
| Prompt | The **user** picks it from a menu or slash command | `summarize_notes` |

Tools are actions or queries the model asks for. Resources are data with a fixed address
that a person (or the host app) deliberately pulls into the conversation. Prompts are
message templates that a person starts, and the server only builds the message; the
model still does the reading through the tools and resources.

## What this server does

### Tools (step 2, unchanged)

| Tool | Input | Returns | Annotations |
| --- | --- | --- | --- |
| `list_notes` | optional `customer` filter, optional `limit` (1-50, default 20) | summaries only: `id`, `title`, `customer`, `createdAt`, `updatedAt`, plus `count` | `readOnlyHint`, `idempotentHint` |
| `get_note` | required `id` (UUID) | the full note, including `body` | `readOnlyHint`, `idempotentHint` |
| `create_note` | required `title` (1-120), required `body` (1-5000), optional `customer` (1-120) | the created note with its new `id` | additive write |
| `delete_note` | required `id` (UUID) | `deleted: true`, `id`, `title` | `destructiveHint: true` |

### Resources (new)

| Resource | URI | Content |
| --- | --- | --- |
| One account note | `note://<uuid>` | The note as `text/markdown`: title, id, customer, timestamps and body |
| Resource template | `note://{id}` | Lists every stored note and reads one by id |

`resources/list` enumerates the notes through the template's `list` callback. Each entry
carries the note title as its `name`/`title`, a short description, `mimeType:
"text/markdown"`, and `annotations.lastModified` set to the note's `updatedAt`.
`resources/read` validates that the id is a UUID, reads the note from KV, and returns its
text. A missing note raises `ResourceNotFoundError`, which the protocol turns into a
JSON-RPC `-32602` (Invalid Params) error with the URI in `data`, matching the
2026-07-28 resources spec.

### Prompt (new)

`summarize_notes` takes one optional string argument, `tag`, and returns a single user
message. The message tells the model to:

1. Find notes with `list_notes` (filtered by `customer` when the tag names a customer, or
   by keyword over recent notes otherwise, or the last 7 days when no tag is given).
2. Read each shortlisted note with `get_note`, or by reading its `note://<id>` resource.
3. Return an overview, bullets grouped by customer, and next steps, citing note titles
   and ids.

The prompt does not itself fetch data and has no side effects; it is a reusable brief
that the user starts.

## List-changed notifications

`create_note` and `delete_note` call `handler.notify.resourcesChanged()` after the KV
write succeeds. That publishes `notifications/resources/list_changed` to clients that
have an open `subscriptions/listen` stream which requested
`resourcesListChanged: true`. The notification tells the client to call `resources/list`
again; it does not carry the new list.

The notification only reaches listeners attached to the **same handler instance**, because
`createMcpHandler`'s default event bus is in-process (`InMemoryServerEventBus`). A
listener on another Cloudflare isolate, or on a request served by a different isolate,
never sees that publish. That is acceptable for this step for two reasons:

- `resources/list` is always authoritative. The client re-lists and sees the current KV
  contents whether or not it received the notification, so the notification is only an
  optimization.
- The step is about learning the primitive. A production server that must fan out
  notifications across isolates would provide a shared `ServerEventBus` (for example a
  Durable Object or a queue) instead of the default in-memory bus.

## Why prompts are rarely used today

MCP prompts are still in the spec and are not deprecated, but few servers ship them. The
reason is control and client support, not protocol:

- A prompt is **user-controlled**. It only runs if the client surfaces it as a slash
  command or menu item, and client support for that UI is inconsistent. A feature that
  depends on a menu can silently disappear in a host that does not render prompts.
- A prompt is a **fixed message template** with string arguments. It cannot decide when
  it is needed, fetch data, or adapt beyond filling in the arguments.
- Claude and ChatGPT mainly revolve around tools and attached context. Prompts are a
  nice shortcut, not the main path.

A **skill served over MCP** (step 10) is different:

| | Prompt | Skill over MCP |
| --- | --- | --- |
| Who picks it | The user, from a menu | The model, when the task needs it |
| When it loads | When the user runs it | When the model reads the `skill://` resource |
| How it travels | A `prompts/get` message | A resource (`skill://...`), read with `resources/read` |
| Client support | Needs prompt UI | Works anywhere resources/tools work |

A skill is reusable know-how the model can discover and load on demand, so it works
across clients without a special prompt menu. That is why the course keeps this prompt
small and treats skills as the modern replacement for reusable procedures.

## Tool, resource, or prompt? A feature review

| Feature | Primitive | Why |
| --- | --- | --- |
| List notes, read one note | Tool | The model must choose when to search or fetch, with parameters and a compact summary shape |
| Create and delete notes | Tool | Side effects and validation; these are actions, not data |
| Attach one note's full text | Resource | The user/host chooses the context; the data has a stable address and is read, not "called" |
| Browse all notes as attachments | Resource template | One pattern (`note://{id}`) covers a family and stays discoverable through `resources/list` |
| "Summarize my notes" | Prompt | A person starts a repeated task; no side effects, just a reusable message |
| Weekly summary procedure with rules and examples | Skill (step 10) | Reusable know-how that should load without a client prompt menu |

Nothing in the four tools should move. `get_note` overlaps slightly with reading a
resource, but that overlap is intentional: the model needs a tool to fetch a note during
its own reasoning, while the user needs a resource to attach one deliberately. The same
data being reachable both ways is the point of the step.

## How it is built

- `@modelcontextprotocol/server` (MCP SDK v2) for `McpServer`, `registerTool`,
  `registerResource`, `ResourceTemplate` and `registerPrompt`.
- `agents/mcp/server` `createMcpHandler` for the stateless `/mcp` handler.
- The handler is created once at module scope; the factory builds a new `McpServer` and
  registers the tools, resource template and prompt on every request.
- Notes live in the `NOTES` Workers KV namespace under `note:<uuid>` keys, as JSON. The
  resource list callback and `list_notes` share the same loader, so both always report
  the same notes.
- `src/bad-tools.ts` is still the deliberately bad `add` tool from step 2. It is not
  registered and never exposed.

## Run locally

```powershell
cd step-03-resources-and-prompts
npm install
npx wrangler dev
```

Local endpoint: `http://localhost:8787/mcp`.

Run the automated tests (8 tests: tools, resources, prompts):

```powershell
npm test
```

Inspect resources and prompts with the MCP Inspector:

```powershell
npx @modelcontextprotocol/inspector
```

Transport: **Streamable HTTP**, URL: `http://localhost:8787/mcp`. Open the Resources and
Prompts tabs; if a client does not show them, the Inspector is the quickest way to prove
the server serves them.

## Testing in Claude and ChatGPT

1. **Attach a note as a resource.** In claude.ai or Claude Desktop, open the connector's
   resource picker (the `+`/attachment menu where the MCP server is listed), choose a
   note, and send a message about it. The note's markdown should appear as context.
2. **Run the prompt.** Open the prompt/slash menu, pick `summarize_notes`, optionally
   enter a customer as the tag, and run it. The model should call `list_notes`/`get_note`
   and return the summary.
3. **ChatGPT.** ChatGPT's custom MCP connector support for resources and prompts changes
   often. If the resource picker or prompt menu is missing, use the MCP Inspector for the
   same checks and record what ChatGPT shows. The tools already work there.
4. **If nothing appears,** confirm the deployed `/mcp` URL, then use the Inspector to call
   `resources/templates/list`, `resources/list`, `prompts/list` and `prompts/get`
   directly. If those return data, the server is correct and the client UI is the
   limitation.

### Results

Tested on 6 December 2026 against the deployed endpoint, with two ABC Electronics notes
in the account (a quotation request for 20 industrial sensors, due Monday, 7 December).
Both clients were on free plans.

**Claude (claude.ai, Sonnet 5.5)**

- `claude_resource.png`: the Worker is added as a custom connector with no sign-in.
  Claude lists `get_note` and `list_notes` as read-only tools and `create_note` and
  `delete_note` as write/delete tools, which matches the tool annotations.
- `notes_summarize_claude.png`: running the summarize prompt makes Claude call
  `list_notes`, and it stops on a "Needs approval" card (Deny / Always allow / Allow once)
  before the tool runs.
- `notes_summary_response_claude.png`: the summary has an overview, bullets grouped by
  customer, next steps and a "customers with no notes" line. It cites the two notes by
  title and as `note://<id>` URIs, as the prompt asks. It also flagged that the notes look
  like duplicates and said it would not delete one without confirmation.

**ChatGPT (chatgpt.com)**

- `chatgpt_notes_summary_part1.png` to `part3.png`: I typed "summarize notes for ABC
  electronics" with the connector selected. ChatGPT worked for a couple of seconds and
  found both notes. It returned a customer overview, requirements, follow-up actions, a
  latest-versus-earlier note comparison and a recommendation, then offered to create a
  consolidated note in the account. The connector chip showed a broken icon, which is
  cosmetic.

**What this shows**

- The tools work in both clients, and both read the same KV data.
- Both clients produced the same facts (20 sensors, Monday deadline, possible order next
  week). Claude cited note ids; ChatGPT cited timestamps instead.
- The ChatGPT run was a plain message, so it exercised tools only. The screenshots do not
  show ChatGPT running the prompt or attaching a resource, which fits the note above that
  its resource and prompt UI is unreliable.
- Still not captured: a note attached through the resource picker in Claude. The
  screenshots show the prompt and tool path, not the `+` attachment menu. Capture that
  one, or use the MCP Inspector's Resources tab, to close the resource check.

## Deploy

```powershell
npx wrangler kv namespace create NOTES
# Put the returned id in wrangler.jsonc, then:
npm run deploy
```

The Worker deploys as `learn-mcp-step-03`, alongside the earlier steps.
