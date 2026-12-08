import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

type Note = {
  id: string;
  title: string;
  body: string;
  createdAt: string;
};

// Task 6 comparison only. This deliberately bad version of get_note has a
// vague name, a loose input schema, and no description. It is not imported
// or registered by src/index.ts, so the live notes toolset is unchanged.
export function registerBadNoteTool(server: McpServer, notes: KVNamespace): void {
  server.registerTool(
    "get",
    {
      inputSchema: z.object({
        id: z.string().optional(),
      }),
    },
    async ({ id }) => {
      if (id === undefined) {
        return {
          content: [{ type: "text" as const, text: "Missing ID." }],
          isError: true,
        };
      }

      const note = await notes.get<Note>(`note:${id}`, "json");

      if (note === null) {
        return {
          content: [{ type: "text" as const, text: "Not found." }],
          isError: true,
        };
      }

      return {
        content: [{ type: "text" as const, text: `${note.title}: ${note.body}` }],
      };
    },
  );
}
