import { env, exports } from "cloudflare:workers";
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";
const MCP_URL = new URL("https://example.com/mcp");

async function connectClient(): Promise<{ client: Client; close: () => Promise<void> }> {
  const client = new Client(
    { name: "step-01-stateless-test", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: PROTOCOL_VERSION } } },
  );

  const transport = new StreamableHTTPClientTransport(MCP_URL, {
    fetch: (url, init) => {
      const request =
        url instanceof Request
          ? new Request(url, init)
          : new Request(typeof url === "string" ? url : url.toString(), init);
      return exports.default.fetch(request, env as unknown as Env);
    },
  });

  await client.connect(transport);

  return {
    client,
    close: async () => {
      await client.close();
      await transport.close();
    },
  };
}

function textFromResult(result: unknown): string {
  if (typeof result !== "object" || result === null || !("content" in result)) {
    throw new Error("Tool result missing content.");
  }

  const content = (result as { content: unknown }).content;
  if (!Array.isArray(content)) {
    throw new Error("Tool result content is not an array.");
  }

  return content
    .filter(
      (item): item is { type: "text"; text: string } =>
        typeof item === "object" &&
        item !== null &&
        "type" in item &&
        item.type === "text" &&
        "text" in item &&
        typeof item.text === "string",
    )
    .map((item) => item.text)
    .join("\n");
}

describe("Stockroom Step 01 MCP server", () => {
  it("lists both tools", async () => {
    const { client, close } = await connectClient();

    try {
      const result = await client.listTools();
      const names = result.tools.map((tool) => tool.name).sort();
      expect(names).toEqual(["get_time", "greet"]);
    } finally {
      await close();
    }
  });

  it("handles 20 concurrent greet calls without leaking state between requests", async () => {
    const names = Array.from({ length: 20 }, (_, index) => `Stockroom-Person-${String(index + 1).padStart(2, "0")}`);

    const results = await Promise.all(
      names.map(async (name) => {
        const { client, close } = await connectClient();

        try {
          const result = await client.callTool({
            name: "greet",
            arguments: { name },
          });

          return { name, text: textFromResult(result) };
        } finally {
          await close();
        }
      }),
    );

    for (const { name, text } of results) {
      expect(text).toContain(name);
    }

    // Each response should belong to its own request: no other person's name should appear.
    for (const { name, text } of results) {
      for (const otherName of names) {
        if (otherName !== name) {
          expect(text).not.toContain(otherName);
        }
      }
    }
  });
});
