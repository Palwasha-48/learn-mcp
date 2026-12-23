import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeEach, describe, expect, inject, it } from "vitest";
import { connectClient, structuredFromResult, textFromResult } from "./mcp-client";
import { asOwner, seedDemo } from "./owner";
import { clearAuthTables, mintAccessToken, type MintedToken } from "./support";

/**
 * list_orders, get_sales_summary and create_order, through a real MCP client,
 * a real token and the Worker's Hyperdrive binding (the connector role, with
 * row-level security), on this run's throwaway database.
 */
const testDatabaseName = inject("testDatabaseName");
const TOTAL_REVENUE = 2_629_470;

let caller: MintedToken;

beforeEach(async () => {
  await applyD1Migrations(env.AUTH_DB, inject("d1Migrations"));
  await clearAuthTables();
  caller = await mintAccessToken({ name: "Orders Tester", email: "orders@example.com" });
});

type OrderRow = { orderNumber: string; orderDate: string; customer: string; customerEmail: string; total: number };

async function orderCount(orgId: string): Promise<number> {
  return asOwner(async (client) => {
    const { rows } = await client.query<{ n: number }>(
      "select count(*)::int as n from public.orders where org_id = $1",
      [orgId],
    );
    return rows[0]?.n ?? 0;
  });
}

describe.skipIf(testDatabaseName === "")("Step 06 list_orders", () => {
  it("pages through every order once, newest first, with a cursor", async () => {
    await seedDemo(caller.orgId);
    const { client, close } = await connectClient(caller.accessToken);

    try {
      const seen: OrderRow[] = [];
      const pageSizes: number[] = [];
      let cursor: string | undefined;
      do {
        const result = await client.callTool({
          name: "list_orders",
          arguments: cursor ? { limit: 50, cursor } : { limit: 50 },
        });
        expect(result.isError, textFromResult(result)).toBeUndefined();
        const page = structuredFromResult(result) as { orders: OrderRow[]; nextCursor: string | null };
        pageSizes.push(page.orders.length);
        seen.push(...page.orders);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);

      expect(pageSizes).toEqual([50, 50, 50, 18]);
      expect(new Set(seen.map((order) => order.orderNumber)).size).toBe(168);
      const dates = seen.map((order) => order.orderDate);
      expect(dates).toEqual([...dates].sort().reverse());
      const total = seen.reduce((sum, order) => sum + order.total, 0);
      expect(Math.round(total * 100) / 100).toBe(TOTAL_REVENUE);
    } finally {
      await close();
    }
  }, 90_000);

  // Some clients show the model only the text, not structuredContent, so the
  // text alone must carry the cursor and the email create_order asks for.
  it("can be paged, and shows customer emails, using only the text", async () => {
    await seedDemo(caller.orgId);
    const { client, close } = await connectClient(caller.accessToken);

    try {
      const seen: string[] = [];
      const pageSizes: number[] = [];
      let cursor: string | undefined;
      do {
        const result = await client.callTool({
          name: "list_orders",
          arguments: cursor ? { limit: 50, cursor } : { limit: 50 },
        });
        const text = textFromResult(result);
        expect(result.isError, text).toBeUndefined();

        const orderLines = text.split("\n").filter((line) => line.startsWith("- "));
        for (const line of orderLines) {
          expect(line).toMatch(/<[^<>\s@]+@[^<>\s@]+>/);
        }
        pageSizes.push(orderLines.length);
        seen.push(...orderLines.map((line) => line.slice(2).split(" | ")[0] ?? ""));

        // The next call uses only what the text says.
        cursor = /cursor: "([^"]+)"/.exec(text)?.[1];
        const { nextCursor } = structuredFromResult(result) as { nextCursor: string | null };
        expect(cursor ?? null).toBe(nextCursor);
      } while (cursor && pageSizes.length < 10);

      expect(pageSizes).toEqual([50, 50, 50, 18]);
      expect(new Set(seen).size).toBe(168);
    } finally {
      await close();
    }
  }, 90_000);

  it("filters by customer, product and date, and keeps the default page small", async () => {
    await seedDemo(caller.orgId);
    const { client, close } = await connectClient(caller.accessToken);

    try {
      const first = structuredFromResult(await client.callTool({ name: "list_orders", arguments: {} })) as {
        count: number;
        nextCursor: string | null;
      };
      expect(first.count).toBe(20);
      expect(first.nextCursor).not.toBeNull();

      const bismillah = structuredFromResult(
        await client.callTool({ name: "list_orders", arguments: { customer: "BISMILLAH", limit: 50 } }),
      ) as { orders: OrderRow[] };
      expect(bismillah.orders.length).toBeGreaterThan(10);
      expect(bismillah.orders.every((order) => order.customer === "Bismillah Traders")).toBe(true);

      const stapler = structuredFromResult(
        await client.callTool({ name: "list_orders", arguments: { product: "stapler" } }),
      ) as { orders: OrderRow[]; nextCursor: string | null };
      expect(stapler.orders).toHaveLength(1);
      expect(stapler.nextCursor).toBeNull();

      const march = structuredFromResult(
        await client.callTool({
          name: "list_orders",
          arguments: { from: "2026-03-01", to: "2026-03-31", limit: 50 },
        }),
      ) as { orders: OrderRow[] };
      expect(march.orders.length).toBeGreaterThan(0);
      expect(march.orders.every((order) => order.orderDate.startsWith("2026-03"))).toBe(true);

      // A "%" is a literal character, not a wildcard that matches everything.
      const wildcard = structuredFromResult(
        await client.callTool({ name: "list_orders", arguments: { customer: "%" } }),
      ) as { count: number };
      expect(wildcard.count).toBe(0);

      const badCursor = await client.callTool({ name: "list_orders", arguments: { cursor: "not-a-cursor" } });
      expect(badCursor.isError).toBe(true);
      expect(textFromResult(badCursor)).toContain("without a cursor");
    } finally {
      await close();
    }
  }, 60_000);
});

