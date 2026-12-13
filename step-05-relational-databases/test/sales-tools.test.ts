import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeEach, describe, expect, inject, it } from "vitest";
import { copyDemoCompany } from "../scripts/demo-company.ts";
import { withDatabase } from "../src/db";
import { BUSINESS_QUESTION_NAMES } from "../src/sales";
import { connectClient, structuredFromResult, textFromResult } from "./mcp-client";
import { clearAuthTables, mintAccessToken, type MintedToken } from "./support";

/**
 * The three sales tools, called through a real MCP client with a real access
 * token, against this run's throwaway Neon database. Each test signs up a new
 * user, so each gets a new company; the demo data is copied into it the same
 * way `npm run db:seed` does.
 */
const testDatabaseName = inject("testDatabaseName");

/** The demo company's total revenue, from the migrations' own check. */
const TOTAL_REVENUE = 2_629_470;

let caller: MintedToken;

beforeEach(async () => {
  await applyD1Migrations(env.AUTH_DB, inject("d1Migrations"));
  await clearAuthTables();
  caller = await mintAccessToken({ name: "Sales Tester", email: "sales@example.com" });
});

async function seed(orgId: string): Promise<void> {
  await withDatabase(env, (client) => copyDemoCompany(client, orgId));
}

type Row = Record<string, string | number | null>;

