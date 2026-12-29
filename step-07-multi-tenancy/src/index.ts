// Keep this first: it makes zod initialise before the MCP SDK defines its
// schemas. See src/zod-init.ts for why the order matters.
import "./zod-init";
import { McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { getAuth } from "./auth";
import { isAdmin, type Identity } from "./identity";
import { registerSalesTools } from "./sales";
import { resolveTenantContext, type TenantContext } from "./tenant";
import {
  adminGuard,
  readCompanySettings,
  writeCompanySettings,
} from "./company-settings";
import { missingIdentity, toolError } from "./tool-errors";
import { formatNumber } from "./sales-common";
import {
  renderBlockedPage,
  renderChooseCompanyPage,
  renderConsentPage,
  renderMessagePage,
  renderSignInPage,
} from "./pages";
import {
  cookieHeaderFrom,
  ensurePersonalCompany,
  listMemberships,
  readActiveOrganizationId,
  readSignedInUser,
  setActiveCompany,
  signInWithPassword,
} from "./session";

/**
 * Step 07: Multi-Tenant MCP Servers and Databases.
 *
 * Auth still lives in D1. Business data lives in Neon Postgres and is reached
 * only through the HYPERDRIVE binding as the least-privilege connector role.
 * Every sales tool runs inside forTenant(): one transaction with
 * `app.tenant_id` set from the verified token, under forced row-level
 * security. The tools in src/sales.ts and src/sales-production.ts are:
 * describe_schema, answer_business_question, compare_designs, list_orders,
 * get_sales_summary and create_order. The company never comes from a tool
 * argument, and the role is re-read from D1 on every request.
 *
 * A tenant module (src/tenant.ts) resolves { orgId, userId, role, tier } once
 * per request from the verified token and passes it to every handler. Tenant-
 * scoped helpers are: tenantKey(ctx, ...parts) for KV keys,
 * tenantObjectName(ctx) for Durable Objects, and a TenantEnvelope type for
 * queue messages, Workflow params, tasks and events.
 */

const listCompanyMembersInput = z.object({}).strict();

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

function createServer(
  identity: Identity | null,
  tenant: TenantContext | null,
): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-07",
    version: "0.1.0",
  });

  // Register company management tools (list_my_companies, get_company_details,
  // get_company_settings, update_company_settings, invite_member, remove_member,
  // update_member_role). These are scoped to the signed-in user's company.
  registerCompanyTools(server, identity);

  // The step 6 sales tools and production tools stay available. They receive
  // the same verified identity and the resolved tenant context.
  registerSalesTools(server, identity, tenant);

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

  return server;
}

/**
 * Register company-management tools on the given MCP server.
 *
 * These tools are scoped to the signed-in user's company. The company ID
 * (`orgId`) and user ID come exclusively from the verified authentication token
 * and the D1 membership table — never from tool input.
 *
 * Admin-only tools (`update_company_settings`, `invite_member`,
 * `remove_member`, `update_member_role`) require the caller to have the
 * `admin` or `owner` role, re-checked from D1 on every request.
 *
 * Non-admin tools (`list_my_companies`, `get_company_details`,
 * `get_company_settings`) are available to all members.
 */
