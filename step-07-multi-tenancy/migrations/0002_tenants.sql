-- 0002: the tenant directory (step 07).
--
-- One row per company that has chosen (or been given) a tenancy tier. A
-- company with no row is on the default shared tier and is routed to the
-- shared Hyperdrive binding (`HYPERDRIVE`) by src/db.ts.
--
--   org_id      the company's id, the same value as member.organizationId
--   tier        'shared'     = shared Neon database, row-level security (one
--                              Hyperdrive binding in front of it)
--               'enterprise' = its own Neon database reached through its own
--                              Hyperdrive binding
--   db_binding  the Worker binding name the tenant router connects to for this
--               company: HYPERDRIVE for shared, HYPERDRIVE_ENTERPRISE for
--               enterprise. The router only accepts the binding that matches
--               the tier, so a bad row fails closed instead of widening access.
--
-- Membership and roles stay in `member` (Better Auth's organization plugin).
-- This table only says where a company's business data lives; it never grants
-- access to anyone. A removed member loses access even if their company still
-- has a row here, because every request re-reads `member` first.

create table "tenants" (
  "org_id" text not null primary key references "organization" ("id") on delete cascade,
  "tier" text not null default 'shared' check ("tier" in ('shared', 'enterprise')),
  "db_binding" text not null default 'HYPERDRIVE' check ("db_binding" in ('HYPERDRIVE', 'HYPERDRIVE_ENTERPRISE')),
  -- Keep tier and binding in step: the shared tier can only use the shared
  -- binding, and the enterprise tier can only use its dedicated binding.
  check (
    ("tier" = 'shared' and "db_binding" = 'HYPERDRIVE')
    or ("tier" = 'enterprise' and "db_binding" = 'HYPERDRIVE_ENTERPRISE')
  )
);
