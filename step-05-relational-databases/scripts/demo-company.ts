import type { Client } from "pg";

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

/**
 * Copy the demo company's sales data into `targetOrgId`, in one transaction.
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
    const existing = await client.query<{ rows: number }>(
      `select (select count(*) from staging.flat_sales where org_id = $1)
            + (select count(*) from public.customers where org_id = $1) as rows`,
      [orgId],
    );
    if (Number(existing.rows[0]?.rows ?? 0) > 0) {
      throw new Error(`Company ${orgId} already has sales data; nothing was copied.`);
    }

    const params = [orgId, DEMO_ORG_ID];

    const flatSales = await client.query(
      `insert into staging.flat_sales (
         org_id, row_number, order_number, order_date, customer_name, customer_email,
         customer_city, product_name, product_category, unit_price, quantity)
       select $1, row_number, order_number, order_date, customer_name, customer_email,
              customer_city, product_name, product_category, unit_price, quantity
         from staging.flat_sales
        where org_id = $2`,
      params,
    );

    const categories = await client.query(
      `insert into public.categories (org_id, name)
       select $1, name from public.categories where org_id = $2 order by category_id`,
      params,
    );

    const customers = await client.query(
      `insert into public.customers (org_id, name, email, city)
       select $1, name, email, city from public.customers where org_id = $2 order by customer_id`,
      params,
    );

    const products = await client.query(
      `insert into public.products (org_id, category_id, name, list_price)
       select $1, target_category.category_id, p.name, p.list_price
         from public.products p
         join public.categories demo_category
           on demo_category.org_id = p.org_id and demo_category.category_id = p.category_id
         join public.categories target_category
           on target_category.org_id = $1 and target_category.name = demo_category.name
        where p.org_id = $2
        order by p.product_id`,
      params,
    );

    const orders = await client.query(
      `insert into public.orders (org_id, order_number, customer_id, order_date)
       select $1, o.order_number, target_customer.customer_id, o.order_date
         from public.orders o
         join public.customers demo_customer
           on demo_customer.org_id = o.org_id and demo_customer.customer_id = o.customer_id
         join public.customers target_customer
           on target_customer.org_id = $1 and target_customer.email = demo_customer.email
        where o.org_id = $2
        order by o.order_id`,
      params,
    );

    const orderItems = await client.query(
      `insert into public.order_items (org_id, order_id, product_id, quantity, unit_price)
       select $1, target_order.order_id, target_product.product_id, i.quantity, i.unit_price
         from public.order_items i
         join public.orders demo_order
           on demo_order.org_id = i.org_id and demo_order.order_id = i.order_id
         join public.orders target_order
           on target_order.org_id = $1 and target_order.order_number = demo_order.order_number
         join public.products demo_product
           on demo_product.org_id = i.org_id and demo_product.product_id = i.product_id
         join public.products target_product
           on target_product.org_id = $1 and target_product.name = demo_product.name
        where i.org_id = $2`,
      params,
    );

    await client.query("commit");

    return {
      flatSales: flatSales.rowCount ?? 0,
      categories: categories.rowCount ?? 0,
      customers: customers.rowCount ?? 0,
      products: products.rowCount ?? 0,
      orders: orders.rowCount ?? 0,
      orderItems: orderItems.rowCount ?? 0,
    };
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
}