function registerCompanyTools(
  server: McpServer,
  identity: Identity | null,
): void {
  // ---------------------------------------------------------------------------
  // list_my_companies
  // ---------------------------------------------------------------------------

  server.registerTool(
    "list_my_companies",
    {
      title: "List companies the user belongs to",
      description:
        "List all companies (organizations) this user is a member of, with their role. The user ID comes from the sign-in token; no argument is needed. To work in another company, the user must reconnect the server from their MCP client and choose that company; no tool switches the active company.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        companies: z.array(
          z.object({
            orgId: z.string(),
            name: z.string(),
            slug: z.string().nullable(),
            role: z.string(),
            memberCount: z.number().int(),
            active: z.boolean(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (identity === null) return missingIdentity();

      // Read membership rows for this user across all organizations, joined
      // to each organization so the user sees company names, not bare IDs.
      // Each company's settings and business data still require reconnecting
      // to that company: RLS never lets one token read another tenant's rows.
      try {
        const { results } = await env.DB.prepare(
          `SELECT o.id AS orgId, o.name AS name, o.slug AS slug, m.role AS role,
                  (SELECT count(*) FROM member m2 WHERE m2."organizationId" = o.id) AS memberCount
             FROM member m
             JOIN organization o ON o.id = m."organizationId"
            WHERE m."userId" = ?
            ORDER BY m."createdAt" ASC, o.name COLLATE NOCASE`,
        )
          .bind(identity.userId)
          .all<{
            orgId: string;
            name: string;
            slug: string | null;
            role: string;
            memberCount: number;
          }>();

        const companies = results.map((row) => ({
          orgId: row.orgId,
          name: row.name,
          slug: row.slug,
          role: row.role,
          memberCount: Number(row.memberCount ?? 0),
          active: row.orgId === identity.orgId,
        }));

        return {
          content: [
            {
              type: "text",
              text: companies.length === 0
                ? "This user is not a member of any company."
                : `${companies.length} ${companies.length === 1 ? "company" : "companies"} the user is a member of:\n${companies
                    .map((c) => `- ${c.name}${c.slug ? ` (${c.slug})` : ""} - orgId: ${c.orgId}${c.active ? " - ACTIVE" : ""} — role: ${c.role}`)
                    .join("\n")}\n\nTo work in another company, reconnect this MCP server from your client and choose that company. No tool can switch the active company.`,
            },
          ],
          structuredContent: { companies },
        };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return toolError(
          `Could not list companies because the auth database failed: ${detail}. Try again.`,
        );
      }
    },
  );

  // ---------------------------------------------------------------------------
  // get_company_details
  // ---------------------------------------------------------------------------

  const getCompanyDetailsInput = z.object({}).strict();

  const getCompanyDetailsOutput = z.object({
    orgId: z.string(),
    name: z.string(),
    slug: z.string().nullable(),
    currency: z.string(),
    fiscalYearStartDay: z.number().int(),
    salesThreshold: z.number(),
    memberCount: z.number().int(),
    createdAt: z.string(),
  });

  server.registerTool(
    "get_company_details",
    {
      title: "Get company details",
      description:
        "Return the signed-in user's company details: orgId, name, slug, and current settings (currency, fiscal year start day, sales threshold). The company comes from the verified token; no argument is needed.",
      inputSchema: getCompanyDetailsInput,
      outputSchema: getCompanyDetailsOutput,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (identity === null) return missingIdentity();

      try {
        // Settings are cached in KV under this company's tenant key and backed
        // by sales.company_settings in Neon.
        const settings = await readCompanySettings(identity);

        // Count members for this company. SQLite uses count(*) with an alias;
        // `::int` is PostgreSQL-only syntax and fails in D1.
        const countRow = await env.DB.prepare(
          'SELECT count(*) AS cnt FROM member WHERE "organizationId" = ?',
        )
          .bind(identity.orgId)
          .first<{ cnt: number }>();

        const memberCount = Number(countRow?.cnt ?? 0);

        // Get organization name from the organizations table
        const orgRow = await env.DB.prepare(
          'SELECT name, slug, "createdAt" AS createdAt FROM "organization" WHERE id = ?',
        )
          .bind(identity.orgId)
          .first<{ name: string; slug: string; createdAt: string }>();

        const orgName = orgRow?.name ?? identity.orgId;
        const orgSlug = orgRow?.slug ?? null;

        return {
          content: [
            {
              type: "text",
              text: `Company: ${orgName} (orgId: ${identity.orgId})\n\n` +
                `Currency: ${settings.currency}\n` +
                `Fiscal year starts on day ${settings.fiscalYearStartDay} of each month\n` +
                `Sales threshold: ${settings.currency} ${formatNumber(settings.salesThreshold)}`,
            },
          ],
          structuredContent: {
            orgId: identity.orgId,
            name: orgName,
            slug: orgSlug,
            currency: settings.currency,
            fiscalYearStartDay: settings.fiscalYearStartDay,
            salesThreshold: settings.salesThreshold,
            memberCount,
            createdAt: orgRow?.createdAt ?? "",
          },
        };
      } catch (error) {
        console.error("get_company_details failed", errorName(error));
        return toolError(
          "Could not get company details right now. Nothing was changed. Try again.",
        );
      }
    },
  );

  // ---------------------------------------------------------------------------
  // get_company_settings
  // ---------------------------------------------------------------------------

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Return the signed-in user's company settings: currency, fiscal year start day, and sales threshold. Available to all members. The company comes from the verified token; no argument is needed.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        currency: z.string(),
        fiscalYearStartDay: z.number().int(),
        salesThreshold: z.number(),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (identity === null) return missingIdentity();

      try {
        const settings = await readCompanySettings(identity);
        return {
          content: [
            {
              type: "text",
              text: `Currency: ${settings.currency}\nFiscal year starts on day ${settings.fiscalYearStartDay} of each month\nSales threshold: ${settings.currency} ${formatNumber(settings.salesThreshold)}`,
            },
          ],
          structuredContent: {
            currency: settings.currency,
            fiscalYearStartDay: settings.fiscalYearStartDay,
            salesThreshold: settings.salesThreshold,
          },
        };
      } catch (error) {
        console.error("get_company_settings failed", errorName(error));
        return toolError(
          "Could not read company settings right now. Nothing was changed. Try again.",
        );
      }
    },
  );

  // ---------------------------------------------------------------------------
  // update_company_settings (admin only)
  // ---------------------------------------------------------------------------

  const updateCompanySettingsInput = z
    .object({
      currency: z
        .string()
        .trim()
        .regex(/^[A-Z]{3}$/, "Use a three-letter uppercase ISO 4217 code, e.g. USD.")
        .describe("ISO 4217 currency code, e.g. USD, EUR."),
      fiscalYearStartDay: z
        .number()
        .int()
        .min(1)
        .max(31)
        .describe("Day of month when the fiscal year starts (1-31)."),
      salesThreshold: z
        .number()
        .min(0)
        .describe("Minimum order total that triggers follow-up or alerts."),
    })
    .strict();

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Update the signed-in user's company settings: currency, fiscal year start day, and sales threshold. Admin only. The company comes from the verified token; no argument is needed beyond the new settings values.",
      inputSchema: updateCompanySettingsInput,
      outputSchema: z.object({
        success: z.boolean(),
        currency: z.string(),
        fiscalYearStartDay: z.number().int(),
        salesThreshold: z.number(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ currency, fiscalYearStartDay, salesThreshold }) => {
      if (identity === null) return missingIdentity();

      // The role is re-read from D1 on every request, so a demoted admin is
      // refused on the next call.
      const denial = adminGuard(identity);
      if (denial !== null) return denial;

      try {
        const settings = await writeCompanySettings(identity, {
          currency,
          fiscalYearStartDay,
          salesThreshold,
        });

        return {
          content: [
            {
              type: "text",
              text: `Company settings updated successfully.\n\n` +
                `Currency: ${settings.currency}\n` +
                `Fiscal year starts on day ${settings.fiscalYearStartDay} of each month\n` +
                `Sales threshold: ${settings.currency} ${formatNumber(settings.salesThreshold)}`,
            },
          ],
          structuredContent: {
            success: true,
            currency: settings.currency,
            fiscalYearStartDay: settings.fiscalYearStartDay,
            salesThreshold: settings.salesThreshold,
          },
        };
      } catch (error) {
        console.error("update_company_settings failed", errorName(error));
        return toolError(
          "Could not update company settings right now. Nothing was changed. Try again.",
        );
      }
    },
  );

  // ---------------------------------------------------------------------------
  // invite_member (admin only)
  // ---------------------------------------------------------------------------

  const inviteMemberInput = z
    .object({
      email: z
        .string()
        .trim()
        .email()
        .describe("Email address of the person to invite."),
      role: z
        .enum(["member", "admin"])
        .default("member")
        .describe("Role for the invited user: member or admin."),
    })
    .strict();

  const inviteMemberOutput = z.object({
    success: z.boolean(),
    email: z.string(),
    role: z.string(),
    message: z.string(),
  });

  server.registerTool(
    "invite_member",
    {
      title: "Invite a new member",
      description:
        "Invite a new member to the company by email. The invited user will receive a sign-in invitation and, upon accepting, will join the company with the specified role. Admin only.",
      inputSchema: inviteMemberInput,
      outputSchema: inviteMemberOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email, role }) => {
      if (identity === null) return missingIdentity();

      const denial = adminGuard(identity);
      if (denial !== null) return denial;

      const normalizedEmail = email.trim().toLowerCase();

      try {
        // Better Auth's organization plugin treats an existing member as an
        // error for invite-member. Check first so we return a clear message.
        const existingMember = await env.DB.prepare(
          `SELECT m.id AS id
           FROM member m
           JOIN "user" u ON u.id = m."userId"
           WHERE m."organizationId" = ? AND lower(u.email) = ?
           LIMIT 1`,
        )
          .bind(identity.orgId, normalizedEmail)
          .first<{ id: string }>();

        if (existingMember !== null) {
          return {
            content: [
              {
                type: "text",
                text: `${normalizedEmail} is already a member of this company. Nothing was changed.`,
              },
            ],
            structuredContent: {
              success: false,
              email: normalizedEmail,
              role,
              message: `${normalizedEmail} is already a member of this company.`,
            },
          };
        }

        const now = new Date();
        const nowIso = now.toISOString();

        // Do not create duplicate pending invitations for the same email.
        const pending = await env.DB.prepare(
          `SELECT id, "expiresAt" AS expiresAt
           FROM invitation
           WHERE "organizationId" = ? AND lower(email) = ? AND status = 'pending'`,
        )
          .bind(identity.orgId, normalizedEmail)
          .all<{ id: string; expiresAt: string }>();

        const activeInvitation = pending.results.some(
          (row) => new Date(row.expiresAt).getTime() > now.getTime(),
        );
        if (activeInvitation) {
          return {
            content: [
              {
                type: "text",
                text: `An invitation is already pending for ${normalizedEmail}. It must be accepted before a new one is sent.`,
              },
            ],
            structuredContent: {
              success: false,
              email: normalizedEmail,
              role,
              message: `An invitation is already pending for ${normalizedEmail}.`,
            },
          };
        }

        // Create the same invitation row Better Auth's organization plugin
        // writes: status "pending", an expiry, the inviter and the company.
        // The invited person is not a member until they accept it through
        // Better Auth's accept-invitation flow.
        const invitationId = crypto.randomUUID();
        const expiresAt = new Date(
          now.getTime() + 7 * 24 * 60 * 60 * 1000,
        ).toISOString();

        await env.DB.prepare(
          `INSERT INTO invitation
             (id, "organizationId", email, role, status, "expiresAt", "createdAt", "inviterId")
           VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
        )
          .bind(
            invitationId,
            identity.orgId,
            normalizedEmail,
            role,
            expiresAt,
            nowIso,
            identity.userId,
          )
          .run();

        return {
          content: [
            {
              type: "text",
              text: `Invitation created for ${normalizedEmail} with the role "${role}". They are not a member until they accept the invitation through sign-in.`,
            },
          ],
          structuredContent: {
            success: true,
            email: normalizedEmail,
            role,
            message: `Invitation created for ${normalizedEmail}.`,
          },
        };
      } catch (error) {
        console.error("invite_member failed", errorName(error));
        return toolError(
          "Could not create the invitation right now. Nothing was changed. Try again.",
        );
      }
    },
  );

  // ---------------------------------------------------------------------------
  // remove_member (admin only)
  // ---------------------------------------------------------------------------

  const removeMemberInput = z
    .object({
      email: z
        .string()
        .trim()
        .email()
        .describe("Email address of the member to remove from this company."),
    })
    .strict();

  const removeMemberOutput = z.object({
    success: z.boolean(),
    email: z.string(),
    message: z.string(),
  });

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member from the company",
      description:
        "Remove a member of the signed-in user's company by email. Admin only. The removed person loses access on their next tool call. The company comes from the verified token; never pass a company ID or user ID. The last admin of a company cannot be removed.",
      inputSchema: removeMemberInput,
      outputSchema: removeMemberOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email }) => {
      if (identity === null) return missingIdentity();

      const denial = adminGuard(identity);
      if (denial !== null) return denial;

      const normalizedEmail = email.trim().toLowerCase();

      try {
        // Joining through "organizationId" keeps the lookup inside the caller's
        // company: an email in another company is simply "not found" here.
        const target = await env.DB.prepare(
          `SELECT m.id AS memberId, m.role AS role, u.email AS email
           FROM member m
           JOIN "user" u ON u.id = m."userId"
           WHERE m."organizationId" = ? AND lower(u.email) = ?
           LIMIT 1`,
        )
          .bind(identity.orgId, normalizedEmail)
          .first<{ memberId: string; role: string; email: string }>();

        if (target === null) {
          return {
            content: [
              {
                type: "text",
                text: `No member with email ${normalizedEmail} exists in this company. Nothing was removed.`,
              },
            ],
            structuredContent: {
              success: false,
              email: normalizedEmail,
              message: `No member with email ${normalizedEmail} exists in this company.`,
            },
          };
        }

        // Protect the company's last admin/owner from being locked out.
        if (target.role === "admin" || target.role === "owner") {
          const countRow = await env.DB.prepare(
            `SELECT count(*) AS cnt
             FROM member
             WHERE "organizationId" = ? AND role IN ('admin', 'owner')`,
          )
            .bind(identity.orgId)
            .first<{ cnt: number }>();

          if (Number(countRow?.cnt ?? 0) <= 1) {
            return {
              content: [
                {
                  type: "text",
                  text: `Cannot remove ${normalizedEmail}: they are the last admin of this company. Add another admin first. Nothing was removed.`,
                },
              ],
              structuredContent: {
                success: false,
                email: normalizedEmail,
                message: "Cannot remove the last admin of the company.",
              },
            };
          }
        }

        const result = await env.DB.prepare(
          'DELETE FROM member WHERE id = ? AND "organizationId" = ?',
        )
          .bind(target.memberId, identity.orgId)
          .run();

        if ((result.meta?.changes ?? 0) === 0) {
          return {
            content: [
              {
                type: "text",
                text: `No member with email ${normalizedEmail} exists in this company. Nothing was removed.`,
              },
            ],
            structuredContent: {
              success: false,
              email: normalizedEmail,
              message: `No member with email ${normalizedEmail} exists in this company.`,
            },
          };
        }

        return {
          content: [
            {
              type: "text",
              text: `Removed ${target.email} from the company. Their next tool call will be refused.`,
            },
          ],
          structuredContent: {
            success: true,
            email: target.email,
            message: `Removed ${target.email} from the company.`,
          },
        };
      } catch (error) {
        console.error("remove_member failed", errorName(error));
        return toolError(
          "Could not remove the member right now. Try again.",
        );
      }
    },
  );

  // ---------------------------------------------------------------------------
  // update_member_role (admin only)
  // ---------------------------------------------------------------------------

  const updateMemberRoleInput = z
    .object({
      email: z
        .string()
        .trim()
        .email()
        .describe("Email address of the member whose role is being updated."),
      role: z
        .enum(["member", "admin"])
        .describe("New role for the member: member or admin."),
    })
    .strict();

  const updateMemberRoleOutput = z.object({
    success: z.boolean(),
    email: z.string(),
    role: z.string(),
    message: z.string(),
  });

  server.registerTool(
    "update_member_role",
    {
      title: "Update a member's role",
      description:
        "Change a member's role between member and admin by email. Admin only. The company comes from the verified token; never pass a company ID or user ID. The last admin of a company cannot be demoted.",
      inputSchema: updateMemberRoleInput,
      outputSchema: updateMemberRoleOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ email, role }) => {
      if (identity === null) return missingIdentity();

      const denial = adminGuard(identity);
      if (denial !== null) return denial;

      const normalizedEmail = email.trim().toLowerCase();

      try {
        const target = await env.DB.prepare(
          `SELECT m.id AS memberId, m.role AS role, u.email AS email
           FROM member m
           JOIN "user" u ON u.id = m."userId"
           WHERE m."organizationId" = ? AND lower(u.email) = ?
           LIMIT 1`,
        )
          .bind(identity.orgId, normalizedEmail)
          .first<{ memberId: string; role: string; email: string }>();

        if (target === null) {
          return {
            content: [
              {
                type: "text",
                text: `No member with email ${normalizedEmail} exists in this company. Nothing was changed.`,
              },
            ],
            structuredContent: {
              success: false,
              email: normalizedEmail,
              role,
              message: `No member with email ${normalizedEmail} exists in this company.`,
            },
          };
        }

        // The owner role is managed outside this tool; never demote an owner.
        if (target.role === "owner") {
          return {
            content: [
              {
                type: "text",
                text: `The company owner's role cannot be changed with this tool. Nothing was changed.`,
              },
            ],
            structuredContent: {
              success: false,
              email: target.email,
              role: target.role,
              message: "The company owner's role cannot be changed with this tool.",
            },
          };
        }

        if (target.role === role) {
          return {
            content: [
              {
                type: "text",
                text: `${target.email} already has the role "${role}". Nothing was changed.`,
              },
            ],
            structuredContent: {
              success: true,
              email: target.email,
              role,
              message: `${target.email} already has the role "${role}".`,
            },
          };
        }

        // Do not leave the company without an admin or owner.
        if (target.role === "admin" && role === "member") {
          const countRow = await env.DB.prepare(
            `SELECT count(*) AS cnt
             FROM member
             WHERE "organizationId" = ? AND role IN ('admin', 'owner')`,
          )
            .bind(identity.orgId)
            .first<{ cnt: number }>();

          if (Number(countRow?.cnt ?? 0) <= 1) {
            return {
              content: [
                {
                  type: "text",
                  text: `Cannot demote ${target.email}: they are the last admin of this company. Promote another admin first. Nothing was changed.`,
                },
              ],
              structuredContent: {
                success: false,
                email: target.email,
                role,
                message: "Cannot demote the last admin of the company.",
              },
            };
          }
        }

        // D1 has no updatedAt column on member (Better Auth's schema only has
        // createdAt), so update role only. The row is scoped to this company.
        const result = await env.DB.prepare(
          'UPDATE member SET role = ? WHERE id = ? AND "organizationId" = ?',
        )
          .bind(role, target.memberId, identity.orgId)
          .run();

        if ((result.meta?.changes ?? 0) === 0) {
          return {
            content: [
              {
                type: "text",
                text: `No member with email ${normalizedEmail} exists in this company. Nothing was changed.`,
              },
            ],
            structuredContent: {
              success: false,
              email: normalizedEmail,
              role,
              message: `No member with email ${normalizedEmail} exists in this company.`,
            },
          };
        }

        return {
          content: [
            {
              type: "text",
              text: `${target.email} is now "${role}".`,
            },
          ],
          structuredContent: {
            success: true,
            email: target.email,
            role,
            message: `${target.email} is now "${role}".`,
          },
        };
      } catch (error) {
        console.error("update_member_role failed", errorName(error));
        return toolError(
          "Could not update the member's role right now. Try again.",
        );
      }
    },
  );
}

