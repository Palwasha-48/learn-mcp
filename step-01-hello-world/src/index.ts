import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

function createStockroomServer(): McpServer {
  const server = new McpServer({
    name: "stockroom-step-01",
    version: "1.0.0",
  });

  server.registerTool(
    "greet",
    {
      description:
        "Return a friendly greeting for a person by name. Use this when the user asks to greet someone or wants a simple hello.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1, "Name must not be empty.")
          .max(80, "Name must be 80 characters or fewer.")
          .describe("The name of the person to greet."),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
      },
    },
    async ({ name }) => ({
      content: [{ type: "text", text: `Hello, ${name}! Welcome to Stockroom.` }],
    }),
  );

  server.registerTool(
    "get_time",
    {
      description:
        "Return the current time. Use this when the user asks for the current time, optionally in a specific IANA timezone such as UTC or America/New_York.",
      inputSchema: z.object({
        timezone: z
          .string()
          .min(1, "Timezone must not be empty.")
          .describe(
            "Optional IANA timezone name, for example UTC, Europe/London, or Asia/Karachi. Defaults to UTC.",
          )
          .optional(),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
      },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";

      try {
        const formatted = new Intl.DateTimeFormat("en-US", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(new Date());

        return {
          content: [{ type: "text", text: `Current time in ${zone}: ${formatted}` }],
        };
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                `Invalid timezone "${zone}". Use an IANA timezone name such as ` +
                "UTC, Europe/London, or America/Los_Angeles.",
            },
          ],
        };
      }
    },
  );

  return server;
}

const handler = createMcpHandler(createStockroomServer, {
  route: "/mcp",
  responseMode: "json",
});

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
