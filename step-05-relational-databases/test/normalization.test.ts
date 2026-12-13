import { env } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";
import type { Client } from "pg";
import { withDatabase } from "../src/db";
import { copyDemoCompany, DEMO_ORG_ID } from "../scripts/demo-company.ts";

/**
 * The migrations, checked against this run's throwaway Neon database, which
 * the global setup migrated from db/migrations/. These run real SQL; they skip
 * when TEST_DATABASE_URL is not set.
 */
const testDatabaseName = inject("testDatabaseName");

/** The demo company's revenue, computed from a table's quantity and unit_price. */
const REVENUE_1NF = `select sum(quantity * unit_price)::text as revenue
                       from staging.order_lines_1nf where org_id = $1`;
const REVENUE_3NF = `select sum(quantity * unit_price)::text as revenue
                       from public.order_items where org_id = $1`;

async function one<T>(client: Client, sql: string, params: unknown[] = []): Promise<T> {
  const { rows } = await client.query(sql, params);
  return rows[0] as T;
}

/** Run a statement that must fail, inside a transaction that is always rolled back. */
async function expectRefused(sql: string, params: unknown[], pattern: RegExp): Promise<void> {
  await withDatabase(env, async (client) => {
    await client.query("begin");
    try {
      await expect(client.query(sql, params)).rejects.toThrow(pattern);
    } finally {
      await client.query("rollback");
    }
  });
}

describe.skipIf(testDatabaseName === "")("Step 05 migrations on Neon", () => {
  it("records the four migrations, in order", async () => {
    const names = await withDatabase(env, async (client) => {
      const { rows } = await client.query<{ name: string }>(
        "select name from public.schema_migrations order by name",
      );
      return rows.map((row) => row.name);
    });

    expect(names).toEqual([
      "0001_create_staging_flat_sales.sql",
      "0002_first_normal_form.sql",
      "0003_second_normal_form.sql",
      "0004_third_normal_form.sql",
    ]);
  });

  it("loads a year of flat sales with the spreadsheet's problems in it", async () => {
    const staging = await withDatabase(env, (client) =>
      one<{ rows: number; first: string; last: string; merged: number; bismillah_cities: number }>(
        client,
        `select count(*)::int as rows,
                min(order_date)::text as first,
                max(order_date)::text as last,
                count(*) filter (where product_name like '%, %')::int as merged,
                (select count(distinct customer_city)::int
                   from staging.flat_sales
                  where org_id = $1 and customer_name = 'Bismillah Traders'
                    and order_date >= '2026-07-01') as bismillah_cities
           from staging.flat_sales where org_id = $1`,
        [DEMO_ORG_ID],
      ),
    );

    expect(staging.rows).toBe(398);
    expect(staging.first >= "2025-12-01" && staging.last <= "2026-11-30").toBe(true);
    // Several products typed into one cell: the 1NF problem.
    expect(staging.merged).toBe(4);
    // After the move, the same customer still shows two cities: the update anomaly.
    expect(staging.bismillah_cities).toBe(2);
  });

  it("1NF: splits every multi-product cell without losing a line or a rupee", async () => {
    const result = await withDatabase(env, async (client) => ({
      lines: await one<{ count: number; listed: number }>(
        client,
        `select count(*)::int as count,
                count(*) filter (where product_name like '%,%')::int as listed
           from staging.order_lines_1nf where org_id = $1`,
        [DEMO_ORG_ID],
      ),
      split: await one<{ pieces: number }>(
        client,
        `select coalesce(sum(cardinality(string_to_array(product_name, ', '))), 0)::int as pieces
           from staging.flat_sales where org_id = $1`,
        [DEMO_ORG_ID],
      ),
    }));

    expect(result.lines.listed).toBe(0);
    expect(result.lines.count).toBe(result.split.pieces);
    expect(result.lines.count).toBe(402);
  });

  it("2NF: one row per order and per product, with one category per product", async () => {
    const counts = await withDatabase(env, (client) =>
      one<{ orders: number; products: number; dishwashing: string }>(
        client,
        `select (select count(*)::int from staging.orders_2nf where org_id = $1) as orders,
                (select count(*)::int from staging.products_2nf where org_id = $1) as products,
                (select product_category from staging.products_2nf
                  where org_id = $1 and product_name = 'Dishwashing Liquid 500ml') as dishwashing`,
        [DEMO_ORG_ID],
      ),
    );

    expect(counts.orders).toBe(168);
    expect(counts.products).toBe(20);
    expect(counts.dishwashing).toBe("Household");
  });

  it("3NF: every fact once, and the same revenue as the spreadsheet", async () => {
    const result = await withDatabase(env, async (client) => ({
      counts: await one<Record<string, number>>(
        client,
        `select (select count(*)::int from public.categories where org_id = $1) as categories,
                (select count(*)::int from public.customers where org_id = $1) as customers,
                (select count(*)::int from public.products where org_id = $1) as products,
                (select count(*)::int from public.orders where org_id = $1) as orders,
                (select count(*)::int from public.order_items where org_id = $1) as order_items`,
        [DEMO_ORG_ID],
      ),
      revenue1nf: await one<{ revenue: string }>(client, REVENUE_1NF, [DEMO_ORG_ID]),
      revenue3nf: await one<{ revenue: string }>(client, REVENUE_3NF, [DEMO_ORG_ID]),
      bismillah: await one<{ city: string }>(
        client,
        "select city from public.customers where org_id = $1 and name = 'Bismillah Traders'",
        [DEMO_ORG_ID],
      ),
      stapler: await one<{ list_price: string }>(
        client,
        "select list_price::text from public.products where org_id = $1 and name = 'Heavy-Duty Stapler'",
        [DEMO_ORG_ID],
      ),
    }));

    expect(result.counts).toEqual({
      categories: 5,
      customers: 15,
      products: 20,
      orders: 168,
      order_items: 402,
    });
    expect(result.revenue3nf.revenue).toBe(result.revenue1nf.revenue);
    // One customer, one city: the newest one the spreadsheet recorded.
    expect(result.bismillah.city).toBe("Rawalpindi");
    expect(result.stapler.list_price).toBe("2350.00");
  });

  it("keeps the price at the time of sale when the catalog price changes", async () => {
    const prices = await withDatabase(env, (client) =>
      one<{ distinct_sale_prices: number; list_price: string; latest_sale_price: string }>(
        client,
        `select count(distinct i.unit_price)::int as distinct_sale_prices,
                p.list_price::text as list_price,
                (array_agg(i.unit_price::text order by o.order_date desc))[1] as latest_sale_price
           from public.order_items i
           join public.orders o on o.org_id = i.org_id and o.order_id = i.order_id
           join public.products p on p.org_id = i.org_id and p.product_id = i.product_id
          where i.org_id = $1 and p.name = 'Black Tea 950g'
          group by p.list_price`,
        [DEMO_ORG_ID],
      ),
    );

    // Sold at 1450.00 before June and 1560.00 after; the catalog shows 1560.00.
    expect(prices.distinct_sale_prices).toBe(2);
    expect(prices.list_price).toBe("1560.00");
    expect(prices.latest_sale_price).toBe("1560.00");
  });
});

