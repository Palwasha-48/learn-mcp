import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeEach, describe, expect, inject, it } from "vitest";
import { withConnection } from "../src/db";
import { BUSINESS_QUESTION_NAMES, COMPARISON_QUESTION_NAMES } from "../src/sales";
import { connectClient, structuredFromResult, textFromResult } from "./mcp-client";
import { asTenantRolledBack, BUSINESS_TABLES, ownerCounts, RIVAL_MARKERS, seedDemo, seedRival } from "./owner";
import { clearAuthTables, mintAccessToken, type MintedToken } from "./support";

/**
 * The data matrix (book lesson 19.12): act as company A against every
 * business table and every tool, and find nothing of company B's.
 *
 * It runs exactly the way the deployed Worker does: through the Hyperdrive
 * binding, as stockroom_connector, with row-level security. A is seeded with
 * the demo company; B with a small dataset where every row says "Rival", so any
 * leak is visible. NOTES.md records which planted bug each part catches.
 */
const testDatabaseName = inject("testDatabaseName");

let companyA: MintedToken;
let companyB: MintedToken;

beforeEach(async () => {
  await applyD1Migrations(env.AUTH_DB, inject("d1Migrations"));
  await clearAuthTables();
  companyA = await mintAccessToken({ name: "Company A", email: "a@company-a.example" });
  companyB = await mintAccessToken({ name: "Company B", email: "b@company-b.example" });
});

/** Fail if any rival marker appears anywhere in a result. */
function expectNoRivalData(label: string, value: unknown): void {
  const text = JSON.stringify(value);
  for (const marker of RIVAL_MARKERS) {
    expect(text.includes(marker), `${label} leaked "${marker}"`).toBe(false);
  }
}

describe.skipIf(testDatabaseName === "")("Step 06 data matrix: tables", () => {
  it("as company A, every table shows exactly A's rows and none of B's", async () => {
    await seedDemo(companyA.orgId);
    await seedRival(companyB.orgId);
    const expected = await ownerCounts(companyA.orgId);
    const rival = await ownerCounts(companyB.orgId);

    await asTenantRolledBack(companyA.orgId, async (client) => {
      for (const table of BUSINESS_TABLES) {
        // B really has rows here, so seeing none of them means something.
        expect(rival[table], `${table} has no rival rows to hide`).toBeGreaterThan(0);

        const { rows } = await client.query<{ all: number; theirs: number }>(
          `select count(*)::int as all,
                  count(*) filter (where org_id = $1)::int as theirs
             from ${table}`,
          [companyB.orgId],
        );
        expect(rows[0], table).toEqual({ all: expected[table], theirs: 0 });
      }
    });
  }, 60_000);

  it("with no company set, every table shows nothing (fails closed)", async () => {
    await seedDemo(companyA.orgId);
    await seedRival(companyB.orgId);

    await withConnection(env.HYPERDRIVE.connectionString, async (client) => {
      for (const table of BUSINESS_TABLES) {
        const { rows } = await client.query<{ n: number }>(`select count(*)::int as n from ${table}`);
        expect(rows[0]?.n, table).toBe(0);
      }
    });
  }, 60_000);

  it("as company A, can't insert, move, update or delete B's rows", async () => {
    await seedDemo(companyA.orgId);
    await seedRival(companyB.orgId);
    const b = companyB.orgId;

    // Each attempt runs in its own rolled-back transaction, because a refused
    // statement aborts the transaction it is in.
    const refused = (sql: string, params: unknown[]) =>
      asTenantRolledBack(companyA.orgId, async (client) => {
        await expect(client.query(sql, params), sql).rejects.toThrow(/row-level security/);
      });
    const changes = (sql: string, params: unknown[]) =>
      asTenantRolledBack(companyA.orgId, async (client) => (await client.query(sql, params)).rowCount);

    // WITH CHECK: no row may be written for another company.
    await refused("insert into public.categories (org_id, name) values ($1, 'Planted')", [b]);
    await refused(
      "insert into public.customers (org_id, name, email, city) values ($1, 'Planted', 'p@p.example', 'X')",
      [b],
    );
    await refused(
      "insert into public.products (org_id, category_id, name, list_price) values ($1, 1, 'Planted', 1)",
      [b],
    );
    await refused(
      "insert into public.orders (org_id, order_number, customer_id, order_date) values ($1, 'P-1', 1, current_date)",
      [b],
    );
    await refused(
      "insert into public.order_items (org_id, order_id, product_id, quantity, unit_price) values ($1, 1, 1, 1, 1)",
      [b],
    );
    // WITH CHECK also stops A from moving its own row into B.
    await refused("update public.customers set org_id = $1 where name = 'Bismillah Traders'", [b]);

    // USING: B's rows can't be reached to change them.
    for (const table of ["categories", "customers", "products", "orders", "order_items"]) {
      expect(await changes(`update public.${table} set org_id = org_id where org_id = $1`, [b]), table).toBe(0);
      expect(await changes(`delete from public.${table} where org_id = $1`, [b]), table).toBe(0);
    }

    // B's data is all still there.
    expect((await ownerCounts(b))["public.orders"]).toBe(1);
  }, 90_000);
});

