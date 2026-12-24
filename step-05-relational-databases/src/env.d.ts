/**
 * Secrets are not part of `wrangler.jsonc`, so Wrangler's generated
 * `worker-configuration.d.ts` cannot know about them. Declare them here so
 * `env.BETTER_AUTH_SECRET` and `env.DATABASE_URL` are typed. Set the values
 * locally in `.dev.vars` and in production with `wrangler secret put <NAME>`.
 */
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    /** The Neon Postgres connection string for the business database. */
    DATABASE_URL: string;
  }
}
