import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
// Import zod from its v4 entry (the entry the MCP SDK itself uses) so the Worker
// bundle initialises zod before the SDK builds its recursive schemas at module
// scope. The bare "zod" entry leaves that initialisation too late and the Worker
// fails to start with "ZodLazy is not a constructor".
import { z } from "zod/v4";
import { handleAuthRoute, isAuthRoute } from "./auth-routes";
import { DatabaseNotConfiguredError, withDatabase } from "./db";
import { getCaller, protectMcpRequest } from "./mcp-auth";
import {
  answerBusinessQuestion,
  answerSummary,
  BUSINESS_QUESTION_NAMES,
  businessAnswerOutputSchema,
  companyHasNoSales,
  compareDesigns,
  compareDesignsOutputSchema,
  COMPARISON_QUESTION_NAMES,
  comparisonSummary,
  describeSchema,
  describeSchemaOutputSchema,
  schemaSummary,
} from "./sales";

const companyMemberSchema = z.object({
  userId: z.string().describe("The member's user ID."),
  name: z.string().describe("The member's display name."),
  email: z.string().describe("The member's email address."),
  role: z.string().describe("The member's role in the company, for example admin or member."),
});

const listCompanyMembersOutputSchema = z.object({
  orgId: z.string().describe("The caller's company ID."),
  count: z.number().int().nonnegative().describe("Number of members returned."),
  members: z.array(companyMemberSchema).describe("Members of the caller's company only."),
});

type CompanyMemberRow = {
  userId: string;
  name: string;
  email: string;
  role: string;
};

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

/** A calendar date as YYYY-MM-DD, checked to be a real date (not 2026-02-30). */
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Dates must look like 2026-03-31 (YYYY-MM-DD).")
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
  }, "That is not a real calendar date.");

type ToolResult = ReturnType<typeof structuredResult> | ReturnType<typeof errorResult>;

/**
 * Run a tool body with one Neon connection, turning failures into errors the
 * model can act on. The real database error is logged, never returned, because
 * it can name tables, constraints or values the caller should not see.
 */
async function runDatabaseTool(
  work: (client: Parameters<Parameters<typeof withDatabase>[1]>[0]) => Promise<ToolResult>,
): Promise<ToolResult> {
  try {
    return await withDatabase(env, work);
  } catch (error) {
    if (error instanceof DatabaseNotConfiguredError) {
      return errorResult(
        "The sales database is not configured on this server yet. Tell the server's owner that DATABASE_URL is missing.",
      );
    }
    console.error("Sales database error:", (error as Error).message);
    return errorResult(
      "The sales database could not answer just now. Try again in a moment; if it keeps failing, tell the server's owner.",
    );
  }
}