describe.skipIf(testDatabaseName === "")("Step 06 data matrix: tools", () => {
  it("every tool, called as company A, returns A's data and none of B's", async () => {
    await seedDemo(companyA.orgId);
    await seedRival(companyB.orgId);
    const { client, close } = await connectClient(companyA.accessToken);

    try {
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError, `${name} ${JSON.stringify(args)}: ${textFromResult(result)}`).toBeUndefined();
        expectNoRivalData(`${name} ${JSON.stringify(args)}`, result);
        return structuredFromResult(result);
      };

      const schema = (await call("describe_schema")) as { tables: Array<{ name: string; rowCount: number }> };
      expect(schema.tables.find((table) => table.name === "orders")?.rowCount).toBe(168);

      for (const question of BUSINESS_QUESTION_NAMES) {
        const answer = await call("answer_business_question", { question, limit: 50 });
        expect((answer.rowCount as number) > 0 || question === "inactive_customers", question).toBe(true);
      }
      for (const question of COMPARISON_QUESTION_NAMES) {
        await call("compare_designs", { question });
      }

      const page = (await call("list_orders", { limit: 50 })) as { count: number };
      expect(page.count).toBe(50);
      expect(((await call("list_orders", { customer: "rival" })) as { count: number }).count).toBe(0);
      expect(((await call("list_orders", { product: "secret" })) as { count: number }).count).toBe(0);

      for (const groupBy of ["month", "product", "customer"]) {
        const summary = (await call("get_sales_summary", { group_by: groupBy, limit: 50 })) as {
          totals: { orders: number };
        };
        expect(summary.totals.orders, groupBy).toBe(168);
      }
    } finally {
      await close();
    }
  }, 120_000);

  it("says 'not found' the same way for B's rows as for rows that don't exist", async () => {
    await seedDemo(companyA.orgId);
    await seedRival(companyB.orgId);
    const { client, close } = await connectClient(companyA.accessToken);

    try {
      const tryOrder = async (email: string, product: string) =>
        textFromResult(
          await client.callTool({
            name: "create_order",
            arguments: { customer_email: email, items: [{ product, quantity: 1 }] },
          }),
        );

      const rivalCustomer = await tryOrder("rival@company-b.example", "Black Tea 950g");
      const missingCustomer = await tryOrder("ghost@company-z.example", "Black Tea 950g");
      expect(rivalCustomer.replace("rival@company-b.example", "<email>")).toBe(
        missingCustomer.replace("ghost@company-z.example", "<email>"),
      );

      const customer = "purchasing@bismillah-traders.example";
      const rivalProduct = await tryOrder(customer, "Rival Secret Product");
      const missingProduct = await tryOrder(customer, "Ghost Product 1kg");
      expect(rivalProduct.replace("Rival Secret Product", "<product>")).toBe(
        missingProduct.replace("Ghost Product 1kg", "<product>"),
      );

      // Nothing was written for either company.
      expect((await ownerCounts(companyA.orgId))["public.orders"]).toBe(168);
      expect((await ownerCounts(companyB.orgId))["public.orders"]).toBe(1);
    } finally {
      await close();
    }
  }, 60_000);

  it("an order A creates is visible to A and never to B", async () => {
    await seedDemo(companyA.orgId);
    await seedRival(companyB.orgId);
    const { client: a, close: closeA } = await connectClient(companyA.accessToken);
    const { client: b, close: closeB } = await connectClient(companyB.accessToken);

    try {
      const created = structuredFromResult(
        await a.callTool({
          name: "create_order",
          arguments: {
            customer_email: "orders@alnoor-store.example",
            items: [{ product: "Green Tea 30 bags", quantity: 4 }],
          },
        }),
      ) as { orderNumber: string };

      const bOrders = structuredFromResult(await b.callTool({ name: "list_orders", arguments: { limit: 50 } })) as {
        orders: Array<{ orderNumber: string }>;
      };
      expect(bOrders.orders.map((order) => order.orderNumber)).toEqual(["RIVAL-0001"]);

      const aNewest = structuredFromResult(await a.callTool({ name: "list_orders", arguments: { limit: 1 } })) as {
        orders: Array<{ orderNumber: string }>;
      };
      expect(aNewest.orders[0]?.orderNumber).toBe(created.orderNumber);
    } finally {
      await closeA();
      await closeB();
    }
  }, 60_000);
});
