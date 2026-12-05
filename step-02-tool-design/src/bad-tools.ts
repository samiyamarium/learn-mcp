import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * DELIBERATELY BAD tool design, used only for the Step 02 comparison in
 * TOOL-DESIGN.md. This file is not imported by src/index.ts, so the tool is
 * never exposed by the server. Do not copy this pattern.
 *
 * Problems, in order of cost:
 *  1. The name `add` does not say what is added or where. The model cannot
 *     tell it apart from a list, read or delete request.
 *  2. There is no description, so the model only sees the name and schema.
 *  3. `d: z.any()` accepts anything: a string, a number, a nested object, the
 *     wrong note, or nothing useful. Nothing fails early.
 *  4. `x` is unexplained and optional, so the model has to guess its meaning.
 *  5. There is no output schema, no structured content and no annotations, so
 *     the host cannot validate the result or ask before a write.
 *  6. It throws opaque errors instead of telling the model how to recover.
 */
export function registerBadCreateNoteTool(server: McpServer): void {
  server.registerTool(
    "add",
    {
      inputSchema: z.object({
        d: z.any(),
        x: z.string().optional(),
      }),
    },
    async (args) => {
      throw new Error(`failed: ${JSON.stringify(args)}`);
    },
  );
}
