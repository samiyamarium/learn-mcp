/**
 * Environment types are generated, not hand-written: `wrangler types` reads
 * wrangler.jsonc and .dev.vars and writes worker-configuration.d.ts
 * (`npm run typecheck` runs it before tsc).
 *
 *  - HYPERDRIVE comes from the Hyperdrive binding in wrangler.jsonc.
 *  - BETTER_AUTH_SECRET comes from .dev.vars locally and from
 *    `wrangler secret put BETTER_AUTH_SECRET` in production.
 *
 * The sales database is never reached through a DATABASE_URL secret any more:
 * the Worker only uses the HYPERDRIVE binding, whose origin is the
 * least-privilege connector role (see wrangler.jsonc).
 */
export {};