describe.skipIf(testDatabaseName === "")("Step 05 sales tools on Neon", () => {
  it("describe_schema explains the five tables, their keys and the caller's row counts", async () => {
    await seed(caller.orgId);
    const { client, close } = await connectClient(caller.accessToken);

    try {
      const result = await client.callTool({ name: "describe_schema", arguments: {} });
      expect(result.isError).toBeUndefined();

      const schema = structuredFromResult(result) as {
        tables: Array<{
          name: string;
          rowCount: number;
          primaryKey: string[];
          foreignKeys: Array<{ columns: string[]; referencesTable: string }>;
          checks: string[];
        }>;
        notes: string[];
      };
      const byName = new Map(schema.tables.map((table) => [table.name, table]));

      expect([...byName.keys()]).toEqual(["customers", "categories", "products", "orders", "order_items"]);
      expect(byName.get("order_items")?.primaryKey).toEqual(["org_id", "order_id", "product_id"]);
      expect(byName.get("order_items")?.foreignKeys).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ columns: ["org_id", "order_id"], referencesTable: "orders" }),
          expect.objectContaining({ columns: ["org_id", "product_id"], referencesTable: "products" }),
        ]),
      );
      expect(byName.get("order_items")?.checks.join(" ")).toContain("quantity > 0");
      // Every primary key starts with the company.
      for (const table of schema.tables) {
        expect(table.primaryKey[0]).toBe("org_id");
      }
      expect(byName.get("orders")?.rowCount).toBe(168);
      expect(schema.notes.join(" ")).toContain("unit_price is a copy on purpose");
      expect(textFromResult(result)).toContain("order_items (402 rows)");
    } finally {
      await close();
    }
  });

  it("answers all ten named questions for the caller's company", async () => {
    await seed(caller.orgId);
    const { client, close } = await connectClient(caller.accessToken);

    try {
      for (const question of BUSINESS_QUESTION_NAMES) {
        const result = await client.callTool({
          name: "answer_business_question",
          arguments: { question, limit: 50 },
        });
        expect(result.isError, `${question}: ${textFromResult(result)}`).toBeUndefined();
        expect(structuredFromResult(result).question).toBe(question);
      }

      const monthly = structuredFromResult(
        await client.callTool({
          name: "answer_business_question",
          arguments: { question: "monthly_revenue", limit: 50 },
        }),
      );
      const months = monthly.rows as Row[];
      expect(months).toHaveLength(12);
      expect(months[0]?.month).toBe("2025-12");
      const total = months.reduce((sum, row) => sum + Number(row.revenue), 0);
      expect(Math.round(total * 100) / 100).toBe(TOTAL_REVENUE);

      const average = structuredFromResult(
        await client.callTool({
          name: "answer_business_question",
          arguments: { question: "average_order_value" },
        }),
      );
      expect(average.rows).toEqual([
        { orders: 168, revenue: TOTAL_REVENUE, average_order_value: expect.any(Number) },
      ]);

      // The price at the time of sale is kept: Black Tea sold at two prices.
      const prices = structuredFromResult(
        await client.callTool({
          name: "answer_business_question",
          arguments: { question: "price_changes", limit: 50 },
        }),
      );
      expect(prices.rows).toContainEqual(
        expect.objectContaining({
          product: "Black Tea 950g",
          lowest_sale_price: 1450,
          highest_sale_price: 1560,
          list_price: 1560,
        }),
      );

      const top = await client.callTool({
        name: "answer_business_question",
        arguments: { question: "best_customers", limit: 3 },
      });
      expect(structuredFromResult(top).rowCount).toBe(3);
      expect(textFromResult(top)).toContain("| customer | city | orders | revenue |");
    } finally {
      await close();
    }
    // Fifteen tool calls, each opening its own Neon connection, as a deployed
    // Worker does until step 6 adds Hyperdrive.
  }, 90_000);

  it("narrows an answer by order date", async () => {
    await seed(caller.orgId);
    const { client, close } = await connectClient(caller.accessToken);

    try {
      const firstQuarter = structuredFromResult(
        await client.callTool({
          name: "answer_business_question",
          arguments: { question: "monthly_revenue", from: "2026-01-01", to: "2026-03-31" },
        }),
      );
      expect((firstQuarter.rows as Row[]).map((row) => row.month)).toEqual([
        "2026-01",
        "2026-02",
        "2026-03",
      ]);
      expect(firstQuarter.filters).toEqual({ from: "2026-01-01", to: "2026-03-31", limit: 10 });
    } finally {
      await close();
    }
  });

  it("compare_designs shows the customer with two cities in the flat table", async () => {
    await seed(caller.orgId);
    const { client, close } = await connectClient(caller.accessToken);

    try {
      const result = await client.callTool({
        name: "compare_designs",
        arguments: { question: "customer_cities" },
      });
      expect(result.isError).toBeUndefined();

      const comparison = structuredFromResult(result) as {
        values: Array<{ key: string; flat: string; normalized: string; same: boolean }>;
        differences: string[];
        anomalies: string[];
      };
      expect(comparison.values).toContainEqual({
        key: "Bismillah Traders",
        flat: "Lahore, Rawalpindi",
        normalized: "Rawalpindi",
        same: false,
      });
      expect(comparison.values.filter((value) => !value.same)).toHaveLength(1);
      expect(comparison.anomalies.join(" ")).toMatch(/Update anomaly: Bismillah Traders/);
      expect(textFromResult(result)).toContain("Bismillah Traders");
    } finally {
      await close();
    }
  });

  it("compare_designs shows why revenue by category differs", async () => {
    await seed(caller.orgId);
    const { client, close } = await connectClient(caller.accessToken);

    try {
      const comparison = structuredFromResult(
        await client.callTool({ name: "compare_designs", arguments: { question: "revenue_by_category" } }),
      ) as {
        skippedFlatRows: number;
        flatTotal: number;
        normalizedTotal: number;
        differences: string[];
        anomalies: string[];
      };

      expect(comparison.normalizedTotal).toBe(TOTAL_REVENUE);
      // The four multi-product rows can't be summed in the flat table.
      expect(comparison.skippedFlatRows).toBe(4);
      expect(comparison.flatTotal).toBeLessThan(TOTAL_REVENUE);
      expect(comparison.differences.join(" ")).toContain("Cleaning: only in the flat table");
      expect(comparison.anomalies.join(" ")).toContain("Dishwashing Liquid 500ml is filed under Cleaning, Household");
      expect(comparison.anomalies.join(" ")).toContain("first normal form");

      const products = structuredFromResult(
        await client.callTool({ name: "compare_designs", arguments: { question: "product_categories" } }),
      ) as { values: Array<{ key: string; flat: string; normalized: string }> };
      expect(products.values).toHaveLength(20);
      expect(products.values).toContainEqual(
        expect.objectContaining({ key: "Dishwashing Liquid 500ml", flat: "Cleaning, Household", normalized: "Household" }),
      );

      const cities = structuredFromResult(
        await client.callTool({ name: "compare_designs", arguments: { question: "revenue_by_city" } }),
      ) as { normalizedTotal: number; differences: string[] };
      expect(cities.normalizedTotal).toBe(TOTAL_REVENUE);
      expect(cities.differences.join(" ")).toMatch(/Lahore|Rawalpindi/);
    } finally {
      await close();
    }
  });

  it("keeps each company's sales private", async () => {
    // The caller's company has the demo data; the other company has none.
    await seed(caller.orgId);
    const other = await mintAccessToken({ name: "Other Shop", email: "other@example.com" });
    expect(other.orgId).not.toBe(caller.orgId);

    const { client, close } = await connectClient(other.accessToken);

    try {
      const answer = await client.callTool({
        name: "answer_business_question",
        arguments: { question: "best_customers" },
      });
      expect(answer.isError).toBeUndefined();
      expect(structuredFromResult(answer).rowCount).toBe(0);
      expect(textFromResult(answer)).toContain("no sales data yet");
      expect(textFromResult(answer)).not.toContain("Bismillah");

      const schema = structuredFromResult(
        await client.callTool({ name: "describe_schema", arguments: {} }),
      ) as { tables: Array<{ rowCount: number }> };
      expect(schema.tables.every((table) => table.rowCount === 0)).toBe(true);

      const comparison = structuredFromResult(
        await client.callTool({ name: "compare_designs", arguments: { question: "customer_cities" } }),
      );
      expect(comparison.values).toEqual([]);
      expect(comparison.anomalies).toEqual([]);
    } finally {
      await close();
    }
  });
});
