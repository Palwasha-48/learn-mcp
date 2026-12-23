import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeEach, describe, expect, inject, it } from "vitest";
import { connectClient, structuredFromResult, textFromResult } from "./mcp-client";
import { clearAuthTables, mintAccessToken, type MintedToken } from "./support";

/**
 * The MCP surface that does not need Neon: which tools exist, their
 * annotations, input validation and the admin-only members tool. The sales
 * tools' answers are tested against Neon in sales-tools.test.ts.
 */

const TOOL_NAMES = [
  "answer_business_question",
  "compare_designs",
  "create_order",
  "describe_schema",
  "get_sales_summary",
  "list_company_members",
  "list_orders",
];

let caller: MintedToken;

beforeEach(async () => {
  // The protected endpoint verifies tokens against the auth database and
  // re-reads the caller's membership, so each test starts with that schema and
  // one real, signed-in user.
  await applyD1Migrations(env.AUTH_DB, inject("d1Migrations"));
  await clearAuthTables();
  caller = await mintAccessToken({ name: "Sales Tester", email: "sales@example.com" });
});

describe("Stockroom Step 06 MCP server", () => {
  it("lists seven tools with output schemas and the right annotations", async () => {
    const { client, close } = await connectClient(caller.accessToken);

    try {
      const result = await client.listTools();
      const tools = new Map(result.tools.map((tool) => [tool.name, tool]));

      expect([...tools.keys()].sort()).toEqual(TOOL_NAMES);
      for (const name of TOOL_NAMES.filter((tool) => tool !== "create_order")) {
        expect(tools.get(name)?.annotations).toMatchObject({ readOnlyHint: true });
      }
      // The one write: not read-only, not destructive (it only adds), and not
      // idempotent (calling it twice records two orders).
      expect(tools.get("create_order")?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      });
      for (const name of TOOL_NAMES) {
        expect(tools.get(name)?.outputSchema).toBeDefined();
      }

      // The model chooses from named questions; there is no field for SQL.
      const answerInput = tools.get("answer_business_question")?.inputSchema as {
        properties: Record<string, { enum?: string[] }>;
      };
      expect(Object.keys(answerInput.properties).sort()).toEqual(["from", "limit", "question", "to"]);
      expect(answerInput.properties.question?.enum).toHaveLength(10);
      expect(answerInput.properties.question?.enum).toEqual(
        expect.arrayContaining(["monthly_revenue", "top_products", "best_customers"]),
      );

      const compareInput = tools.get("compare_designs")?.inputSchema as {
        properties: Record<string, { enum?: string[] }>;
      };
      expect(Object.keys(compareInput.properties)).toEqual(["question"]);

      // The step 04 note resource and summarize_notes prompt are gone.
      const capabilities = client.getServerCapabilities();
      if (capabilities?.resources) {
        const { resources } = await client.listResources(undefined, { cacheMode: "refresh" });
        expect(resources).toEqual([]);
        const { resourceTemplates } = await client.listResourceTemplates(undefined, {
          cacheMode: "refresh",
        });
        expect(resourceTemplates).toEqual([]);
      }
      if (capabilities?.prompts) {
        const { prompts } = await client.listPrompts(undefined, { cacheMode: "refresh" });
        expect(prompts).toEqual([]);
      }
    } finally {
      await close();
    }
  });

  it("refuses a question that is not one of the named ones, and bad dates or limits", async () => {
    const { client, close } = await connectClient(caller.accessToken);

    try {
      const sqlAttempt = await client.callTool({
        name: "answer_business_question",
        arguments: { question: "select * from customers" },
      });
      expect(sqlAttempt.isError).toBe(true);

      const badDate = await client.callTool({
        name: "answer_business_question",
        arguments: { question: "monthly_revenue", from: "2026-02-30" },
      });
      expect(badDate.isError).toBe(true);
      expect(textFromResult(badDate)).toContain("not a real calendar date");

      const badShape = await client.callTool({
        name: "answer_business_question",
        arguments: { question: "monthly_revenue", to: "31/03/2026" },
      });
      expect(badShape.isError).toBe(true);
      expect(textFromResult(badShape)).toContain("YYYY-MM-DD");

      const badLimit = await client.callTool({
        name: "answer_business_question",
        arguments: { question: "top_products", limit: 500 },
      });
      expect(badLimit.isError).toBe(true);
      expect(textFromResult(badLimit)).toContain("50 or fewer");

      const reversed = await client.callTool({
        name: "answer_business_question",
        arguments: { question: "monthly_revenue", from: "2026-06-01", to: "2026-01-01" },
      });
      expect(reversed.isError).toBe(true);
      expect(textFromResult(reversed)).toContain("Swap them");

      const unknownComparison = await client.callTool({
        name: "compare_designs",
        arguments: { question: "drop_tables" },
      });
      expect(unknownComparison.isError).toBe(true);
    } finally {
      await close();
    }
  });

  it("resolves the caller's company inside a real tool callback", async () => {
    const { client, close } = await connectClient(caller.accessToken);

    try {
      const members = await client.callTool({ name: "list_company_members", arguments: {} });
      expect(members.isError).toBeUndefined();
      expect(structuredFromResult(members).orgId).toBe(caller.orgId);
    } finally {
      await close();
    }
  });

  it("lets only an admin list the caller's own company members", async () => {
    // `caller` is the first member of their company, so `creatorRole: "admin"`
    // made them its admin.
    const teammate = await mintAccessToken({ name: "Team Member", email: "teammate@example.com" });
    const outsider = await mintAccessToken({ name: "Outsider", email: "outsider@example.com" });

    // Put the teammate in the admin's company as a member.
    await env.AUTH_DB.prepare(
      `insert into "member" ("id", "organizationId", "userId", "role", "createdAt")
       values (?, ?, ?, ?, ?)`,
    )
      .bind(crypto.randomUUID(), caller.orgId, teammate.userId, "member", new Date().toISOString())
      .run();

    // Demote the teammate in their own company so their token resolves to
    // `member`. The role is re-read from D1 on every request.
    await env.AUTH_DB.prepare(
      `update "member" set role = ? where "userId" = ? and "organizationId" = ?`,
    )
      .bind("member", teammate.userId, teammate.orgId)
      .run();

    const { client: admin, close: closeAdmin } = await connectClient(caller.accessToken);
    const { client: member, close: closeMember } = await connectClient(teammate.accessToken);

    try {
      const denied = await member.callTool({ name: "list_company_members", arguments: {} });
      expect(denied.isError).toBe(true);
      expect(textFromResult(denied)).toContain("403 Forbidden");
      expect(textFromResult(denied)).toContain("admin");
      expect(() => structuredFromResult(denied)).toThrow();

      const allowed = await admin.callTool({ name: "list_company_members", arguments: {} });
      expect(allowed.isError).toBeUndefined();
      const structured = structuredFromResult(allowed);
      expect(structured.orgId).toBe(caller.orgId);
      expect(structured.count).toBe(2);

      const members = structured.members as Array<{ userId: string; role: string }>;
      expect(members.map((entry) => entry.userId).sort()).toEqual(
        [caller.userId, teammate.userId].sort(),
      );
      // The outsider belongs to another company and is never included.
      expect(members.some((entry) => entry.userId === outsider.userId)).toBe(false);
      expect(members.find((entry) => entry.userId === caller.userId)?.role).toBe("admin");
      expect(members.find((entry) => entry.userId === teammate.userId)?.role).toBe("member");
    } finally {
      await closeAdmin();
      await closeMember();
    }
  });

  it("returns a recoverable error, not a crash, when the database can't be reached", async () => {
    if (inject("testDatabaseName") !== "") {
      // With a test database configured, the Hyperdrive binding works, so
      // there is nothing to fail here.
      return;
    }
    const { client, close } = await connectClient(caller.accessToken);
    try {
      const result = await client.callTool({ name: "describe_schema", arguments: {} });
      expect(result.isError).toBe(true);
      expect(textFromResult(result)).toContain("could not answer just now");
      expect(textFromResult(result)).not.toMatch(/postgres(ql)?:\/\//);
    } finally {
      await close();
    }
  });
});