describe.skipIf(testDatabaseName === "")("Step 06 get_sales_summary", () => {
  it("totals sales and breaks them down by month, product or customer", async () => {
    await seedDemo(caller.orgId);
    const { client, close } = await connectClient(caller.accessToken);

    try {
      const byMonth = structuredFromResult(
        await client.callTool({ name: "get_sales_summary", arguments: { group_by: "month" } }),
      ) as { totals: { orders: number; revenue: number }; groupCount: number; groups: Array<{ month: string }> };
      expect(byMonth.totals).toMatchObject({ orders: 168, revenue: TOTAL_REVENUE });
      expect(byMonth.groupCount).toBe(12);
      expect(byMonth.groups[0]?.month).toBe("2025-12");

      const topFive = await client.callTool({
        name: "get_sales_summary",
        arguments: { group_by: "product", limit: 5 },
      });
      const products = structuredFromResult(topFive) as { groups: Array<{ product: string }> };
      expect(products.groups).toHaveLength(5);
      expect(products.groups[0]?.product).toBe("Black Tea 950g");
      expect(textFromResult(topFive)).toContain("By product:");

      const quarter = structuredFromResult(
        await client.callTool({
          name: "get_sales_summary",
          arguments: { group_by: "customer", from: "2026-01-01", to: "2026-03-31" },
        }),
      ) as { totals: { orders: number } };
      expect(quarter.totals.orders).toBeGreaterThan(0);
      expect(quarter.totals.orders).toBeLessThan(168);
    } finally {
      await close();
    }
  }, 60_000);
});

