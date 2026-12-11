// Keep this first: it makes zod initialise before the MCP SDK defines its
// schemas. See src/zod-init.ts for why the order matters.
import "./zod-init";
import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
  type AuthInfo,
  type CallToolResult,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { getAuth } from "./auth";
import { isAdmin, resolveIdentity, type Identity } from "./identity";
import {
  renderBlockedPage,
  renderConsentPage,
  renderMessagePage,
  renderSignInPage,
} from "./pages";
import {
  cookieHeaderFrom,
  ensurePersonalCompany,
  readSignedInUser,
  signInWithPassword,
} from "./session";

/**
 * Step 04: the step 3 notes server, now behind OAuth.
 *
 * Everything the client sees is unchanged in shape, but no request reaches a
 * tool, resource or prompt without a verified access token. The token supplies
 * the user id (`sub`) and the company chosen at consent time (`org_id`); the
 * role is re-read from D1 on every request. Notes are stored per company and
 * per user, so two people using the same server never see each other's notes.
 */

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

const listCompanyMembersInput = z.object({});

const companyMemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.string(),
});

const listCompanyMembersOutput = z.object({
  companyId: z.string(),
  members: z.array(companyMemberSchema),
  count: z.number().int().min(0),
});

/** A recoverable tool error: the model should read it and try a different call. */
function toolError(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

/**
 * The token was valid, but its company no longer has this person as a member.
 * The model should stop and tell the user instead of pretending the call worked.
 */
function missingIdentity(): CallToolResult {
  return toolError(
    "Unauthorized (401): your sign-in no longer belongs to this company. Reconnect the server from your client, or ask a company admin to add you back. Nothing was read or changed.",
  );
}

/**
 * Every note lives under the company and user from the verified token, for
 * example `org:9x...:user:4k...:note:b3...`. A key can never be built from a
 * tool argument, so a model cannot ask for another user's note.
 */
function notePrefix(identity: Identity): string {
  return `org:${identity.orgId}:user:${identity.userId}:note:`;
}

function noteKey(identity: Identity, id: string): string {
  return `${notePrefix(identity)}${id}`;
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

/** Reads every note key for this user, following KV's cursor pagination. */
async function listNoteKeys(identity: Identity): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;

  do {
    const page = await env.NOTES.list({
      prefix: notePrefix(identity),
      cursor,
    });
    keys.push(...page.keys.map((key) => key.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor !== undefined);

  return keys;
}

/**
 * Reads and validates this user's notes, newest first. Unreadable records are
 * skipped so one corrupt note cannot break the whole resource list.
 */
async function loadNotes(identity: Identity): Promise<Note[]> {
  const keys = await listNoteKeys(identity);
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
async function readNoteById(
  identity: Identity,
  id: string,
): Promise<Note | null> {
  const raw = await env.NOTES.get(noteKey(identity, id));
  return raw === null ? null : parseStoredNote(raw);
}

function formatSummary(note: Note): string {
  const customer = note.customer === null ? "" : ` (${note.customer})`;
  return `- ${note.id} — "${note.title}"${customer}, updated ${note.updatedAt}`;
}

function createServer(identity: Identity | null): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "0.1.0",
  });

  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List the signed-in user's Stockroom account notes, newest first. Returns each note's id, title, customer and timestamps, but not the body. Use this when the user asks what notes exist, wants to find a note, or needs an id before calling get_note or delete_note. Optionally filter by customer. To read one note in full, call get_note instead.",
      inputSchema: listNotesInput,
      outputSchema: listNotesOutput,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ customer, limit }) => {
      if (identity === null) return missingIdentity();

      try {
        const notes = await loadNotes(identity);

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
        "Read one of the signed-in user's Stockroom account notes in full by its id. Use this after list_notes when the user asks what a specific note says. Requires the exact id returned by list_notes or create_note. Returns a recoverable error if the id does not exist for this user.",
      inputSchema: getNoteInput,
      outputSchema: getNoteOutput,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      if (identity === null) return missingIdentity();

      try {
        const note = await readNoteById(identity, id);
        if (note === null) {
          return toolError(
            `No note found with id "${id}". It may have been deleted. Call list_notes to get a current id, then try again.`,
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
        "Create a new Stockroom account note for the signed-in user. Use this when the user asks to save, log, or record something about a customer, for example after a call. Requires a short title and the note body; customer is optional. Returns the new note id. Do not use this to update an existing note.",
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
      if (identity === null) return missingIdentity();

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

        await env.NOTES.put(noteKey(identity, note.id), JSON.stringify(note));

        // A note is also a resource, so the resource list just gained one.
        mcpHandler.notify.resourcesChanged();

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
        "Permanently delete one of the signed-in user's Stockroom account notes by id. Use only when the user explicitly asks to delete or remove a note and has confirmed which note. Requires the exact id from list_notes. This cannot be undone; call get_note first if the user is unsure. Returns a recoverable error if the id does not exist for this user.",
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
      if (identity === null) return missingIdentity();

      try {
        const note = await readNoteById(identity, id);
        if (note === null) {
          return toolError(
            `No note found with id "${id}", so nothing was deleted. It may already have been deleted. Call list_notes to confirm the current ids.`,
          );
        }

        await env.NOTES.delete(noteKey(identity, id));

        // A note is also a resource, so the resource list just lost one.
        mcpHandler.notify.resourcesChanged();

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

  // The role check lives on the server. A member who calls this tool gets a
  // clear refusal, not an empty list that looks like a successful call.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admin only)",
      description:
        "List everyone in the signed-in user's company with their role and email. This is an admin-only tool. It returns a 403-style error for members, so call it only when the user has said they are an admin or asks who is in the company. The company comes from the sign-in token; it is never an argument.",
      inputSchema: listCompanyMembersInput,
      outputSchema: listCompanyMembersOutput,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (identity === null) return missingIdentity();

      if (!isAdmin(identity)) {
        return toolError(
          `Forbidden (403): only a company admin can list company members. Your role is "${identity.role}". Ask an admin if you need this list.`,
        );
      }

      try {
        const { results } = await env.DB.prepare(
          'SELECT m."userId" AS userId, m.role AS role, u.name AS name, u.email AS email FROM member m JOIN "user" u ON u.id = m."userId" WHERE m."organizationId" = ? ORDER BY u.name COLLATE NOCASE',
        )
          .bind(identity.orgId)
          .all<{
            userId: string;
            role: string;
            name: string;
            email: string;
          }>();

        const members = results.map((row) => ({
          userId: row.userId,
          name: row.name,
          email: row.email,
          role: row.role,
        }));

        return {
          content: [
            {
              type: "text",
              text:
                members.length === 0
                  ? "This company has no members."
                  : `${members.length} member${members.length === 1 ? "" : "s"}:\n${members
                      .map((member) => `- ${member.name} (${member.email}) — ${member.role}`)
                      .join("\n")}`,
            },
          ],
          structuredContent: {
            companyId: identity.orgId,
            members,
            count: members.length,
          },
        };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return toolError(
          `Could not list company members because the auth database failed: ${detail}. Try again.`,
        );
      }
    },
  );

  // A note is browsable context, so it is a resource rather than another tool.
  // The template's list callback makes resources/list enumerate this user's
  // notes; the read callback serves the note's text at note://<id>.
  server.registerResource(
    "note",
    new ResourceTemplate(NOTE_URI_TEMPLATE, {
      list: async () => {
        if (identity === null) return { resources: [] };

        const notes = await loadNotes(identity);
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
      if (identity === null) {
        throw new ResourceNotFoundError(
          uri.href,
          "Your sign-in no longer belongs to this company. Reconnect the server, then try again.",
        );
      }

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

      const note = await readNoteById(identity, id);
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
  // tools and resources above, under the same sign-in.
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize account notes",
      description:
        "Prepare a summary of the signed-in user's Stockroom account notes, optionally narrowed to one customer or tag.",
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
          ? "Call list_notes with limit: 50. Keep the notes updated in the last 7 days; use an older note only when it explains a current next step."
          : `Call list_notes with customer: "${wanted}". If nothing matches, call list_notes with limit: 50 and keep the notes whose title, body or customer mentions "${wanted}".`;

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

/**
 * One handler for the Worker's lifetime. It builds a fresh McpServer per
 * request, and the factory's `await` is where the caller's role is re-read:
 * a token issued yesterday must not still act like an admin after a demotion.
 */
export const mcpHandler = createMcpHandler(
  async (ctx) => {
    const identity = await resolveIdentity(
      authInfoExtra(ctx.authInfo, "userId"),
      authInfoExtra(ctx.authInfo, "orgId"),
    );
    return createServer(identity);
  },
  {
    route: "/mcp",
  },
);

/**
 * The protected `/mcp` handler, cached per public origin. `requireMcpAuth`
 * verifies the bearer token against this Worker's own signing keys, checks the
 * issuer and the `/mcp` audience, and only then forwards the verified claims.
 */
const protectedHandlers = new Map<
  string,
  (request: Request) => Promise<Response>
>();

function protectedMcpFor(origin: string): (request: Request) => Promise<Response> {
  const cached = protectedHandlers.get(origin);
  if (cached !== undefined) return cached;

  const handler = requireMcpAuth(
    getAuth(origin),
    (request, claims) =>
      mcpHandler.fetch(request, {
        authInfo: toAuthInfo(request, claims),
      }),
    { resource: `${origin}/mcp` },
  );

  protectedHandlers.set(origin, handler);
  return handler;
}

function authInfoExtra(
  authInfo: AuthInfo | undefined,
  key: string,
): unknown {
  return authInfo?.extra?.[key];
}

/**
 * The protocols' AuthInfo shape. The token itself is passed through only so
 * SDK helpers that inspect it keep working; nothing in this server trusts it
 * after `requireMcpAuth` has already checked it.
 */
function toAuthInfo(request: Request, claims: { [key: string]: unknown }): AuthInfo {
  const authorization = request.headers.get("authorization") ?? "";
  const token = authorization.replace(/^Bearer\s+/i, "");
  const scope = stringClaim(claims, "scope");

  return {
    token,
    clientId: stringClaim(claims, "azp") ?? "",
    scopes: scope === undefined ? [] : scope.split(" ").filter(Boolean),
    extra: {
      userId: stringClaim(claims, "sub"),
      orgId: stringClaim(claims, "org_id"),
    },
  };
}

function stringClaim(
  claims: { [key: string]: unknown },
  key: string,
): string | undefined {
  const value = claims[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;

    // Better Auth serves `/api/auth/*` plus the discovery documents MCP
    // clients look for (both `/.well-known` paths are handled by its plugins).
    if (
      url.pathname === "/api/auth" ||
      url.pathname.startsWith("/api/auth/") ||
      url.pathname.startsWith("/.well-known/")
    ) {
      return getAuth(origin).handler(request);
    }

    if (url.pathname === "/mcp") {
      return protectedMcpFor(origin)(request);
    }

    if (url.pathname === "/sign-in") {
      if (request.method === "GET" || request.method === "HEAD") {
        return handleSignInPage(request, origin);
      }
      if (request.method === "POST") {
        return handleSignInSubmit(request, origin);
      }
      return methodNotAllowed("GET, HEAD, POST");
    }

    if (url.pathname === "/consent") {
      if (request.method === "GET" || request.method === "HEAD") {
        return handleConsentPage(request, origin);
      }
      if (request.method === "POST") {
        return handleConsentSubmit(request, origin);
      }
      return methodNotAllowed("GET, HEAD, POST");
    }

    if (url.pathname === "/") {
      return renderMessagePage(
        "Stockroom MCP server",
        "This is a remote MCP server. Add /mcp as a connector in Claude or ChatGPT; those clients will open the sign-in page when they need it.",
      );
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler;

/** The signed query string Better Auth appended to the page's URL. */
function oauthQueryOf(url: URL): string {
  return url.search.startsWith("?") ? url.search.slice(1) : "";
}

async function handleSignInPage(
  request: Request,
  origin: string,
): Promise<Response> {
  const url = new URL(request.url);
  const oauthQuery = oauthQueryOf(url);
  const auth = getAuth(origin);

  const user = await readSignedInUser(auth, request.headers);
  if (user === null) {
    return renderSignInPage({ oauthQuery });
  }

  // An already signed-in person gets their company repaired here if an older
  // account predates this step, then continues straight back to the client.
  try {
    await ensurePersonalCompany(
      auth,
      origin,
      user,
      request.headers.get("cookie") ?? "",
    );
  } catch (error) {
    console.error("personal company check failed", error);
    return renderSignInPage({
      oauthQuery,
      email: user.email,
      error: "Could not prepare your company. Try again.",
    });
  }

  return redirect(
    oauthQuery.length === 0
      ? new URL("/", origin).toString()
      : authorizeUrl(origin, oauthQuery),
  );
}

async function handleSignInSubmit(
  request: Request,
  origin: string,
): Promise<Response> {
  if (!isSameOrigin(request, origin)) return forbidden(request, origin);

  const form = await readForm(request);
  if (form === null) {
    return renderSignInPage({
      oauthQuery: "",
      error: "Send the sign-in form from this page.",
    });
  }

  const oauthQuery = formString(form, "oauth_query") ?? "";
  const email = (formString(form, "email") ?? "").trim().toLowerCase();
  const password = formString(form, "password") ?? "";
  const name = (formString(form, "name") ?? "").trim();
  const createAccount = formString(form, "intent") === "sign-up";

  if (email.length === 0 || password.length === 0) {
    return renderSignInPage({
      oauthQuery,
      email,
      error: "Enter your email and password.",
    });
  }

  const auth = getAuth(origin);
  const outcome = await signInWithPassword(auth, request, {
    email,
    password,
    name,
    createAccount,
  });

  if (!outcome.ok) {
    return renderSignInPage({
      oauthQuery,
      email,
      error: outcome.message,
    });
  }

  try {
    await ensurePersonalCompany(
      auth,
      origin,
      outcome.user,
      cookieHeaderFrom(outcome.setCookies),
    );
  } catch (error) {
    console.error("personal company creation failed", error);
    return renderSignInPage({
      oauthQuery,
      email,
      error:
        "You are signed in, but your company could not be set up. Try signing in again.",
    });
  }

  const target =
    oauthQuery.length === 0
      ? new URL("/", origin).toString()
      : authorizeUrl(origin, oauthQuery);

  return redirectWithCookies(target, outcome.setCookies);
}

async function handleConsentPage(
  request: Request,
  origin: string,
): Promise<Response> {
  const url = new URL(request.url);
  const oauthQuery = oauthQueryOf(url);

  if (oauthQuery.length === 0) {
    return renderMessagePage(
      "Nothing to approve",
      "Open the server from Claude or ChatGPT so the client can start sign-in.",
    );
  }

  const auth = getAuth(origin);
  const user = await readSignedInUser(auth, request.headers);
  if (user === null) {
    // The authorize endpoint normally sends people to sign in first; this
    // covers a direct visit or a session that expired in another tab.
    return redirect(`${origin}/sign-in?${oauthQuery}`);
  }

  return renderConsentPage({
    oauthQuery,
    userEmail: user.email,
    clientId: url.searchParams.get("client_id") ?? "",
    scopes: (url.searchParams.get("scope") ?? "").split(" ").filter(Boolean),
  });
}

async function handleConsentSubmit(
  request: Request,
  origin: string,
): Promise<Response> {
  if (!isSameOrigin(request, origin)) return forbidden(request, origin);

  const form = await readForm(request);
  if (form === null) {
    return renderMessagePage(
      "Could not finish sign-in",
      "Send the consent form from the approval page.",
    );
  }

  const oauthQuery = formString(form, "oauth_query") ?? "";
  const accept = formString(form, "decision") === "allow";

  if (oauthQuery.length === 0) {
    return renderMessagePage(
      "Could not finish sign-in",
      "The approval request was missing. Start again from Claude or ChatGPT.",
    );
  }

  try {
    const result = await getAuth(origin).api.oauth2Consent({
      body: { accept, oauth_query: oauthQuery },
      headers: request.headers,
    });

    return redirect(safeRedirect(result.url, origin));
  } catch (error) {
    const detail = errorDetail(error);
    console.error("consent failed", detail);

    // Better Auth signs the query on the page URL and rejects it once it is
    // older than ten minutes (`codeExpiresIn`), which is easy to hit when the
    // approval page sits open while the person signs in. The retry link goes
    // back to /authorize with the same, unsigned parameters, which makes
    // Better Auth issue a fresh approval page.
    const retry = consentRetryUrl(origin, oauthQuery);
    return renderMessagePage(
      "Could not finish sign-in",
      "That approval could not be completed. Approval pages are valid for ten minutes, so one left open for a while has to be restarted.",
      {
        hint: `Reason: ${detail}`,
        action:
          retry === null
            ? undefined
            : { href: retry, label: "Try again with a fresh page" },
      },
    );
  }
}

/**
 * Rebuilds the original authorize request from a signed page query, so it can
 * be replayed after the signature has expired. The signature only protects the
 * page round-trip; /authorize validates the client and its redirect URI again
 * and signs a new query.
 *
 * A `prompt=login` request is not replayed: without the signed-issued-at time
 * Better Auth cannot tell that the sign-in happened after the request, and the
 * person would bounce between the sign-in page and this page forever.
 */
function consentRetryUrl(origin: string, oauthQuery: string): string | null {
  const params = new URLSearchParams(oauthQuery);
  if (params.get("client_id") === null || params.get("redirect_uri") === null) {
    return null;
  }
  if ((params.get("prompt") ?? "").split(" ").includes("login")) return null;

  for (const key of ["sig", "exp", "ba_iat", "ba_pl"]) params.delete(key);
  return `${origin}/api/auth/oauth2/authorize?${params.toString()}`;
}

/**
 * A Better Auth error carries its code and description on `body`, not in
 * `message`, so `String(error)` alone would only ever say "APIError".
 */
function errorDetail(error: unknown): string {
  if (error !== null && typeof error === "object") {
    const body = (
      error as {
        body?: { error_description?: unknown; message?: unknown; error?: unknown };
      }
    ).body;
    if (body !== undefined) {
      for (const value of [body.error_description, body.message, body.error]) {
        if (typeof value === "string" && value.length > 0) return value;
      }
    }
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number" || typeof status === "string") {
      return `HTTP ${String(status)}`;
    }
  }
  return error instanceof Error && error.message.length > 0
    ? error.message
    : "unknown error";
}

/** Better Auth redirects to this page with the signed query it must resume. */
function authorizeUrl(origin: string, oauthQuery: string): string {
  return `${origin}/api/auth/oauth2/authorize?${oauthQuery}`;
}

function redirect(location: string): Response {
  return new Response(null, {
    status: 303,
    headers: { location, "cache-control": "no-store" },
  });
}

/**
 * A 303 keeps the cookie headers from sign-in while turning the POST into a
 * GET of the authorize endpoint, which is what the browser should do next.
 */
function redirectWithCookies(location: string, setCookies: string[]): Response {
  const headers = new Headers({
    location,
    "cache-control": "no-store",
  });
  for (const cookie of setCookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 303, headers });
}

/** Allows only http(s) redirect targets, so a bad URL cannot become script. */
function safeRedirect(target: string, origin: string): string {
  try {
    const url = new URL(target, origin);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return url.toString();
    }
  } catch {
    // Fall through to the safe default.
  }
  return new URL("/", origin).toString();
}

/**
 * Browsers send Origin on form posts. This stops another site from signing a
 * visitor in with the attacker's account (login CSRF). Non-browser callers
 * that omit Origin are still allowed, since they cannot carry a browser cookie.
 * A literal `null` is refused: that is what a sandboxed or no-referrer page
 * sends, so it means "some other document", never this one.
 */
function isSameOrigin(request: Request, origin: string): boolean {
  const requestOrigin = request.headers.get("origin");
  return requestOrigin === null || requestOrigin === origin;
}

/**
 * Refuse the post, and say which Origin arrived. A bare "Forbidden" hides the
 * one fact that explains it, and the usual cause is the sign-in page itself:
 * served with `Referrer-Policy: no-referrer`, a browser posts `Origin: null`.
 * src/pages.ts sets `same-origin` for that reason.
 */
function forbidden(request: Request, origin: string): Response {
  const received = request.headers.get("origin") ?? "(missing)";
  console.warn(
    `Blocked a form post with Origin "${received}" (expected "${origin}").`,
  );
  return renderBlockedPage({ origin, received });
}

async function readForm(request: Request): Promise<FormData | null> {
  try {
    return await request.formData();
  } catch {
    return null;
  }
}

function formString(form: FormData, key: string): string | null {
  const value = form.get(key);
  return typeof value === "string" ? value : null;
}

function methodNotAllowed(allow: string): Response {
  return new Response("Method not allowed", {
    status: 405,
    headers: { allow },
  });
}
