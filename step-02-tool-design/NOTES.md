https://learn-mcp-step-02.palwasheyqureshi.workers.dev/mcp

# Step 02 Notes: Tool Design

## What was built

This step refactors the Step 01 server into a small notes MCP toolset running on Cloudflare Workers and backed by Cloudflare Workers KV.

Tools:

- `list_notes`: Lists saved notes and returns each note's ID, title, and creation time. Read-only.
- `get_note`: Gets one saved note by ID and returns its title, body, and creation time. Read-only.
- `create_note`: Creates a note with a title and body, stores it in KV, and returns the saved note.
- `delete_note`: Deletes a note by ID and returns a clear confirmation. Destructive.

Implementation details:

- Notes are stored in a Workers KV namespace bound as `NOTES`, not in Worker memory. This matters because Cloudflare may run many copies of a Worker and memory does not persist reliably between requests.
- Each note is stored as JSON with `id`, `title`, `body`, and `createdAt`.
- All four tools return structured content alongside a short human-readable text summary.
- Output schemas are defined for all four tools so the result shape is explicit.
- Tool annotations are set: `list_notes` and `get_note` use `readOnlyHint: true`; `delete_note` uses `destructiveHint: true`.
- Error handling is recoverable: missing-note and invalid-input cases return clear `isError: true` messages that tell the model how to fix the call (for example, call `list_notes` for a valid ID, or provide a valid UUID).
- A deliberately bad tool example is included in `src/bad-tool-example.ts` for comparison. It is standalone and not registered in the live server.

## Deployment

- Deployment URL: `https://learn-mcp-step-02.palwasheyqureshi.workers.dev`
- MCP endpoint: `https://learn-mcp-step-02.palwasheyqureshi.workers.dev/mcp`
- Deployment target: Cloudflare Workers (deployed to my own Cloudflare account)
- Worker name: `learn-mcp-step-02`

## Testing and Verification

- Claude: all 4 tools passed.
- ChatGPT: all 4 tools passed.
- `get_note` returned the complete note body in both clients.

Screenshots:

- `claude1.png`
- `claude2.png`
- `claude3.png`
- `chatgpt1.png`
- `chatgpt2.png`
- `chatgpt3.png`
- `chatgpt4.png`

## Good vs bad tool design

`src/bad-tool-example.ts` is a deliberately bad counterpart to the existing `get_note` tool. It is not registered in the live server.

| | `get_note` (good) | `get` (bad) |
| --- | --- | --- |
| Name | States the action and the object: get a note. | A vague verb that could mean getting anything. |
| Schema | Requires `id` and requires it to be a UUID, so bad arguments fail early with a useful message. | Makes `id` optional and accepts any string, so bad arguments reach the tool and fail later. |
| Description | Explains what the tool returns and when to use it. | Missing, so the model gets no guidance about when to call it or what it returns. |
| Tool selection | The name, description and schema all point to reading a saved note, so the model can choose it confidently and pass a valid ID. | The model has to guess what `get` is for, and may skip it, choose it for an unrelated request, or call it without a usable ID. |

Practical example: if I ask, "Read the note about the Acme call," `get_note` clearly matches a saved-note lookup. `get` could be about any object or action, so the model has less reason to choose it and no schema guidance to supply the right argument.

## Key Concepts Learned

- Tool names, descriptions, and schemas act like prompts and guardrails that help the model choose the right tool and send valid arguments.
- Structured content and output schemas make tool results machine-readable, while short text keeps the response human-readable.
- Tool annotations (`readOnlyHint`, `destructiveHint`) give clients safety hints for confirmation and permission behavior.
- Recoverable errors are more useful than opaque failures because they tell the model what to do next.
- Stateless servers need external storage; Workers KV is a simple fit for small shared note data.

## Problems Faced and Solutions

- **Problem:** A Worker can run in many copies, so in-memory note storage would be unreliable after deployment.  
  **Solution:** Stored notes in Cloudflare Workers KV using a `NOTES` binding and stable `note:` keys.
- **Problem:** Missing or invalid inputs can cause confusing tool failures.  
  **Solution:** Used strict Zod input schemas and returned `isError: true` with actionable messages, including guidance to call `list_notes` or provide a valid UUID.
- **Problem:** The model needs both readable and machine-usable results.  
  **Solution:** Returned short text summaries plus `structuredContent`, and declared output schemas and annotations for each tool.

## Git Progress

- Step 02 work is in `step-02-tool-design/`.
- `NOTES.md` was updated to record the live endpoint, implementation, testing, and comparison.
- Commit, tag, and push are not claimed here; those should be reviewed and completed manually in GitHub Desktop.

## Three-Line Reflection

- Good MCP tools are easy for a model to pick because their names, descriptions, and schemas make intent obvious.
- Structured outputs and clear errors make tool results safer to use and easier to recover from.
- Keeping state in KV instead of memory is a small change that makes the server behave correctly in the cloud.

## Important Files

- `step-02-tool-design/src/index.ts` — Notes MCP server, tool definitions, KV storage, schemas, annotations, and error handling.
- `step-02-tool-design/src/bad-tool-example.ts` — Deliberately bad tool example used for comparison.
- `step-02-tool-design/test/stateless.test.ts` — Vitest coverage for tool metadata, note lifecycle, structured content, and error cases.
- `step-02-tool-design/wrangler.jsonc` — Worker config and `NOTES` KV binding.
- `step-02-tool-design/NOTES.md` — Step notes, deployment URL, testing record, and comparison.
- `step-02-tool-design/claude1.png`, `step-02-tool-design/claude2.png`, `step-02-tool-design/claude3.png` — Claude test screenshots.
- `step-02-tool-design/chatgpt1.png`, `step-02-tool-design/chatgpt2.png`, `step-02-tool-design/chatgpt3.png`, `step-02-tool-design/chatgpt4.png` — ChatGPT test screenshots.
