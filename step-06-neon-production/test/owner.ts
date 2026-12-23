import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { copyDemoCompany, type CopyResult } from "../scripts/demo-company.ts";
import { withConnection } from "../src/db";
import { inTenantTransaction, setTenant } from "../src/tenant";

/**
 * Test-only access to this run's throwaway database.
 *
 * The Worker reaches the database only as stockroom_connector, through its
 * Hyperdrive binding. These helpers connect as the OWNER role instead
 * (TEST_OWNER_DATABASE_URL, a binding only the tests have), which Neon gives
 * BYPASSRLS: tests use it to seed companies and, in the query check, to run
 * the tools' queries with row-level security out of the way.
 */
function ownerUrl(): string {
  const url = (env as unknown as { TEST_OWNER_DATABASE_URL?: string }).TEST_OWNER_DATABASE_URL;
  if (!url) {
    throw new Error("TEST_OWNER_DATABASE_URL is not set; database tests should have been skipped.");
  }
  return url;
}

export function asOwner<T>(work: (client: Client) => Promise<T>): Promise<T> {
  return withConnection(ownerUrl(), work);
}

/** Copy the demo company into `orgId`, as `npm run db:seed` does. */
export function seedDemo(orgId: string): Promise<CopyResult> {
  return asOwner((client) => copyDemoCompany(client, orgId));
}

/** Text that appears only in the rival company's rows. Any tool output containing it is a leak. */
export const RIVAL_MARKERS = ["Rival", "rival@company-b.example", "RIVAL-"];

/**
 * Give `orgId` a small, distinct dataset with a row in every business table,
 * each carrying a RIVAL marker, so a leak into another company's results is
 * easy to see.
 */
export function seedRival(orgId: string): Promise<void> {
  return asOwner((client) =>
    inTenantTransaction(client, orgId, async () => {
      await client.query(
        `insert into staging.flat_sales (org_id, row_number, order_number, order_date, customer_name,
           customer_email, customer_city, product_name, product_category, unit_price, quantity)
         values ($1, 1, 'RIVAL-0001', '2026-05-05', 'Rival Shop B', 'rival@company-b.example',
                 'Rival City', 'Rival Secret Product', 'Rival Only Category', '999.00', '7')`,
        [orgId],
      );
      await client.query(
        `insert into staging.order_lines_1nf (org_id, row_number, item_position, order_number, order_date,
           customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity)
         values ($1, 1, 1, 'RIVAL-0001', '2026-05-05', 'Rival Shop B', 'rival@company-b.example',
                 'Rival City', 'Rival Secret Product', 'Rival Only Category', 999, 7)`,
        [orgId],
      );
      await client.query(
        `insert into staging.orders_2nf (org_id, order_number, order_date, customer_name, customer_email, customer_city)
         values ($1, 'RIVAL-0001', '2026-05-05', 'Rival Shop B', 'rival@company-b.example', 'Rival City')`,
        [orgId],
      );
      await client.query(
        `insert into staging.products_2nf (org_id, product_name, product_category)
         values ($1, 'Rival Secret Product', 'Rival Only Category')`,
        [orgId],
      );
      await client.query(
        `insert into staging.order_lines_2nf (org_id, order_number, product_name, unit_price, quantity)
         values ($1, 'RIVAL-0001', 'Rival Secret Product', 999, 7)`,
        [orgId],
      );
      await client.query(
        `with category as (
           insert into public.categories (org_id, name) values ($1, 'Rival Only Category')
           returning category_id
         ), customer as (
           insert into public.customers (org_id, name, email, city)
           values ($1, 'Rival Shop B', 'rival@company-b.example', 'Rival City')
           returning customer_id
         ), product as (
           insert into public.products (org_id, category_id, name, list_price)
           select $1, category_id, 'Rival Secret Product', 999 from category
           returning product_id
         ), new_order as (
           insert into public.orders (org_id, order_number, customer_id, order_date)
           select $1, 'RIVAL-0001', customer_id, '2026-05-05' from customer
           returning order_id
         )
         insert into public.order_items (org_id, order_id, product_id, quantity, unit_price)
         select $1, order_id, product_id, 7, 999 from new_order, product`,
        [orgId],
      );
    }),
  );
}

/** Every table that holds a company's rows, as the policies name them. */
export const BUSINESS_TABLES = [
  "staging.flat_sales",
  "staging.order_lines_1nf",
  "staging.orders_2nf",
  "staging.products_2nf",
  "staging.order_lines_2nf",
  "public.categories",
  "public.customers",
  "public.products",
  "public.orders",
  "public.order_items",
] as const;

/** How many rows `orgId` has in each business table, counted by the owner. */
export function ownerCounts(orgId: string): Promise<Record<string, number>> {
  return asOwner(async (client) => {
    const counts: Record<string, number> = {};
    for (const table of BUSINESS_TABLES) {
      // The table name comes from the constant list above, never from input.
      const { rows } = await client.query<{ n: number }>(
        `select count(*)::int as n from ${table} where org_id = $1`,
        [orgId],
      );
      counts[table] = rows[0]?.n ?? 0;
    }
    return counts;
  });
}

/**
 * Act for `orgId` through the Worker's own path (Hyperdrive, as the
 * connector), run `work`, then ROLL BACK, so a test can try writes without
 * keeping them.
 */
export function asTenantRolledBack<T>(orgId: string, work: (client: Client) => Promise<T>): Promise<T> {
  return withConnection(env.HYPERDRIVE.connectionString, async (client) => {
    await client.query("begin");
    try {
      await setTenant(client, orgId);
      return await work(client);
    } finally {
      await client.query("rollback");
    }
  });
}
