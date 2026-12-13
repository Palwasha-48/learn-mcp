import { env } from "cloudflare:workers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import worker from "../src/index";

const PROTOCOL_VERSION = "2026-07-28";
const MCP_URL = new URL("https://example.com/mcp");

/** Connect a real MCP client to the Worker with an access token from the real OAuth flow. */
export async function connectClient(
  token: string,
): Promise<{ client: Client; close: () => Promise<void> }> {
  const client = new Client(
    { name: "step-05-sales-test", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: PROTOCOL_VERSION } } },
  );

  const transport = new StreamableHTTPClientTransport(MCP_URL, {
    authProvider: { token: async () => token },
    // Call the Worker's fetch directly so every request runs in this test's
    // execution context.
    fetch: (url, init) => {
      const request =
        url instanceof Request
          ? new Request(url, init)
          : new Request(typeof url === "string" ? url : url.toString(), init);
      return worker.fetch(request, env, {} as ExecutionContext);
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

export function textFromResult(result: unknown): string {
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

export function structuredFromResult(result: unknown): Record<string, unknown> {
  if (typeof result !== "object" || result === null || !("structuredContent" in result)) {
    throw new Error("Tool result missing structuredContent.");
  }

  const structuredContent = (result as { structuredContent: unknown }).structuredContent;
  if (
    typeof structuredContent !== "object" ||
    structuredContent === null ||
    Array.isArray(structuredContent)
  ) {
    throw new Error("Tool result structuredContent is not an object.");
  }

  return structuredContent as Record<string, unknown>;
}
