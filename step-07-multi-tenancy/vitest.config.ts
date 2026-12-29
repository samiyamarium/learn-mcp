import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Unit tests never reach a real database. The HYPERDRIVE binding still needs a
// syntactically valid local connection string for the Workers test runtime, so
// point it at a closed local port; `pg` is replaced by a stub (below) that
// fails fast if a tool tries to connect. The live data matrix has its own
// config (vitest.matrix.config.ts) and runs in Node with the real pg driver.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
  "postgresql://test:test@127.0.0.1:5432/test";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_DEDICATED ??=
  "postgresql://test:test@127.0.0.1:5432/test";

// The migrations are read here, in Node, and handed to the Workers test runtime
// as a binding. The runtime itself cannot read the filesystem.
const migrations = await readD1Migrations("./migrations");

export default defineConfig({
  resolve: {
    alias: {
      pg: fileURLToPath(new URL("./test/support/pg-stub.ts", import.meta.url).toString()),
    },
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // Tests never mint real tokens, but Better Auth still needs a secret
          // to build its instance. This value exists only inside the test run.
          BETTER_AUTH_SECRET: "test-only-secret-at-least-32-characters",
          TEST_MIGRATIONS: migrations,
        },
      },
    }),
  ],
  test: {
    setupFiles: ["./test/apply-migrations.ts"],
    // The data matrix needs a live Neon branch; `npm run test:matrix` runs it.
    exclude: ["**/node_modules/**", "**/dist/**", "**/data-matrix.test.ts"],
  },
});