describe.skipIf(testDatabaseName === "")("Step 06 create_order", () => {
  it("saves the order and its lines together, at today's list price", async () => {
    await seedDemo(caller.orgId);
    const { client, close } = await connectClient(caller.accessToken);

    try {
      const result = await client.callTool({
        name: "create_order",
        arguments: {
          customer_email: "PURCHASING@bismillah-traders.example",
          items: [
            { product: "Black Tea 950g", quantity: 3 },
            { product: "salted crisps 90g", quantity: 10 },
          ],
        },
      });
      expect(result.isError, textFromResult(result)).toBeUndefined();

      const order = structuredFromResult(result) as {
        orderNumber: string;
        customer: string;
        items: Array<{ product: string; quantity: number; unitPrice: number; lineTotal: number }>;
        total: number;
      };
      expect(order.customer).toBe("Bismillah Traders");
      expect(order.orderNumber).toMatch(/^SO-\d{8}-[0-9A-F]{8}$/);
      // Black Tea's list price is 1560.00 since June; the line keeps that price.
      expect(order.items).toEqual([
        { product: "Black Tea 950g", quantity: 3, unitPrice: 1560, lineTotal: 4680 },
        { product: "Salted Crisps 90g", quantity: 10, unitPrice: 120, lineTotal: 1200 },
      ]);
      expect(order.total).toBe(5880);
      expect(textFromResult(result)).toContain(`Created order ${order.orderNumber}`);

      // It is now the newest order, and the totals include it.
      const newest = structuredFromResult(
        await client.callTool({ name: "list_orders", arguments: { limit: 1 } }),
      ) as { orders: OrderRow[] };
      expect(newest.orders[0]?.orderNumber).toBe(order.orderNumber);
      expect(await orderCount(caller.orgId)).toBe(169);
    } finally {
      await close();
    }
  }, 60_000);

  it("refuses bad input with a clear error and saves nothing", async () => {
    await seedDemo(caller.orgId);
    const { client, close } = await connectClient(caller.accessToken);

    try {
      const unknownCustomer = await client.callTool({
        name: "create_order",
        arguments: { customer_email: "nobody@nowhere.example", items: [{ product: "Black Tea 950g", quantity: 1 }] },
      });
      expect(unknownCustomer.isError).toBe(true);
      expect(textFromResult(unknownCustomer)).toContain("No customer with the email nobody@nowhere.example");

      // A known customer and one unknown product: the order must not be
      // saved without that line.
      const unknownProduct = await client.callTool({
        name: "create_order",
        arguments: {
          customer_email: "purchasing@bismillah-traders.example",
          items: [
            { product: "Black Tea 950g", quantity: 1 },
            { product: "Gold Bars", quantity: 1 },
          ],
        },
      });
      expect(unknownProduct.isError).toBe(true);
      expect(textFromResult(unknownProduct)).toContain('No product named "Gold Bars"');

      const invalid = [
        { customer_email: "not-an-email", items: [{ product: "Black Tea 950g", quantity: 1 }] },
        { customer_email: "purchasing@bismillah-traders.example", items: [] },
        { customer_email: "purchasing@bismillah-traders.example", items: [{ product: "Black Tea 950g", quantity: 0 }] },
        {
          customer_email: "purchasing@bismillah-traders.example",
          items: [
            { product: "Black Tea 950g", quantity: 1 },
            { product: "black tea 950g", quantity: 2 },
          ],
        },
        {
          customer_email: "purchasing@bismillah-traders.example",
          order_date: "2099-01-01",
          items: [{ product: "Black Tea 950g", quantity: 1 }],
        },
      ];
      const messages: string[] = [];
      for (const args of invalid) {
        const result = await client.callTool({ name: "create_order", arguments: args });
        expect(result.isError, JSON.stringify(args)).toBe(true);
        messages.push(textFromResult(result));
      }
      expect(messages.join("\n")).toMatch(/email address/);
      expect(messages.join("\n")).toMatch(/at least one item/);
      expect(messages.join("\n")).toMatch(/at least 1/);
      expect(messages.join("\n")).toMatch(/only once/);
      expect(messages.join("\n")).toMatch(/future/);

      expect(await orderCount(caller.orgId)).toBe(168);
    } finally {
      await close();
    }
  }, 60_000);
});
