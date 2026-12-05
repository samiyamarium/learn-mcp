# Bad design vs. good design: one tool, two outcomes

The bad tool lives in [`src/bad-tools.ts`](src/bad-tools.ts) and is **not**
registered by the server. The good tool is `create_note` in
[`src/index.ts`](src/index.ts).

| | Bad: `add` | Good: `create_note` |
| --- | --- | --- |
| **Name** | `add` — add what, where? | `create_note` — the verb and the object |
| **Description** | none | says when to use it, what it needs, and when not to use it (updates) |
| **Input schema** | `{ d: any, x?: string }` | required `title` (1–120) and `body` (1–5000), optional bounded `customer`, all described |
| **Failure point** | inside the handler, after a bad call | at validation, before the handler runs |
| **Output** | none | `outputSchema` plus `structuredContent.note` and a short text summary |
| **Annotations** | none | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false` |
| **Errors** | `failed: {...}` | says what went wrong and what to do next, e.g. call `list_notes` |
| **Ambiguity** | could be "add a note", "add a customer", "add a line item" | only one reasonable reading |

## Why the good version is called correctly more often

1. **The name narrows the choice.** With four tools (`list_notes`, `get_note`,
   `create_note`, `delete_note`), `create_note` shares a vocabulary with the
   user's request ("save this note") and cannot be confused with reading or
   deleting. `add` shares no vocabulary and could mean any of the four.
2. **The description supplies the intent the name cannot carry.** It states the
   trigger ("the user asks to save, log, or record something about a customer"),
   the required inputs, and the boundary ("do not use this to update an existing
   note"). The model does not have to infer any of that.
3. **The schema makes the wrong call impossible.** `title` and `body` are
   required and bounded, so an empty or 10,000-character note is rejected with
   a specific message. `z.any()` accepts a malformed call and defers the failure
   to runtime, when the user is already watching.
4. **Structured output makes the result usable.** The model gets the new id and
   the stored fields as JSON, so a follow-up `get_note` or `delete_note` can use
   the exact id instead of guessing it.
5. **Annotations let the host protect the user.** A non-read-only tool with
   `destructiveHint: false` tells the host this write is additive. `delete_note`
   sets `destructiveHint: true`, so the host can ask for confirmation before it
   runs. The bad tool has no hints, so the host cannot tell either case apart.
6. **Recoverable errors keep the conversation alive.** `create_note` returns
   `isError: true` with an instruction ("try again", "do not claim it was
   saved"), so the model can retry or explain. A thrown `failed: {...}` gives it
   nothing to act on.

The practical test is the one in the step: ask for a note to be saved and check
that the model picks `create_note`, fills `title`, `body` and `customer`, and
uses the returned id in a follow-up. The bad tool fails that test at the name.