/**
 * One handler for the Worker's lifetime. It builds a fresh McpServer per
 * request, and the factory's `await` is where the caller's role is re-read:
 * a token issued yesterday must not still act like an admin after a demotion.
 */
export const mcpHandler = createMcpHandler(
  async (ctx) => {
    const userId = authInfoExtra(ctx.authInfo, "userId");
    const orgId = authInfoExtra(ctx.authInfo, "orgId");

    // Resolve the tenant context once per request: membership and role are
    // re-read from D1 so removal or demotion takes effect on the next call.
    const tenant = await resolveTenantContext(userId, orgId);
    const identity: Identity | null =
      tenant === null
        ? null
        : { userId: tenant.userId, orgId: tenant.orgId, role: tenant.role };

    // A token minted without its company and a token for a removed member give
    // the client the same 401, so log which claim was missing. Only presence is
    // recorded, never the IDs themselves.
    if (identity === null) {
      console.warn("MCP caller has no usable identity", {
        hasUserId: typeof userId === "string" && userId.length > 0,
        hasOrgId: typeof orgId === "string" && orgId.length > 0,
      });
    }

    return createServer(identity, tenant);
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

/** Safe log label for a failure: never includes keys, tokens or row values. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown_error";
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

    if (url.pathname === "/choose-company") {
      if (request.method === "POST") {
        return handleChooseCompany(request, origin);
      }
      return methodNotAllowed("POST");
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

  // A person in several companies chooses which one this connection acts for.
  // The choice sets the session's active company, which the token copies into
  // its org_id claim; no tool can switch it afterwards.
  try {
    const memberships = await listMemberships(user.id);
    if (memberships.length > 1) {
      const activeId = await readActiveOrganizationId(
        auth,
        new Headers({ cookie: request.headers.get("cookie") ?? "", origin }),
      );
      return renderChooseCompanyPage({
        oauthQuery,
        userEmail: user.email,
        companies: memberships,
        activeId,
      });
    }
  } catch (error) {
    console.error("company list failed", error);
    return renderSignInPage({
      oauthQuery,
      email: user.email,
      error: "Could not load your companies. Try again.",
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

  const cookieHeader = cookieHeaderFrom(outcome.setCookies);
  try {
    await ensurePersonalCompany(
      auth,
      origin,
      outcome.user,
      cookieHeader,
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

  // If the account belongs to several companies, let the person pick the one
  // this MCP connection will work in before the consent page is shown.
  try {
    const memberships = await listMemberships(outcome.user.id);
    if (memberships.length > 1) {
      const activeId = await readActiveOrganizationId(
        auth,
        new Headers({ cookie: cookieHeader, origin }),
      );
      return renderChooseCompanyPage({
        oauthQuery,
        userEmail: outcome.user.email,
        companies: memberships,
        activeId,
        setCookies: outcome.setCookies,
      });
    }
  } catch (error) {
    console.error("company list after sign in failed", error);
    return renderSignInPage({
      oauthQuery,
      email,
      error: "You are signed in, but your companies could not be loaded. Try again.",
    });
  }

  const target =
    oauthQuery.length === 0
      ? new URL("/", origin).toString()
      : authorizeUrl(origin, oauthQuery);

  return redirectWithCookies(target, outcome.setCookies);
}

/**
 * Sets the session's active company after the person picks one, then resumes
 * the OAuth authorization request. The chosen company must be one of the
 * user's own memberships; the picker is not a way to switch to another tenant.
 */
async function handleChooseCompany(
  request: Request,
  origin: string,
): Promise<Response> {
  if (!isSameOrigin(request, origin)) return forbidden(request, origin);

  const form = await readForm(request);
  if (form === null) {
    return renderMessagePage(
      "Could not choose a company",
      "Send the company form from the sign-in page.",
    );
  }

  const oauthQuery = formString(form, "oauth_query") ?? "";
  const organizationId = formString(form, "organization_id") ?? "";
  const auth = getAuth(origin);
  const user = await readSignedInUser(auth, request.headers);
  if (user === null) {
    return redirect(
      oauthQuery.length === 0
        ? `${origin}/sign-in`
        : `${origin}/sign-in?${oauthQuery}`,
    );
  }

  try {
    const memberships = await listMemberships(user.id);
    if (
      organizationId.length === 0 ||
      !memberships.some((company) => company.id === organizationId)
    ) {
      return renderChooseCompanyPage({
        oauthQuery,
        userEmail: user.email,
        companies: memberships,
        activeId: null,
        error: "Choose a company you belong to.",
      });
    }

    await setActiveCompany(auth, request.headers, organizationId);
  } catch (error) {
    console.error("choosing a company failed", error);
    return renderMessagePage(
      "Could not choose a company",
      "Your company could not be selected. Try the connector again.",
    );
  }

  const target =
    oauthQuery.length === 0
      ? new URL("/", origin).toString()
      : authorizeUrl(origin, oauthQuery);
  return redirect(target);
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

  // Approving here mints the access token, and the token copies the session's
  // active company into `org_id`. A session that arrived from an earlier step's
  // Worker has none, so it is repaired before the approval page is shown.
  let memberships: Awaited<ReturnType<typeof listMemberships>> = [];
  let activeId: string | null = null;
  try {
    await ensurePersonalCompany(
      auth,
      origin,
      user,
      request.headers.get("cookie") ?? "",
    );
    memberships = await listMemberships(user.id);
    activeId = await readActiveOrganizationId(
      auth,
      new Headers({ cookie: request.headers.get("cookie") ?? "", origin }),
    );
  } catch (error) {
    console.error("company check before consent failed", error);
    return renderMessagePage(
      "Could not prepare your company",
      "Your sign-in is valid but its company could not be loaded. Try the connector again.",
    );
  }

  const activeCompany =
    memberships.find((company) => company.id === activeId) ?? memberships[0];

  return renderConsentPage({
    oauthQuery,
    userEmail: user.email,
    clientId: url.searchParams.get("client_id") ?? "",
    scopes: (url.searchParams.get("scope") ?? "").split(" ").filter(Boolean),
    companies: memberships,
    activeOrgId: activeId ?? activeCompany?.id ?? null,
    companyName: activeCompany?.name,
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
    const auth = getAuth(origin);

    // Same repair as the approval page: the token is minted a few lines below,
    // so the active company has to be right before `oauth2Consent` runs.
    const user = await readSignedInUser(auth, request.headers);
    if (user === null) {
      return redirect(`${origin}/sign-in?${oauthQuery}`);
    }
    await ensurePersonalCompany(
      auth,
      origin,
      user,
      request.headers.get("cookie") ?? "",
    );

    // If the consent page showed a company picker, the chosen company must be
    // one of the user's memberships. It becomes the session's active company
    // before the token is minted, so the token's org_id names that company.
    const chosenOrgId = formString(form, "organization_id");
    if (accept && chosenOrgId !== null && chosenOrgId.length > 0) {
      const memberships = await listMemberships(user.id);
      if (!memberships.some((company) => company.id === chosenOrgId)) {
        return renderMessagePage(
          "Could not finish sign-in",
          "Choose a company you belong to, then try again.",
        );
      }
      await setActiveCompany(auth, request.headers, chosenOrgId);
    }

    const result = await auth.api.oauth2Consent({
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

/** A Better Auth error carries its code and description on `body`, not in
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

/** Browsers send Origin on form posts. This stops another site from signing a
 * visitor in with the attacker's account (login CSRF). Non-browser callers
 * that omit Origin are still allowed, since they cannot carry a browser cookie.
 * A literal `null` is refused: that is what a sandboxed or no-referrer page
 * sends, so it means "some other document", never this one.
 */
function isSameOrigin(request: Request, origin: string): boolean {
  const requestOrigin = request.headers.get("origin");
  return requestOrigin === null || requestOrigin === origin;
}

/** Refuse the post, and say which Origin arrived. A bare "Forbidden" hides the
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