/**
 * Unit-test stand-in for the `pg` package.
 *
 * The Workers unit-test runtime cannot load node-postgres (it is CommonJS and
 * pulls in Node networking modules), and these tests never talk to Neon: they
 * cover tool schemas, validation, auth and D1. The real database is exercised
 * by the data matrix (`npm run test:matrix`), which runs in Node with real pg.
 * This stub lets src/db.ts load and fail fast if a tool tries the database.
 */
export interface QueryResultRow {
  [column: string]: unknown;
}

const UNAVAILABLE = "database is not available in unit tests";

export class Client {
  constructor(_config: { connectionString?: string }) {}

  async connect(): Promise<void> {
    throw new Error(UNAVAILABLE);
  }

  async query(): Promise<never> {
    throw new Error(UNAVAILABLE);
  }

  async end(): Promise<void> {}
}
