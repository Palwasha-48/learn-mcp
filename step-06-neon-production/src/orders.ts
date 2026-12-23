import type { Client } from "pg";
import { z } from "zod/v4";
import { answerBusinessQuestion, type BusinessQuestionName } from "./sales";

/**
 * The fixed SQL behind list_orders, get_sales_summary and create_order.
 *
 * Like src/sales.ts: the model never writes SQL, every value is a $n
 * parameter, and every query filters on org_id = $1 (the company from the
 * token) even though row-level security filters again underneath. The
 * functions take an open client that forTenant (src/tenant.ts) has already put
 * in a transaction for that company.
 */

/** A mistake the model can fix: returned to it as a tool error, and the transaction rolls back. */
export class RecoverableToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecoverableToolError";
  }
}

// ---------------------------------------------------------------------------
// list_orders
// ---------------------------------------------------------------------------

export interface ListOrdersFilters {
  from: string | null;
  to: string | null;
  /** Part of a customer's name or email, matched case-insensitively. */
  customer: string | null;
  /** Part of a product's name: orders with at least one line for it. */
  product: string | null;
  limit: number;
  cursor: string | null;
}

const orderSummarySchema = z.object({
  orderNumber: z.string(),
  orderDate: z.string().describe("YYYY-MM-DD"),
  customer: z.string(),
  customerEmail: z.string(),
  city: z.string(),
  lines: z.number().int(),
  units: z.number().int(),
  total: z.number().describe("Order total at the prices charged on the day."),
});

export const listOrdersOutputSchema = z.object({
  count: z.number().int().nonnegative().describe("Orders on this page."),
  orders: z.array(orderSummarySchema).describe("Newest first."),
  nextCursor: z
    .string()
    .nullable()
    .describe("Pass this as cursor, with the same filters, for the next page; null on the last page."),
});

export type ListOrdersResult = z.infer<typeof listOrdersOutputSchema>;

/** Where the next page starts: just after this order in date-then-id order. */
interface CursorPosition {
  date: string;
  id: number;
}

