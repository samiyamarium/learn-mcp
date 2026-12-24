import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The migrations are read here, in Node, and handed to the Workers test runtime
// as a binding. The runtime itself cannot read the filesystem.
const migrations = await readD1Migrations("./migrations");

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // Tests never mint real tokens, but Better Auth still needs a secret
          // to build its instance. This value exists only inside the test run.
          BETTER_AUTH_SECRET: "test-only-secret-at-least-32-characters",
          // The Workers test runtime has no Neon connection. An empty value
          // makes the sales tools take their clear "not configured" path, so
          // the tests never try to reach the network.
          DATABASE_URL: "",
          TEST_MIGRATIONS: migrations,
        },
      },
    }),
  ],
  test: {
    setupFiles: ["./test/apply-migrations.ts"],
  },
});
