/**
 * Secrets are not part of `wrangler.jsonc`, so Wrangler's generated
 * `worker-configuration.d.ts` cannot know about them. Declare them here so
 * `env.BETTER_AUTH_SECRET` is typed. Set the value locally in `.dev.vars` and
 * in production with `wrangler secret put BETTER_AUTH_SECRET`.
 */
declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
  }
}