function encodeCursor(position: CursorPosition): string {
  return btoa(JSON.stringify([position.date, position.id]))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function decodeCursor(cursor: string): CursorPosition {
  try {
    const base64 = cursor.replaceAll("-", "+").replaceAll("_", "/");
    const [date, id] = JSON.parse(atob(base64)) as unknown[];
    if (typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isSafeInteger(id)) {
      return { date, id: id as number };
    }
  } catch {
    // Fall through to the same error as a well-formed but wrong cursor.
  }
  throw new RecoverableToolError(
    "That cursor is not valid. Call list_orders again without a cursor to start from the newest order.",
  );
}

/** Escape LIKE's wildcards, so "50%" matches the text "50%", not everything. */
function containsPattern(text: string | null): string | null {
  return text === null ? null : `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

const LIST_ORDERS_SQL = `
  select o.order_id::int as id,
         o.order_number,
         o.order_date::text as order_date,
         cu.name as customer,
         cu.email as customer_email,
         cu.city,
         count(*)::int as lines,
         sum(i.quantity)::int as units,
         round(sum(i.quantity * i.unit_price), 2)::float8 as total
    from public.orders o
    join public.customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
    join public.order_items i on i.org_id = o.org_id and i.order_id = o.order_id
   where o.org_id = $1
     and ($2::date is null or o.order_date >= $2::date)
     and ($3::date is null or o.order_date <= $3::date)
     and ($4::text is null or cu.name ilike $4 or cu.email ilike $4)
     and ($5::text is null or exists (
           select 1
             from public.order_items pi
             join public.products p on p.org_id = pi.org_id and p.product_id = pi.product_id
            where pi.org_id = o.org_id and pi.order_id = o.order_id and p.name ilike $5))
     and ($6::date is null or (o.order_date, o.order_id) < ($6::date, $7::bigint))
   group by o.order_id, o.order_number, o.order_date, cu.name, cu.email, cu.city
   order by o.order_date desc, o.order_id desc
   limit $8`;

/**
 * One page of orders, newest first. Keyset ("cursor") pagination: the cursor
 * remembers the last order's date and id, so the next page starts right after
 * it, and an order added meanwhile never makes a page skip or repeat a row.
 */
export async function listOrders(
  client: Client,
  orgId: string,
  filters: ListOrdersFilters,
): Promise<ListOrdersResult> {
  const after = filters.cursor === null ? null : decodeCursor(filters.cursor);

  const { rows } = await client.query<{
    id: number;
    order_number: string;
    order_date: string;
    customer: string;
    customer_email: string;
    city: string;
    lines: number;
    units: number;
    total: number;
  }>(LIST_ORDERS_SQL, [
    orgId,
    filters.from,
    filters.to,
    containsPattern(filters.customer),
    containsPattern(filters.product),
    after?.date ?? null,
    after?.id ?? null,
    // One extra row tells us whether there is another page.
    filters.limit + 1,
  ]);

  const page = rows.slice(0, filters.limit);
  const last = page.at(-1);
  return {
    count: page.length,
    orders: page.map((row) => ({
      orderNumber: row.order_number,
      orderDate: row.order_date,
      customer: row.customer,
      customerEmail: row.customer_email,
      city: row.city,
      lines: row.lines,
      units: row.units,
      total: row.total,
    })),
    nextCursor:
      rows.length > filters.limit && last ? encodeCursor({ date: last.order_date, id: last.id }) : null,
  };
}

/**
 * The page as text. It repeats the cursor and the customer emails, because some
 * clients show the model only this text and not structuredContent.
 */
export function listOrdersSummary(result: ListOrdersResult): string {
  if (result.count === 0) {
    return "No orders matched.";
  }
  const lines = result.orders.map(
    (order) =>
      `- ${order.orderNumber} | ${order.orderDate} | ${order.customer} <${order.customerEmail}> (${order.city}) | ${order.lines} lines, ${order.units} units | ${order.total.toFixed(2)}`,
  );
  const more = result.nextCursor
    ? `More orders match. For the next page, call list_orders again with the same filters and cursor: "${result.nextCursor}"`
    : "That is the last page.";
  return [`${result.count} orders, newest first:`, ...lines, more].join("\n");
}

// ---------------------------------------------------------------------------
// get_sales_summary
// ---------------------------------------------------------------------------

export const SUMMARY_GROUPS = ["month", "product", "customer"] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

/** Each grouping reuses the matching step 05 business question. */
const GROUP_QUESTIONS: Record<SummaryGroup, BusinessQuestionName> = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "best_customers",
};

export const salesSummaryOutputSchema = z.object({
  groupBy: z.enum(SUMMARY_GROUPS),
  from: z.string().nullable(),
  to: z.string().nullable(),
  totals: z.object({
    orders: z.number().int(),
    units: z.number().int(),
    revenue: z.number(),
  }),
  groupCount: z.number().int().nonnegative().describe("Groups returned (at most limit)."),
  groups: z
    .array(z.record(z.string(), z.union([z.string(), z.number(), z.null()])))
    .describe("Months in date order; products and customers by revenue, highest first."),
});

export type SalesSummary = z.infer<typeof salesSummaryOutputSchema>;

export async function salesSummary(
  client: Client,
  orgId: string,
  groupBy: SummaryGroup,
  filters: { from: string | null; to: string | null; limit: number },
): Promise<SalesSummary> {
  const totals = await client.query<{ orders: number; units: number; revenue: number }>(
    `select count(distinct o.order_id)::int as orders,
            coalesce(sum(i.quantity), 0)::int as units,
            coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::float8 as revenue
       from public.orders o
       join public.order_items i on i.org_id = o.org_id and i.order_id = o.order_id
      where o.org_id = $1
        and ($2::date is null or o.order_date >= $2::date)
        and ($3::date is null or o.order_date <= $3::date)`,
    [orgId, filters.from, filters.to],
  );

  const answer = await answerBusinessQuestion(client, orgId, GROUP_QUESTIONS[groupBy], filters);
  const row = totals.rows[0] ?? { orders: 0, units: 0, revenue: 0 };
  return {
    groupBy,
    from: filters.from,
    to: filters.to,
    totals: row,
    groupCount: answer.rowCount,
    groups: answer.rows,
  };
}

export function salesSummaryText(summary: SalesSummary): string {
  const range =
    summary.from || summary.to ? ` from ${summary.from ?? "the start"} to ${summary.to ?? "the latest order"}` : "";
  const header = `Sales${range}: ${summary.totals.orders} orders, ${summary.totals.units} units, revenue ${summary.totals.revenue.toFixed(2)}.`;
  if (summary.groupCount === 0) {
    return `${header}\nNo sales in that range.`;
  }
  const columns = Object.keys(summary.groups[0] ?? {});
  return [
    header,
    `By ${summary.groupBy}:`,
    `| ${columns.join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`,
    ...summary.groups.map((group) => `| ${columns.map((column) => String(group[column] ?? "")).join(" | ")} |`),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// create_order
// ---------------------------------------------------------------------------

export interface NewOrder {
  customerEmail: string;
  orderDate: string | null;
  items: Array<{ product: string; quantity: number }>;
}

export const createOrderOutputSchema = z.object({
  orderNumber: z.string(),
  orderDate: z.string(),
  customer: z.string(),
  items: z.array(
    z.object({
      product: z.string(),
      quantity: z.number().int(),
      unitPrice: z.number().describe("The product's list price when the order was made, kept on the line."),
      lineTotal: z.number(),
    }),
  ),
  total: z.number(),
});

export type CreatedOrder = z.infer<typeof createOrderOutputSchema>;

/** A new order number: the date plus random letters, unique within the company. */
function newOrderNumber(): string {
  const random = crypto.getRandomValues(new Uint8Array(4));
  const suffix = Array.from(random, (byte) => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
  const today = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  return `SO-${today}-${suffix}`;
}

/**
 * Record one order and its lines, inside the caller's transaction, so either
 * everything is saved or nothing is. Each line copies the product's current
 * list price into unit_price (the copy on purpose from step 05).
 *
 * "Not found" reads the same whether a customer or product doesn't exist or
 * belongs to another company: row-level security makes both look like zero
 * rows, and the message never says which.
 */
export async function createOrder(client: Client, orgId: string, order: NewOrder): Promise<CreatedOrder> {
  const customer = await client.query<{ customer_id: string; name: string }>(
    "select customer_id::text, name from public.customers where org_id = $1 and lower(email) = lower($2)",
    [orgId, order.customerEmail],
  );
  const found = customer.rows[0];
  if (!found) {
    throw new RecoverableToolError(
      `No customer with the email ${order.customerEmail} was found. Check the email with list_orders (each order shows its customer's email) and try again.`,
    );
  }

  const names = order.items.map((item) => item.product);
  const products = await client.query<{ product_id: string; name: string; list_price: string }>(
    `select product_id::text, name, list_price::text
       from public.products
      where org_id = $1 and lower(name) = any(select lower(n) from unnest($2::text[]) as n)`,
    [orgId, names],
  );
  const byName = new Map(products.rows.map((row) => [row.name.toLowerCase(), row]));
  const missing = names.filter((name) => !byName.has(name.toLowerCase()));
  if (missing.length > 0) {
    throw new RecoverableToolError(
      `No product named ${missing.map((name) => `"${name}"`).join(", ")} was found. Use the exact product names that answer_business_question with top_products lists, and try again.`,
    );
  }

  const orderNumber = newOrderNumber();
  const inserted = await client.query<{ order_id: string; order_date: string }>(
    `insert into public.orders (org_id, order_number, customer_id, order_date)
     values ($1, $2, $3::bigint, coalesce($4::date, current_date))
     returning order_id::text, order_date::text`,
    [orgId, orderNumber, found.customer_id, order.orderDate],
  );
  const created = inserted.rows[0];
  if (!created) {
    throw new Error("The order insert returned no row.");
  }

  const lineProducts = order.items.map((item) => byName.get(item.product.toLowerCase())?.product_id ?? "");
  const lines = await client.query<{ name: string; quantity: number; unit_price: number; line_total: number }>(
    `with new_lines as (
       insert into public.order_items (org_id, order_id, product_id, quantity, unit_price)
       select $1, $2::bigint, p.product_id, line.quantity, p.list_price
         from unnest($3::bigint[], $4::int[]) with ordinality as line(product_id, quantity, position)
         join public.products p on p.org_id = $1 and p.product_id = line.product_id
        order by line.position
       returning product_id, quantity, unit_price
     )
     select p.name, l.quantity, l.unit_price::float8 as unit_price,
            round(l.quantity * l.unit_price, 2)::float8 as line_total
       from new_lines l
       join public.products p on p.org_id = $1 and p.product_id = l.product_id
      order by p.name`,
    [orgId, created.order_id, lineProducts, order.items.map((item) => item.quantity)],
  );

  if (lines.rows.length !== order.items.length) {
    // Something changed between the lookup and the insert; roll it all back.
    throw new RecoverableToolError("The order could not be saved completely, so nothing was saved. Try again.");
  }

  const items = lines.rows.map((row) => ({
    product: row.name,
    quantity: row.quantity,
    unitPrice: row.unit_price,
    lineTotal: row.line_total,
  }));
  return {
    orderNumber,
    orderDate: created.order_date,
    customer: found.name,
    items,
    total: Math.round(items.reduce((sum, item) => sum + item.lineTotal, 0) * 100) / 100,
  };
}

export function createdOrderText(order: CreatedOrder): string {
  return [
    `Created order ${order.orderNumber} for ${order.customer} on ${order.orderDate}:`,
    ...order.items.map(
      (item) => `- ${item.product}: ${item.quantity} × ${item.unitPrice.toFixed(2)} = ${item.lineTotal.toFixed(2)}`,
    ),
    `Total ${order.total.toFixed(2)}.`,
  ].join("\n");
}
