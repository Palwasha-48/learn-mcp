https://learn-mcp-step-03.palwasheyqureshi.workers.dev/mcp

# Step 03 Notes: Resources and Prompts

## What was built

- Each saved note is published as a resource at `note://{id}`. `resources/list` returns the saved notes, newest first, and `resources/read` returns the note body as `text/plain`.
- Creating or deleting a note sends a resource list-changed notification through the handler's `notify.resourcesChanged()` controls.
- One prompt, `summarize_notes`, with an optional `tag` argument.

The four notes tools from Step 02 are unchanged.

## Why the resource notification only reaches open subscriptions

The list-changed notification goes through the handler's in-process subscription bus. It reaches only a client that has an open `subscriptions/listen` stream on the same Worker instance. A client that is not listening, or that is served by a different instance, does not see the notification.

That is fine for this step because `resources/list` always reads the notes fresh from KV, so the next request still returns the correct list. A system that needed push updates across many instances would need a shared event source, which is beyond this step.

## Why MCP prompts are rarely used today

Prompts are the user-controlled primitive: the host has to surface them, usually as a slash command or menu item, and the person chooses one. That makes them useful for a short, repeatable request, but it also limits them:

- Client support is uneven. Each host decides whether and where to show prompts, so the same server can look different in claude.ai, Claude Desktop and ChatGPT.
- A prompt is a message template. It cannot run code, read a database or load files by itself; it only hands text (or attached resources) to the model.
- Most reusable procedures now work better as a skill, and one-off data access works better as a tool, so prompts are rarely the main feature of a server.

Prompts remain in the MCP specification and are not deprecated. `summarize_notes` is a reasonable prompt because it is a user-chosen, side-effect-free request that starts a short task.

## The tag argument

Notes do not have a tag field; a note is only `id`, `title`, `body` and `createdAt`. So `tag` is not a stored label. The prompt treats it as a topic filter over the note title and body, and tells the model to say so when no note matches instead of widening the filter. A blank tag means "all notes", not "no notes".

If Stockroom later needs real tags, that is a change to the note schema and tools, not just to the prompt.

## How a skill served over MCP (Step 10) differs

Skills over MCP (`io.modelcontextprotocol/skills`) is a separate MCP extension, not a standard resource type and not part of the core protocol. It adds `skills/list` and `skills/get`, and skill files are read through `resources/read`. A server declares both the `resources` capability and the skills extension. A client must implement the Skills over MCP extension to discover, approve and load skills; a client that can read ordinary resources does not automatically support skills.

The extension is in beta. The Step 10 README notes public beta support in Claude and Claude Code, partial support in ChatGPT, and points to the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) for the current status.

| | MCP prompt | Skill over MCP |
| --- | --- | --- |
| Who picks it | The user, from a host prompt menu or slash command. | The host decides how skills are exposed. The model can select one from its name and description, or the user can select it explicitly. |
| When it loads | When the user invokes it; the whole message template arrives at once. | After discovery, on demand when it is relevant (progressive disclosure). Reading `SKILL.md` through `resources/read` does not activate it; the host routes the read through its skill-loading path, verifies the content and may ask the user to approve it first. |
| What it carries | A message template with string arguments. | A skill directory with `SKILL.md` and optional supporting files. |
| Client support | The host must choose to expose prompts; support and UI vary. | The client must support the Skills over MCP extension, which is still rolling out. |

A skill is therefore better for reusable know-how: it can carry a procedure and supporting files, load only when needed, and be updated on the server. A prompt remains the simpler choice for a short, explicit action such as "summarize my notes".

## Why summarize_notes is a prompt

The user chooses when to summarize, the operation has no side effects, and the result is a message that starts a task rather than a piece of data to attach. The prompt does not embed note contents: it tells the model to retrieve real notes with the tools (or use attached resources) and cite only what it actually saw.

## Feature-by-feature: tool, resource or prompt?

The split follows who controls each primitive: the model chooses tools, the host or user chooses resources, and the user chooses prompts.

| Feature | Primitive | Who chooses it | Why |
| --- | --- | --- | --- |
| `list_notes` | Tool | The model | The model needs to discover note IDs on demand. |
| `get_note` | Tool | The model | The model needs the full note, including its title, to read and cite it. |
| `create_note` | Tool | The model | It has parameters and writes data. |
| `delete_note` | Tool | The model | It has a destructive side effect. |
| `note://{id}` | Resource template | The host or user | It is addressable data that the app can attach to a conversation. |
| `summarize_notes` | Prompt | The user | It is a user-started, side-effect-free message template. |

### `list_notes` and `get_note` stay tools

Both are read-only tools, marked with `readOnlyHint`, and both are model-facing.

`list_notes` takes no arguments and returns `count` plus each note's `id`, `title` and `createdAt`, newest first. The model calls it when it needs to find out which notes exist or needs an ID before reading or deleting one. `get_note` takes that UUID, returns the full note in `structuredContent`, and gives a recoverable error that points back to `list_notes` when the ID is missing.

These overlap with `resources/list` and `resources/read`, but the control is different. A resource is read because the host or user chose to attach it; the model cannot call `resources/read` itself. If `list_notes` and `get_note` became resource-only, the model would lose the ability to look up a note while answering a question. Keeping both is intentional, not duplicate design: the tools serve the model, and the resource serves the user who wants to attach a note.