describe.skipIf(testDatabaseName === "")("Step 05 constraints on Neon", () => {
  it("refuses an order line with a quantity of zero or less", async () => {
    await expectRefused(
      `insert into public.order_items (org_id, order_id, product_id, quantity, unit_price)
       select org_id, order_id, product_id, -3, unit_price
         from public.order_items where org_id = $1 limit 1
       on conflict do nothing`,
      [DEMO_ORG_ID],
      /check constraint/,
    );
  });

  it("refuses an order line that points at another company's order", async () => {
    await expectRefused(
      `insert into public.order_items (org_id, order_id, product_id, quantity, unit_price)
       select 'another-company', order_id, product_id, 1, unit_price
         from public.order_items where org_id = $1 limit 1`,
      [DEMO_ORG_ID],
      /foreign key constraint/,
    );
  });

  it("refuses to delete a customer who still has orders, keeping the history", async () => {
    await expectRefused(
      "delete from public.customers where org_id = $1 and name = 'Bismillah Traders'",
      [DEMO_ORG_ID],
      /foreign key constraint/,
    );
  });

  it("refuses a second customer with the same email in the same company", async () => {
    await expectRefused(
      `insert into public.customers (org_id, name, email, city)
       select org_id, 'Copy of ' || name, email, city
         from public.customers where org_id = $1 limit 1`,
      [DEMO_ORG_ID],
      /duplicate key/,
    );
  });

  it("refuses an email that is not an address", async () => {
    await expectRefused(
      "insert into public.customers (org_id, name, email, city) values ($1, 'No Email Shop', 'not-an-email', 'Lahore')",
      [DEMO_ORG_ID],
      /check constraint/,
    );
  });
});

describe.skipIf(testDatabaseName === "")("Step 05 demo company seed on Neon", () => {
  it("copies the demo data into a company, once, with the same totals", async () => {
    const orgId = `test-org-${crypto.randomUUID()}`;

    const result = await withDatabase(env, async (client) => {
      const copied = await copyDemoCompany(client, orgId);
      const again = await copyDemoCompany(client, orgId).then(
        () => "copied twice",
        (error: Error) => error.message,
      );
      return {
        copied,
        again,
        demoRevenue: await one<{ revenue: string }>(client, REVENUE_3NF, [DEMO_ORG_ID]),
        copyRevenue: await one<{ revenue: string }>(client, REVENUE_3NF, [orgId]),
        demoOrders: await one<{ count: number }>(
          client,
          "select count(*)::int as count from public.orders where org_id = $1",
          [DEMO_ORG_ID],
        ),
      };
    });

    expect(result.copied).toEqual({
      flatSales: 398,
      categories: 5,
      customers: 15,
      products: 20,
      orders: 168,
      orderItems: 402,
    });
    expect(result.again).toMatch(/already has sales data/);
    expect(result.copyRevenue.revenue).toBe(result.demoRevenue.revenue);
    // The demo company itself is unchanged.
    expect(result.demoOrders.count).toBe(168);
  });

  it("refuses to copy the demo company onto itself", async () => {
    await expect(
      withDatabase(env, (client) => copyDemoCompany(client, DEMO_ORG_ID)),
    ).rejects.toThrow(/already has the demo data/);
  });
});
