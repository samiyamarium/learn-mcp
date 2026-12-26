import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The data matrix runs the real tool handlers and the real forTenant() helper
// against the step-06-dev Neon branch as the least-privilege connector role.
// It runs in Node (not the Workers test runtime) so it can use real pg; the
// only substitution is `cloudflare:workers`, aliased to a stub whose HYPERDRIVE
// binding points at DATABASE_URL_CONNECTOR from .dev.vars.
//
// Run it with `npm run test:matrix`, which loads .dev.vars first.
if (!process.env.DATABASE_URL_CONNECTOR) {
  throw new Error(
    "The data matrix needs DATABASE_URL_CONNECTOR (the connector role on the " +
      "step-06-dev branch). Put it in .dev.vars as shown in .dev.vars.example " +
      "and run `npm run test:matrix`.",
  );
}

export default defineConfig({
  resolve: {
    alias: {
      "cloudflare:workers": fileURLToPath(
        new URL("./test/support/cloudflare-workers-stub.ts", import.meta.url).toString(),
      ),
    },
  },
  test: {
    environment: "node",
    include: ["test/data-matrix.test.ts"],
    // The matrix writes and removes its own two companies' rows, so run the
    // checks in order in one process.
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