function createStockroomServer(authDb: D1Database): McpServer {
  const server = new McpServer({
    name: "stockroom-step-05",
    version: "1.0.0",
  });

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe the signed-in user's sales database: the five normalized tables (customers, categories, products, orders, order_items), their columns, primary keys, foreign keys and constraints, and how many rows the user's company has in each. Use this when the user asks how the data is organized, what a table or key means, or why the design is normalized. It returns the design, not the business data; use answer_business_question for figures.",
      inputSchema: z.object({}),
      outputSchema: describeSchemaOutputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const { orgId } = getCaller();
      return runDatabaseTool(async (client) => {
        const schema = await describeSchema(client, orgId);
        return structuredResult(schemaSummary(schema), schema);
      });
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer one of ten fixed questions about the signed-in user's company sales, from the normalized tables. Pick the question that matches the user's request: monthly_revenue, top_products, best_customers, revenue_by_category, revenue_by_city, average_order_value, largest_orders, repeat_customers, inactive_customers (no order since 'from', default 90 days before the latest order) or price_changes (products sold at more than one price). Optionally narrow by order date with from and to, and cap the rows with limit. This tool never runs SQL you write; if no question fits, tell the user which questions are available.",
      inputSchema: z.object({
        question: z
          .enum(BUSINESS_QUESTION_NAMES)
          .describe("The named question to answer."),
        from: isoDate.optional().describe("Only orders on or after this date (YYYY-MM-DD)."),
        to: isoDate.optional().describe("Only orders on or before this date (YYYY-MM-DD)."),
        limit: z
          .number()
          .int("Limit must be a whole number.")
          .min(1, "Limit must be at least 1.")
          .max(50, "Limit must be 50 or fewer.")
          .default(10)
          .describe("Most rows to return, 1 to 50. Defaults to 10."),
      }),
      outputSchema: businessAnswerOutputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ question, from, to, limit }) => {
      if (from !== undefined && to !== undefined && from > to) {
        return errorResult(`The 'from' date (${from}) is after the 'to' date (${to}). Swap them and try again.`);
      }
      const { orgId } = getCaller();
      return runDatabaseTool(async (client) => {
        const answer = await answerBusinessQuestion(client, orgId, question, {
          from: from ?? null,
          to: to ?? null,
          limit,
        });
        let text = answerSummary(answer);
        if (answer.rowCount === 0 && (await companyHasNoSales(client, orgId))) {
          text += `\nYour company has no sales data yet. Ask the server's owner to load it (npm run db:seed -- ${orgId}).`;
        }
        return structuredResult(text, answer);
      });
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat and normalized designs",
      description:
        "Run the same question against the old flat sales spreadsheet (staging.flat_sales) and the normalized tables for the signed-in user's company, and report where the answers differ and which flat-design anomaly causes each difference. Use this when the user asks why the spreadsheet gave a wrong or inconsistent answer, why a customer has two cities, why a product has two categories, or why normalizing the data matters. Questions: revenue_by_category, revenue_by_city, customer_cities, product_categories.",
      inputSchema: z.object({
        question: z
          .enum(COMPARISON_QUESTION_NAMES)
          .describe("The question to run against both designs."),
      }),
      outputSchema: compareDesignsOutputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ question }) => {
      const { orgId } = getCaller();
      return runDatabaseTool(async (client) => {
        const comparison = await compareDesigns(client, orgId, question);
        let text = comparisonSummary(comparison);
        if (comparison.values.length === 0) {
          text += `\nYour company has no sales data yet. Ask the server's owner to load it (npm run db:seed -- ${orgId}).`;
        }
        return structuredResult(text, comparison);
      });
    },
  );
  server.registerTool(
    "list_company_members",
    {
      description:
        "List the people in the signed-in user's company and their roles. Admin only: members receive a 403 error. Use this when the user asks who is in their company or who has admin access.",
      inputSchema: z.object({}),
      outputSchema: listCompanyMembersOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async () => {
      const caller = getCaller();

      if (caller.role !== "admin") {
        return errorResult(
          "403 Forbidden: only a company admin can list company members. Ask an admin in your company for access.",
        );
      }

      // The company comes from the verified token, never from tool input, so
      // this query cannot be pointed at another tenant.
      const { results } = await authDb
        .prepare(
          `select m."userId" as userId, u.name as name, u.email as email, m.role as role
             from "member" m
             join "user" u on u.id = m."userId"
            where m."organizationId" = ?
            order by u.name`,
        )
        .bind(caller.orgId)
        .all<CompanyMemberRow>();

      const members = results.map((member) => ({
        userId: member.userId,
        name: member.name,
        email: member.email,
        role: member.role,
      }));

      const text =
        members.length === 0
          ? "No company members found."
          : members
              .map(
                (member) =>
                  `- ${member.name} <${member.email}> | ${member.role} | ${member.userId}`,
              )
              .join("\n");

      return structuredResult(text, { orgId: caller.orgId, count: members.length, members });
    },
  );

  return server;
}

const handler = createMcpHandler(
  () => createStockroomServer(env.AUTH_DB),
  {
    route: "/mcp",
    responseMode: "json",
  },
);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);

    // Sign-in pages, Better Auth's API and the OAuth discovery documents live
    // beside the MCP endpoint, so one Worker is both the authorization server
    // and the resource server. They stay public: a client has to read the
    // discovery documents before it can get a token.
    if (isAuthRoute(pathname)) {
      return handleAuthRoute(request, env);
    }

    // Every MCP request carries a bearer token, except the CORS preflight a
    // browser sends before the real one. The handler answers that preflight
    // itself, so it must not be turned into a 401.
    if (pathname === "/mcp" && request.method !== "OPTIONS") {
      return protectMcpRequest(request, env, (authenticatedRequest) =>
        handler(authenticatedRequest, env, ctx),
      );
    }

    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
