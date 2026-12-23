import { describe, expect, inject, it } from "vitest";
import type { Client } from "pg";
import {
  createOrder,
  listOrders,
  RecoverableToolError,
  salesSummary,
  SUMMARY_GROUPS,
} from "../src/orders";
import {
  answerBusinessQuestion,
  BUSINESS_QUESTION_NAMES,
  compareDesigns,
  COMPARISON_QUESTION_NAMES,
  describeSchema,
} from "../src/sales";
import { setTenant } from "../src/tenant";
import { asOwner, RIVAL_MARKERS, seedDemo, seedRival } from "./owner";

/**
 * The query check: the bug the data matrix can't see.
 *
 * If a tool query forgets `org_id = $1`, row-level security still hides
 * company B's rows from the connector, so every matrix test passes and the
 * missing filter goes unnoticed until the day a policy is wrong or a role
 * changes. This test runs every tool's queries as the OWNER role, which Neon
 * gives BYPASSRLS, so the policies are out of the way and only the queries'
 * own filters keep B out. A query without its company filter shows B's
 * "Rival" rows here and fails.
 */
const testDatabaseName = inject("testDatabaseName");

/** Run as the owner, acting for `orgId` the way the Worker does, then roll back. */
function ownerActingFor<T>(orgId: string, work: (client: Client) => Promise<T>): Promise<T> {
  return asOwner(async (client) => {
    await client.query("begin");
    try {
      await setTenant(client, orgId);
      return await work(client);
    } finally {
      await client.query("rollback");
    }
  });
}

function expectNoRivalData(label: string, value: unknown): void {
  const text = JSON.stringify(value);
  for (const marker of RIVAL_MARKERS) {
    expect(text.includes(marker), `${label} returned another company's "${marker}"`).toBe(false);
  }
}

describe.skipIf(testDatabaseName === "")("Step 06 query check: every query filters by company", () => {
  it("the owner really bypasses row-level security, so this check can see a leak", async () => {
    const a = `qa-${crypto.randomUUID()}`;
    const b = `qb-${crypto.randomUUID()}`;
    await seedRival(b);

    const visible = await ownerActingFor(a, async (client) => {
      const { rows } = await client.query<{ n: number }>(
        "select count(*)::int as n from public.orders where org_id = $1",
        [b],
      );
      return rows[0]?.n;
    });
    expect(visible).toBe(1);
  });

  it("no tool query returns another company's rows, even with the policies out of the way", async () => {
    const a = `qa-${crypto.randomUUID()}`;
    const b = `qb-${crypto.randomUUID()}`;
    await seedDemo(a);
    await seedRival(b);

    await ownerActingFor(a, async (client) => {
      const schema = await describeSchema(client, a);
      expect(schema.tables.find((table) => table.name === "orders")?.rowCount).toBe(168);

      for (const question of BUSINESS_QUESTION_NAMES) {
        expectNoRivalData(question, await answerBusinessQuestion(client, a, question, { from: null, to: null, limit: 50 }));
      }
      for (const question of COMPARISON_QUESTION_NAMES) {
        expectNoRivalData(question, await compareDesigns(client, a, question));
      }

      const filters = { from: null, to: null, customer: null, product: null, limit: 50, cursor: null };
      let page = await listOrders(client, a, filters);
      let seen = 0;
      for (;;) {
        expectNoRivalData("list_orders", page);
        seen += page.count;
        if (!page.nextCursor) break;
        page = await listOrders(client, a, { ...filters, cursor: page.nextCursor });
      }
      expect(seen).toBe(168);
      expect((await listOrders(client, a, { ...filters, customer: "rival" })).count).toBe(0);
      expect((await listOrders(client, a, { ...filters, product: "secret" })).count).toBe(0);

      for (const groupBy of SUMMARY_GROUPS) {
        const summary = await salesSummary(client, a, groupBy, { from: null, to: null, limit: 50 });
        expectNoRivalData(`get_sales_summary ${groupBy}`, summary);
        expect(summary.totals.orders, groupBy).toBe(168);
      }

      await expect(
        createOrder(client, a, {
          customerEmail: "rival@company-b.example",
          orderDate: null,
          items: [{ product: "Black Tea 950g", quantity: 1 }],
        }),
      ).rejects.toThrow(RecoverableToolError);
      await expect(
        createOrder(client, a, {
          customerEmail: "purchasing@bismillah-traders.example",
          orderDate: null,
          items: [{ product: "Rival Secret Product", quantity: 1 }],
        }),
      ).rejects.toThrow(RecoverableToolError);
    });
  }, 120_000);
});
