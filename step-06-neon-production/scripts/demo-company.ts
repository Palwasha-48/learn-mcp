import type { Client } from "pg";
import { setTenant } from "../src/tenant.ts";

/**
 * The sample company the migrations load. Its rows are the starting data; the
 * seed script copies them into a real company so a signed-in user sees them.
 */
export const DEMO_ORG_ID = "demo";

export interface CopyResult {
  flatSales: number;
  categories: number;
  customers: number;
  products: number;
  orders: number;
  orderItems: number;
}

type Row = Record<string, string>;

/**
 * Copy the demo company's sales data into `targetOrgId`, in one transaction.
 *
 * Row-level security is forced on every business table, so this sets the
 * company the same way the Worker does (setTenant, from src/tenant.ts): it
 * reads the demo rows while acting for the demo company, then switches to the
 * target company and writes them. It never relies on the role it runs as
 * bypassing the policies. Within one transaction the last set_config wins, and
 * both end at COMMIT.
 *
 * New rows get new generated ids, so they are matched by their natural keys
 * (category name, customer email, product name, order number), which are
 * unique within a company. It refuses to copy into a company that already has
 * sales data, rather than mixing or duplicating rows.
 *
 * This file imports no Node modules, so the Workers tests can call it too.
 */
export async function copyDemoCompany(client: Client, targetOrgId: string): Promise<CopyResult> {
  const orgId = targetOrgId.trim();
  if (orgId.length === 0 || orgId.length > 200) {
    throw new Error("Give the company ID (orgId) to copy the demo data into.");
  }
  if (orgId === DEMO_ORG_ID) {
    throw new Error("The demo company already has the demo data.");
  }

  await client.query("begin");
  try {
    // 1. Act for the target company: is it empty?
    await setTenant(client, orgId);
    const existing = await client.query<{ rows: number }>(
      `select (select count(*) from staging.flat_sales where org_id = $1)
            + (select count(*) from public.customers where org_id = $1) as rows`,
      [orgId],
    );
    if (Number(existing.rows[0]?.rows ?? 0) > 0) {
      throw new Error(`Company ${orgId} already has sales data; nothing was copied.`);
    }

    // 2. Act for the demo company: read its rows.
    await setTenant(client, DEMO_ORG_ID);
    const read = async (sql: string) => (await client.query<Row>(sql, [DEMO_ORG_ID])).rows;
    const flat = await read(
      `select row_number::text, order_number, order_date::text, customer_name, customer_email,
              customer_city, product_name, product_category, unit_price, quantity
         from staging.flat_sales where org_id = $1 order by row_number`,
    );
    const categories = await read("select name from public.categories where org_id = $1 order by category_id");
    const customers = await read(
      "select name, email, city from public.customers where org_id = $1 order by customer_id",
    );
    const products = await read(
      `select p.name, c.name as category, p.list_price::text as list_price
         from public.products p
         join public.categories c on c.org_id = p.org_id and c.category_id = p.category_id
        where p.org_id = $1 order by p.product_id`,
    );
    const orders = await read(
      `select o.order_number, cu.email, o.order_date::text as order_date
         from public.orders o
         join public.customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
        where o.org_id = $1 order by o.order_id`,
    );
    const items = await read(
      `select o.order_number, p.name as product, i.quantity::text as quantity, i.unit_price::text as unit_price
         from public.order_items i
         join public.orders o on o.org_id = i.org_id and o.order_id = i.order_id
         join public.products p on p.org_id = i.org_id and p.product_id = i.product_id
        where i.org_id = $1 order by o.order_id, p.name`,
    );

    // 3. Act for the target company again: write them. Each insert passes the
    //    rows as parallel arrays and unnests them, so it is one statement per
    //    table, every value a parameter.
    await setTenant(client, orgId);
    const column = (rows: Row[], name: string) => rows.map((row) => row[name] ?? null);

    const flatSales = await client.query(
      `insert into staging.flat_sales (
         org_id, row_number, order_number, order_date, customer_name, customer_email,
         customer_city, product_name, product_category, unit_price, quantity)
       select $1, r.*
         from unnest($2::int[], $3::text[], $4::date[], $5::text[], $6::text[], $7::text[],
                     $8::text[], $9::text[], $10::text[], $11::text[]) as r`,
      [
        orgId,
        ...[
          "row_number",
          "order_number",
          "order_date",
          "customer_name",
          "customer_email",
          "customer_city",
          "product_name",
          "product_category",
          "unit_price",
          "quantity",
        ].map((name) => column(flat, name)),
      ],
    );

    const categoryRows = await client.query(
      "insert into public.categories (org_id, name) select $1, unnest($2::text[])",
      [orgId, column(categories, "name")],
    );

    const customerRows = await client.query(
      `insert into public.customers (org_id, name, email, city)
       select $1, c.name, c.email, c.city
         from unnest($2::text[], $3::text[], $4::text[]) with ordinality as c(name, email, city, n)
        order by c.n`,
      [orgId, column(customers, "name"), column(customers, "email"), column(customers, "city")],
    );

    const productRows = await client.query(
      `insert into public.products (org_id, category_id, name, list_price)
       select $1, c.category_id, p.name, p.list_price
         from unnest($2::text[], $3::text[], $4::numeric[]) with ordinality as p(name, category, list_price, n)
         join public.categories c on c.org_id = $1 and c.name = p.category
        order by p.n`,
      [orgId, column(products, "name"), column(products, "category"), column(products, "list_price")],
    );

    const orderRows = await client.query(
      `insert into public.orders (org_id, order_number, customer_id, order_date)
       select $1, o.order_number, c.customer_id, o.order_date
         from unnest($2::text[], $3::text[], $4::date[]) with ordinality as o(order_number, email, order_date, n)
         join public.customers c on c.org_id = $1 and c.email = o.email
        order by o.n`,
      [orgId, column(orders, "order_number"), column(orders, "email"), column(orders, "order_date")],
    );

    const itemRows = await client.query(
      `insert into public.order_items (org_id, order_id, product_id, quantity, unit_price)
       select $1, o.order_id, p.product_id, i.quantity, i.unit_price
         from unnest($2::text[], $3::text[], $4::int[], $5::numeric[]) as i(order_number, product, quantity, unit_price)
         join public.orders o on o.org_id = $1 and o.order_number = i.order_number
         join public.products p on p.org_id = $1 and p.name = i.product`,
      [
        orgId,
        column(items, "order_number"),
        column(items, "product"),
        column(items, "quantity"),
        column(items, "unit_price"),
      ],
    );

    const result: CopyResult = {
      flatSales: flatSales.rowCount ?? 0,
      categories: categoryRows.rowCount ?? 0,
      customers: customerRows.rowCount ?? 0,
      products: productRows.rowCount ?? 0,
      orders: orderRows.rowCount ?? 0,
      orderItems: itemRows.rowCount ?? 0,
    };

    // Every row read must have been written; a join that dropped one means
    // the copy is incomplete, so keep nothing.
    const expected: CopyResult = {
      flatSales: flat.length,
      categories: categories.length,
      customers: customers.length,
      products: products.length,
      orders: orders.length,
      orderItems: items.length,
    };
    for (const key of Object.keys(expected) as Array<keyof CopyResult>) {
      if (result[key] !== expected[key]) {
        throw new Error(`Copied ${result[key]} of ${expected[key]} ${key}; nothing was kept.`);
      }
    }

    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
}
