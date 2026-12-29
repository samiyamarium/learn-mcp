/**
 * Stand-in for `cloudflare:workers` when the data matrix runs in Node.
 *
 * The real Worker gets `env` from its bindings. In the matrix, HYPERDRIVE is
 * pointed at the step-06-dev connector connection string from .dev.vars, so
 * src/db.ts (and every tool it serves) runs unchanged against the real
 * least-privilege role and the real row-level security policies.
 */
const connectorUrl = process.env.DATABASE_URL_CONNECTOR ?? "";

export const env = {
  HYPERDRIVE: { connectionString: connectorUrl },
  BETTER_AUTH_SECRET: "matrix-only-secret-not-used-for-auth",
};

/** Exposed for the matrix's raw-connection checks. */
export const MATRIX_CONNECTOR_URL = connectorUrl;
