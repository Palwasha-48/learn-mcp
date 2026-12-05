import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

const noteSummarySchema = z.object({
  id: z.string().uuid().describe("The note's unique ID."),
  title: z.string().describe("The note's title."),
  createdAt: z.string().describe("ISO 8601 timestamp when the note was created."),
});

const noteSchema = noteSummarySchema.extend({
  body: z.string().describe("The note's full text."),
});

type Note = z.infer<typeof noteSchema>;

const listNotesOutputSchema = z.object({
  count: z.number().int().nonnegative().describe("Number of notes returned."),
  notes: z.array(noteSummarySchema).describe("Note summaries, newest first."),
});

const getNoteOutputSchema = z.object({
  note: noteSchema.nullable().describe("The requested note, or null when it does not exist."),
});

const createNoteOutputSchema = z.object({
  note: noteSchema.describe("The note that was created."),
});

const deleteNoteOutputSchema = z.object({
  id: z.string().uuid().describe("ID of the note targeted by the delete request."),
  deleted: z
    .boolean()
    .describe("True when the note existed and was deleted; false when it was not found."),
});

const NOTE_PREFIX = "note:";

function noteKey(id: string): string {
  return `${NOTE_PREFIX}${id}`;
}

function structuredResult(text: string, structuredContent: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent,
  };
}

function errorResult(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    isError: true,
  };
}

async function listAllNoteKeys(notes: KVNamespace): Promise<string[]> {
  const names: string[] = [];
  let cursor: string | undefined;

  do {
    const page = await notes.list({ prefix: NOTE_PREFIX, cursor });
    names.push(...page.keys.map((key) => key.name));

    if (page.list_complete) {
      break;
    }

    // An incomplete page must carry a cursor. Fail loudly rather than
    // returning a partial list if KV ever omits it.
    const nextCursor: string | undefined = page.cursor;
    if (!nextCursor) {
      throw new Error("KV list returned an incomplete page without a cursor.");
    }

    cursor = nextCursor;
  } while (true);

  return names;
}

function createStockroomServer(notes: KVNamespace): McpServer {
  const server = new McpServer({
    name: "stockroom-step-02",
    version: "1.0.0",
  });

  server.registerTool(
    "list_notes",
    {
      description:
        "List all saved notes. Returns each note's ID, title, and creation time. Use this when the user wants to see which notes exist or needs a note ID to read or delete.",
      inputSchema: z.object({}),
      outputSchema: listNotesOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async () => {
      const keys = await listAllNoteKeys(notes);

      if (keys.length === 0) {
        return structuredResult("No notes found.", { count: 0, notes: [] });
      }

      const savedNotes = (
        await Promise.all(keys.map((key) => notes.get<Note>(key, "json")))
      ).filter((note): note is Note => note !== null);

      savedNotes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

      const summaries = savedNotes.map(({ id, title, createdAt }) => ({ id, title, createdAt }));

      return structuredResult(
        summaries.map((note) => `- ${note.id} | ${note.title} | ${note.createdAt}`).join("\n"),
        { count: summaries.length, notes: summaries },
      );
    },
  );

  server.registerTool(
    "get_note",
    {
      description:
        "Get a saved note by ID. Returns the note's title, body, and creation time. Use this after list_notes when the user wants to read a specific note.",
      inputSchema: z.object({
        id: z
          .string()
          .uuid("ID must be a valid UUID returned by list_notes or create_note.")
          .describe("The note ID returned by list_notes or create_note."),
      }),
      outputSchema: getNoteOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const note = await notes.get<Note>(noteKey(id), "json");

      if (note === null) {
        return errorResult(
          `Note ${id} was not found. Call list_notes to get a valid note ID, then try again.`,
        );
      }

      return structuredResult(
        `Retrieved note: ${note.title} (ID: ${note.id}).\n\n${note.body}`,
        { note },
      );
    },
  );

  server.registerTool(
    "create_note",
    {
      description:
        "Create a saved note with a title and body. Returns the new note's ID, title, body, and creation time. Use this when the user wants to save a note about a customer, call, or follow-up.",
      inputSchema: z.object({
        title: z
          .string()
          .trim()
          .min(1, "Title must not be empty.")
          .max(120, "Title must be 120 characters or fewer.")
          .describe("A short title that identifies the note."),
        body: z
          .string()
          .trim()
          .min(1, "Body must not be empty.")
          .max(5_000, "Body must be 5,000 characters or fewer.")
          .describe("The note text, including any details the user wants to remember."),
      }),
      outputSchema: createNoteOutputSchema,
    },
    async ({ title, body }) => {
      const note: Note = {
        id: crypto.randomUUID(),
        title,
        body,
        createdAt: new Date().toISOString(),
      };

      await notes.put(noteKey(note.id), JSON.stringify(note));

      return structuredResult(`Created note: ${note.title} (ID: ${note.id}).`, { note });
    },
  );

  server.registerTool(
    "delete_note",
    {
      description:
        "Delete a saved note by ID. Returns a confirmation with the deleted note's ID. Use this when the user asks to remove a note.",
      inputSchema: z.object({
        id: z
          .string()
          .uuid("ID must be a valid UUID returned by list_notes or create_note.")
          .describe("The note ID returned by list_notes or create_note."),
      }),
      outputSchema: deleteNoteOutputSchema,
      annotations: { destructiveHint: true },
    },
    async ({ id }) => {
      const key = noteKey(id);
      const existing = await notes.get<Note>(key, "json");

      if (existing === null) {
        return errorResult(
          `Note ${id} was not found. Call list_notes to get a valid note ID, then try again.`,
        );
      }

      await notes.delete(key);

      return structuredResult(`Deleted note: ${existing.title} (ID: ${id}).`, { id, deleted: true });
    },
  );

  return server;
}

const handler = createMcpHandler(() => createStockroomServer(env.NOTES), {
  route: "/mcp",
  responseMode: "json",
});

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
