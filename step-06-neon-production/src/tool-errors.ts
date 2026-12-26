import type { CallToolResult } from "@modelcontextprotocol/server";

/** A recoverable tool error: the model should read it and try a different call. */
export function toolError(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

/**
 * The token was valid, but its company no longer has this person as a member.
 * The model should stop and tell the user instead of pretending the call worked.
 */
export function missingIdentity(): CallToolResult {
  return toolError(
    "Unauthorized (401): your sign-in no longer belongs to this company. Reconnect the server from your client, or ask a company admin to add you back. Nothing was read or changed.",
  );
}