### `create_note` and `delete_note` stay tools

`create_note` validates a title and body, generates a UUID and timestamp, writes the note to KV, and notifies resource subscribers. It is a tool because it has parameters and a side effect. It is not a resource, which is read-only, and not a prompt, which only builds a message and does not save anything.

`delete_note` checks that the note exists, deletes it, notifies resource subscribers, and is marked `destructiveHint: true`. It is a tool for the same reason: it changes stored data. A destructive tool like this will get an elicitation confirmation in Step 16, but that is a safety layer around the tool, not a move to another primitive.

### `note://{id}` is a resource template

The template lists every saved note newest first through `resources/list`, and `resources/read` returns the note body as `text/plain`. A missing note throws `ResourceNotFoundError` (`-32602`) instead of returning empty contents.

This is a resource because each note is data with a stable URI, and the host or user decides whether to attach it to the conversation. That is exactly the case the resource primitive exists for: content that changes independently of the conversation and is chosen by the application rather than the model. It is not a tool because reading it does not perform an operation chosen by the model, and it is not a prompt because it is data, not instructions. The list-changed notification is part of the resource lifecycle, not a separate primitive.

### `summarize_notes` is a prompt

The prompt takes an optional `tag`, builds one user message, and tells the model to retrieve real notes with `list_notes` and `get_note` (or use attached `note://` resources), never invent content, and cite each note's title and ID. The tag is rendered as delimited untrusted data and is used only as a topic filter over titles and bodies.

It is a prompt because the user starts the task, it has no side effects, and it produces instructions rather than data. A tool would either duplicate the retrieval tools or require the server to call a model to write the summary. A resource is data to attach, not a procedure. The prompt does not fetch notes itself; the model does that work after the prompt starts the task.

## Should anything move?

No feature needs to move today.

- Moving `list_notes` or `get_note` to resources only would break model-driven lookup, because the model cannot call `resources/read`.
- Moving `note://{id}` to a tool would lose the user's ability to attach a note as context; the host would have no resource to list or read.
- Moving `summarize_notes` to a tool would hide a user choice behind model choice and either duplicate `get_note` or put summarization on the server.
- The one future move worth considering is `summarize_notes` to a Skill over MCP in Step 10. A skill is a better home for a reusable procedure because it loads on demand and can carry supporting files. That is a later extension, not a reason to change the Step 03 prompt now.
- `delete_note` should gain an elicitation confirmation in Step 16, but that is a security improvement to the tool, not a primitive change.

The current overlaps are deliberate: tools give the model on-demand access, resources give the user attachable context, and the prompt gives the user a repeatable starting point.

## Deployment and testing

- **Live endpoint:** https://learn-mcp-step-03.palwasheyqureshi.workers.dev/mcp
- **Deployment:** the Worker `learn-mcp-step-03` deployed successfully to Cloudflare Workers, and the `/mcp` endpoint above is live.
- **Local checks:** `npm run typecheck` passed and `npm test` passed 10 of 10 tests.
- **Claude (claude.ai, web):** connected to the live server and exposed the four notes tools. `create_note` succeeded and `get_note` was used as a substitute for reading a resource; not all four tools were tested there.
- **ChatGPT (custom MCP server):** connected to the live server and exposed the same four tools. `create_note`, `list_notes` and `get_note` were exercised there; `delete_note` was not verified.

### What the client tests covered

- **Claude (claude.ai, web):** `create_note` succeeded, and `get_note` was used as a substitute for resource reading. `list_notes` and `delete_note` were not tested.
- **ChatGPT:** `create_note`, `list_notes` and `get_note` were exercised. `delete_note` was not verified.
- **Not exposed by either client:** `resources/list` and `prompts/list`, so the `note://{id}` resources and the `summarize_notes` prompt were not exercised in Claude or ChatGPT.
- **Covered by the automated tests only:** listing and reading resources, the resource list-changed notification, and the `summarize_notes` prompt, including a tag that contains instruction-like text.

### MCP Inspector

MCP Inspector verification of resources and prompts is complete. Against the live `/mcp` endpoint, the Inspector confirmed:

- **`resources/list`:** returned the "Step 03 Test" note and its URI.
- **`resources/templates/list`:** returned the `note://{id}` template.
- **`resources/read`:** returned the note body, "Testing resources and prompts."
- **`prompts/list`:** returned `summarize_notes`.
- **`prompts/get` without a tag:** succeeded.
- **`prompts/get` with the tag `Step 03`:** succeeded, and the tag was handled as untrusted data.

### responseMode and mid-call notifications

Resource-list change notifications use `subscriptions/listen` SSE and are unaffected by `responseMode: "json"`; this server does not emit mid-call progress/logging notifications.

### Screenshots

Saved in this step's folder:

- `claude-1.png`, `claude-2.png`, `claude-3.png`
- `chatgpt-1.png`, `chatgpt-2.png`, `chatgpt-3.png`
- `resources.png`, `resource-template.png`, `prompts.png`

## Three-Line Reflection

- Resources and prompts are not lesser tools: the host or user controls them, and that control is what makes each primitive the right fit for a different kind of feature.
- A list-changed notification only reaches a client that is already listening, so `resources/list` reading fresh from KV is what keeps the data correct.
- Neither Claude nor ChatGPT showed resources or prompts in this step, which is why the automated tests and the pending Inspector check matter for those primitives.
