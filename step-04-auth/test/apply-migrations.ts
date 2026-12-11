import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";

const testEnv = env as Cloudflare.Env & { TEST_MIGRATIONS: D1Migration[] };

// Each test file gets its own isolated copy of the database. Applying the real
// migrations here means the tests exercise the same tables the deployed Worker
// uses, not a hand-written stand-in.
await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
