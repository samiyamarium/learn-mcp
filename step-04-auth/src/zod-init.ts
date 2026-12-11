/**
 * Make sure zod finishes initialising before the MCP SDK builds its schemas.
 *
 * `@modelcontextprotocol/*` imports zod through `zod/v4`, while `better-auth`
 * and this server import it through the package root (`zod`). Both paths reach
 * the same classic schema module, and the esbuild version Wrangler ships
 * (0.28.2) can leave out that module's initialiser when a package only uses
 * its hoisted helper functions. The MCP SDK then calls `z.lazy(...)` while
 * zod's `ZodLazy` class is still undefined, and the Worker fails to start with
 * "ZodLazy is not a constructor".
 *
 * Touching the namespace here, in a module imported first by `index.ts`,
 * forces esbuild to emit and run zod's initialiser before the SDK modules'
 * top-level code. The automated tests do not need this (Vite initialises
 * modules differently), which is why the problem only shows up in
 * `wrangler dev` and on deploy.
 *
 * Remove this file once a Wrangler/esbuild upgrade fixes the ordering.
 */
import * as zod from "zod/v4";

export const zodNamespace = zod;

// A real read of the namespace, so the import is not optimised away.
export const zodIsInitialised = Object.keys(zodNamespace).length > 0;
