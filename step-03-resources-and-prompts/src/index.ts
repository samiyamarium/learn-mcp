import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
  type CallToolResult,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

/**
 * Step 03: the notes toolset, plus resources and a prompt.
 *
 * The same notes are reachable three ways: the model calls the notes tools,
 * the user or host attaches a note as a note:// resource, and a person picks
 * the summarize_notes prompt. Every request builds a new McpServer (the
 * stateless handler calls the factory per request), so there is no in-memory
 * notes store. The notes live in the NOTES Workers KV namespace, which every
 * copy of the Worker can read.
 */

const NOTE_KEY_PREFIX = "note:";

/** The MIME type used when a note is attached as a resource. */
const NOTE_MIME_TYPE = "text/markdown";

/** The URI template that addresses one note. A concrete URI looks like note://<uuid>. */
const NOTE_URI_TEMPLATE = "note://{id}";

/** A stored note, and the exact shape returned to clients. */
const noteSchema = z.object({
  id: z.uuid(),
  title: z.string().min(1).max(120),
  body: z.string().min(1).max(5000),
  customer: z.string().min(1).max(120).nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

type Note = z.infer<typeof noteSchema>;

/** The lighter shape returned by list_notes: no body, to save tokens. */
const noteSummarySchema = noteSchema.omit({ body: true });

const noteIdSchema = z
  .uuid()
  .describe(
    "The exact note id (UUID) returned by list_notes or create_note. Do not invent an id.",
  );

const customerNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .describe(
    "The customer or account name, for example 'Karachi Foods'. Use the name the user used.",
  );

const listNotesInput = z.object({
  customer: customerNameSchema
    .optional()
    .describe(
      "Optional customer name filter. Matching is case-insensitive and partial, for example 'karachi' matches 'Karachi Foods'.",
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(20)
    .describe("Maximum number of notes to return, newest first. Defaults to 20."),
});

const listNotesOutput = z.object({
  notes: z.array(noteSummarySchema),
  count: z.number().int().min(0),
});

const getNoteInput = z.object({ id: noteIdSchema });

const getNoteOutput = z.object({ note: noteSchema });

const createNoteInput = z.object({
  title: z
    .string()
    .trim()
    .min(1, "title is required")
    .max(120, "title must be 120 characters or fewer")
    .describe(
      "A short summary, for example 'Wants a price list on Friday'. Keep it under 120 characters.",
    ),
  body: z
    .string()
    .trim()
    .min(1, "body is required")
    .max(5000, "body must be 5000 characters or fewer")
    .describe(
      "The full note, in the user's words where possible. Include what happened and any next step.",
    ),
  customer: customerNameSchema
    .optional()
    .describe(
      "Optional customer or account this note is about. Omit it for internal notes that are not tied to a customer.",
    ),
});

const createNoteOutput = z.object({ note: noteSchema });

const deleteNoteInput = z.object({ id: noteIdSchema });

const deleteNoteOutput = z.object({
  deleted: z.literal(true),
  id: z.uuid(),
  title: z.string(),
});

/** A recoverable tool error: the model should read it and try a different call. */
function toolError(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

function noteKey(id: string): string {
  return `${NOTE_KEY_PREFIX}${id}`;
}

function parseStoredNote(raw: string): Note | null {
  try {
    const parsed = noteSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The resource URI for one note: note://<id>. */
function noteUri(id: string): string {
  return `note://${id}`;
}

/** The markdown text a client receives when it reads a note as a resource. */
function noteAsText(note: Note): string {
  const customer = note.customer === null ? "None" : note.customer;
  return [
    `# ${note.title}`,
    "",
    `- Note id: ${note.id}`,
    `- Customer: ${customer}`,
    `- Created: ${note.createdAt}`,
    `- Updated: ${note.updatedAt}`,
    "",
    note.body,
    "",
  ].join("\n");
}

/** Reads every note key, following KV's cursor pagination. */
async function listNoteKeys(): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;

  do {
    const page = await env.NOTES.list({ prefix: NOTE_KEY_PREFIX, cursor });
    keys.push(...page.keys.map((key) => key.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor !== undefined);

  return keys;
}

/**
 * Reads and validates every stored note, newest first. Unreadable records are
 * skipped so one corrupt note cannot break the whole resource list.
 */
async function loadNotes(): Promise<Note[]> {
  const keys = await listNoteKeys();
  const notes = await Promise.all(
    keys.map(async (key) => {
      const raw = await env.NOTES.get(key);
      return raw === null ? null : parseStoredNote(raw);
    }),
  );

  return notes
    .filter((note): note is Note => note !== null)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Reads one note, or null when it does not exist or cannot be parsed. */
async function readNoteById(id: string): Promise<Note | null> {
  const raw = await env.NOTES.get(noteKey(id));
  return raw === null ? null : parseStoredNote(raw);
}

function formatSummary(note: Note): string {
  const customer = note.customer === null ? "" : ` (${note.customer})`;
  return `- ${note.id} — "${note.title}"${customer}, updated ${note.updatedAt}`;
}

function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-03",
    version: "0.1.0",
  });

  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List Stockroom account notes, newest first. Returns each note's id, title, customer and timestamps, but not the body. Use this when the user asks what notes exist, wants to find a note, or needs an id before calling get_note or delete_note. Optionally filter by customer. To read one note in full, call get_note instead.",
      inputSchema: listNotesInput,
      outputSchema: listNotesOutput,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ customer, limit }) => {
      try {
        const notes = await loadNotes();

        const wanted = customer?.toLowerCase();
        const filtered = wanted
          ? notes.filter((note) => note.customer?.toLowerCase().includes(wanted))
          : notes;

        const page = filtered.slice(0, limit);

        // Build summaries explicitly. Zod may validate without stripping keys,
        // so passing the full notes would leak each body into list_notes.
        const summaries = page.map(
          ({ id, title, customer, createdAt, updatedAt }) => ({
            id,
            title,
            customer,
            createdAt,
            updatedAt,
          }),
        );

        const heading =
          customer === undefined
            ? `Found ${page.length} note${page.length === 1 ? "" : "s"}.`
            : `Found ${page.length} note${page.length === 1 ? "" : "s"} for "${customer}".`;
        const text =
          page.length === 0
            ? `${heading} No matching notes. Use create_note to add one.`
            : `${heading}\n${page.map(formatSummary).join("\n")}`;

        return {
          content: [{ type: "text", text }],
          structuredContent: { notes: summaries, count: summaries.length },
        };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return toolError(
          `Could not list notes because the notes store failed: ${detail}. Try again. If it keeps failing, tell the user the notes store is unavailable.`,
        );
      }
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Read an account note",
      description:
        "Read one Stockroom account note in full by its id. Use this after list_notes when the user asks what a specific note says. Requires the exact id returned by list_notes or create_note. Returns a recoverable error if the id does not exist.",
      inputSchema: getNoteInput,
      outputSchema: getNoteOutput,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      try {
        const raw = await env.NOTES.get(noteKey(id));
        if (raw === null) {
          return toolError(
            `No note found with id "${id}". It may have been deleted. Call list_notes to get a current id, then try again.`,
          );
        }

        const note = parseStoredNote(raw);
        if (note === null) {
          return toolError(
            `The note with id "${id}" is stored in an unreadable format. Call list_notes to check the notes store and tell the user this note needs repair.`,
          );
        }

        const customer = note.customer === null ? "none" : note.customer;
        return {
          content: [
            {
              type: "text",
              text: `Note "${note.title}" (${note.id})\nCustomer: ${customer}\nCreated: ${note.createdAt}\nUpdated: ${note.updatedAt}\n\n${note.body}`,
            },
          ],
          structuredContent: { note },
        };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return toolError(
          `Could not read note "${id}" because the notes store failed: ${detail}. Try again. If it keeps failing, call list_notes to check the store.`,
        );
      }
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create an account note",
      description:
        "Create a new Stockroom account note. Use this when the user asks to save, log, or record something about a customer, for example after a call. Requires a short title and the note body; customer is optional. Returns the new note id. Do not use this to update an existing note.",
      inputSchema: createNoteInput,
      outputSchema: createNoteOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ title, body, customer }) => {
      try {
        const now = new Date().toISOString();
        const note: Note = {
          id: crypto.randomUUID(),
          title,
          body,
          customer: customer ?? null,
          createdAt: now,
          updatedAt: now,
        };

        await env.NOTES.put(noteKey(note.id), JSON.stringify(note));

        // A note is also a resource, so the resource list just gained one.
        handler.notify.resourcesChanged();

        return {
          content: [
            {
              type: "text",
              text: `Created note "${note.title}" with id ${note.id}.`,
            },
          ],
          structuredContent: { note },
        };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return toolError(
          `Could not create the note because the notes store failed: ${detail}. Try again. Do not claim the note was saved unless this succeeds.`,
        );
      }
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete an account note",
      description:
        "Permanently delete one Stockroom account note by id. Use only when the user explicitly asks to delete or remove a note and has confirmed which note. Requires the exact id from list_notes. This cannot be undone; call get_note first if the user is unsure. Returns a recoverable error if the id does not exist.",
      inputSchema: deleteNoteInput,
      outputSchema: deleteNoteOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      try {
        const raw = await env.NOTES.get(noteKey(id));
        if (raw === null) {
          return toolError(
            `No note found with id "${id}", so nothing was deleted. It may already have been deleted. Call list_notes to confirm the current ids.`,
          );
        }

        const note = parseStoredNote(raw);
        if (note === null) {
          return toolError(
            `The note with id "${id}" is stored in an unreadable format, so it was not deleted. Call list_notes and tell the user this note needs repair.`,
          );
        }

        await env.NOTES.delete(noteKey(id));

        // A note is also a resource, so the resource list just lost one.
        handler.notify.resourcesChanged();

        return {
          content: [
            {
              type: "text",
              text: `Deleted note "${note.title}" (${note.id}). This cannot be undone.`,
            },
          ],
          structuredContent: { deleted: true, id: note.id, title: note.title },
        };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return toolError(
          `Could not delete note "${id}" because the notes store failed: ${detail}. Try again. If it keeps failing, call list_notes to check whether the note still exists.`,
        );
      }
    },
  );

  // A note is browsable context, so it is a resource rather than another tool.
  // The template's list callback makes resources/list enumerate every note;
  // the read callback serves the note's text at note://<id>.
  server.registerResource(
    "note",
    new ResourceTemplate(NOTE_URI_TEMPLATE, {
      list: async () => {
        const notes = await loadNotes();
        return {
          resources: notes.map((note) => ({
            uri: noteUri(note.id),
            name: note.title,
            title: note.title,
            description:
              note.customer === null
                ? `Internal Stockroom note, updated ${note.updatedAt}`
                : `Stockroom note for ${note.customer}, updated ${note.updatedAt}`,
            mimeType: NOTE_MIME_TYPE,
            annotations: {
              audience: ["user", "assistant"] as Array<"user" | "assistant">,
              lastModified: note.updatedAt,
            },
          })),
        };
      },
    }),
    {
      title: "Stockroom account note",
      description:
        "Read one Stockroom account note by id. Attach a note when the user wants its full text in the conversation. Use list_notes or resources/list to find note ids.",
      mimeType: NOTE_MIME_TYPE,
    },
    async (uri, variables) => {
      const rawId = variables.id;
      const id = (Array.isArray(rawId) ? rawId[0] : rawId)
        ?.trim()
        .toLowerCase();

      if (id === undefined || !z.uuid().safeParse(id).success) {
        throw new ResourceNotFoundError(
          uri.href,
          `"${uri.href}" is not a note URI. Use note://<uuid> with an id from resources/list.`,
        );
      }

      const note = await readNoteById(id);
      if (note === null) {
        throw new ResourceNotFoundError(
          uri.href,
          `No note found with id "${id}". It may have been deleted. Call list_notes for current ids.`,
        );
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: NOTE_MIME_TYPE,
            text: noteAsText(note),
          },
        ],
      };
    },
  );

  // Prompts are user-controlled: the person picks this from a menu, and the
  // server only builds the message. All the reading still happens through the
  // tools and resources above.
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize account notes",
      description:
        "Prepare a summary of Stockroom account notes, optionally narrowed to one customer or tag.",
      argsSchema: z.object({
        tag: z
          .string()
          .trim()
          .max(120)
          .optional()
          .describe(
            "Optional customer name or tag to narrow the summary, for example 'Karachi Foods'.",
          ),
      }),
    },
    ({ tag }) => {
      const wanted = tag?.trim();
      const scope =
        wanted === undefined || wanted.length === 0
          ? "this week's Stockroom account notes"
          : `the Stockroom account notes that match "${wanted}"`;

      const findInstruction =
        wanted === undefined || wanted.length === 0
          ? 'Call list_notes with limit: 50. Keep the notes updated in the last 7 days; use an older note only when it explains a current next step.'
          : `Call list_notes with customer: "${wanted}". If that finds nothing, call list_notes with limit: 50 and keep the notes whose title, body or customer mentions "${wanted}".`;

      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                `Summarize ${scope}.`,
                "",
                "Gather the notes before writing; do not invent details:",
                `1. ${findInstruction}`,
                "2. Read each shortlisted note in full with get_note, or by reading its note://<id> resource. Prefer the resource when the user wants the note attached to the conversation.",
                '3. Cite each note by its title and id, for example "Wants a price list on Friday" (note://<id>).',
                "",
                "Then return:",
                "- A two-sentence overview of the week.",
                "- Bullet points grouped by customer, with the decisions, risks and next steps that appear in the notes.",
                '- A short "Next steps" list, and a note about any customer with no notes this week.',
              ].join("\n"),
            },
          },
        ],
      };
    },
  );

  return server;
}

// One handler for the Worker's lifetime. It builds a fresh McpServer per
// request, and the tools read the NOTES binding instead of module state.
const handler = createMcpHandler(createServer, {
  route: "/mcp",
});

export default {
  fetch(request: Request, env: unknown, ctx: ExecutionContext): Promise<Response> {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler;
