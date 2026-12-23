import type { Client } from "pg";
import { z } from "zod/v4";

/**
 * The fixed SQL behind the three read-only sales tools.
 *
 * The model never writes SQL. It picks a question from an enum and may give a
 * few typed filters (dates, a row limit); each question maps to a query written
 * and reviewed here, and every value reaches Postgres as a parameter ($1, $2…),
 * never pasted into the SQL text. Every query on business rows filters on
 * org_id = $1, the company from the verified token, so a caller only ever sees
 * their own company. Step 6 adds row-level security underneath as a second
 * guard.
 */

// ---------------------------------------------------------------------------
// describe_schema
// ---------------------------------------------------------------------------

/** The tables the tools use, in the order a person would read them. */
export const SALES_TABLES = ["customers", "categories", "products", "orders", "order_items"] as const;

export const describeSchemaOutputSchema = z.object({
  tables: z
    .array(
      z.object({
        name: z.string().describe("Table name, in the public schema."),
        description: z.string().describe("What one row of this table is."),
        rowCount: z.number().int().describe("Rows in this table for the caller's company."),
        primaryKey: z.array(z.string()).describe("Columns of the primary key, in order."),
        uniqueKeys: z.array(z.array(z.string())).describe("Other column sets that are unique."),
        foreignKeys: z
          .array(
            z.object({
              columns: z.array(z.string()),
              referencesTable: z.string(),
              referencesColumns: z.array(z.string()),
            }),
          )
          .describe("Columns that must match a row in another table."),
        checks: z.array(z.string()).describe("CHECK constraints, as SQL."),
        columns: z.array(
          z.object({
            name: z.string(),
            type: z.string(),
            nullable: z.boolean(),
          }),
        ),
      }),
    )
    .describe("The normalized (3NF) sales tables."),
  notes: z.array(z.string()).describe("Design points worth explaining to the user."),
});

export type SchemaDescription = z.infer<typeof describeSchemaOutputSchema>;

const DESIGN_NOTES = [
  "Every table starts its primary key with org_id, the company that owns the row, and every foreign key includes org_id, so a row can never point at another company's row.",
  "order_items.unit_price is a copy on purpose: it is the price on the day of the sale, so raising products.list_price never changes past revenue.",
  "The flat spreadsheet these tables came from is kept as staging.flat_sales; compare_designs shows what goes wrong in it.",
];

/**
 * Read the design from Postgres's own catalog rather than from a hand-written
 * copy, so the answer always matches the live schema.
 */
export async function describeSchema(client: Client, orgId: string): Promise<SchemaDescription> {
  const tables = [...SALES_TABLES];

  const columns = await client.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
    `select table_name, column_name, data_type, is_nullable
       from information_schema.columns
      where table_schema = 'public' and table_name = any($1::text[])
      order by table_name, ordinal_position`,
    [tables],
  );

  // pg_constraint lists keys with their columns in key order (conkey).
  const constraints = await client.query<{
    table_name: string;
    contype: string;
    columns: string[];
    ref_table: string | null;
    ref_columns: string[] | null;
    definition: string;
  }>(
    `select rel.relname as table_name,
            c.contype::text as contype,
            array(select a.attname::text
                    from unnest(c.conkey) with ordinality k(attnum, n)
                    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
                   order by k.n) as columns,
            ref.relname::text as ref_table,
            case when c.confrelid = 0 then null else
              array(select a.attname::text
                      from unnest(c.confkey) with ordinality k(attnum, n)
                      join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.attnum
                     order by k.n) end as ref_columns,
            pg_get_constraintdef(c.oid) as definition
       from pg_constraint c
       join pg_class rel on rel.oid = c.conrelid
       join pg_namespace ns on ns.oid = rel.relnamespace
       left join pg_class ref on ref.oid = c.confrelid
      where ns.nspname = 'public' and rel.relname = any($1::text[])
        and c.contype in ('p', 'u', 'f', 'c')
      order by rel.relname, c.contype, c.conname`,
    [tables],
  );

  const comments = await client.query<{ table_name: string; description: string | null }>(
    `select c.relname as table_name, obj_description(c.oid, 'pg_class') as description
       from pg_class c
       join pg_namespace ns on ns.oid = c.relnamespace
      where ns.nspname = 'public' and c.relname = any($1::text[])`,
    [tables],
  );

  // Each count is a fixed query; the table name comes from SALES_TABLES, never input.
  const counts = await client.query<Record<(typeof SALES_TABLES)[number], number>>(
    `select (select count(*)::int from public.customers where org_id = $1) as customers,
            (select count(*)::int from public.categories where org_id = $1) as categories,
            (select count(*)::int from public.products where org_id = $1) as products,
            (select count(*)::int from public.orders where org_id = $1) as orders,
            (select count(*)::int from public.order_items where org_id = $1) as order_items`,
    [orgId],
  );
  const rowCounts = counts.rows[0];

  return {
    tables: tables.map((name) => {
      const own = constraints.rows.filter((row) => row.table_name === name);
      return {
        name,
        description: comments.rows.find((row) => row.table_name === name)?.description ?? "",
        rowCount: rowCounts?.[name] ?? 0,
        primaryKey: own.find((row) => row.contype === "p")?.columns ?? [],
        uniqueKeys: own.filter((row) => row.contype === "u").map((row) => row.columns),
        foreignKeys: own
          .filter((row) => row.contype === "f")
          .map((row) => ({
            columns: row.columns,
            referencesTable: row.ref_table ?? "",
            referencesColumns: row.ref_columns ?? [],
          })),
        checks: own.filter((row) => row.contype === "c").map((row) => row.definition),
        columns: columns.rows
          .filter((row) => row.table_name === name)
          .map((row) => ({ name: row.column_name, type: row.data_type, nullable: row.is_nullable === "YES" })),
      };
    }),
    notes: DESIGN_NOTES,
  };
}

export function schemaSummary(schema: SchemaDescription): string {
  const lines = schema.tables.map((table) => {
    const fks = table.foreignKeys
      .map((fk) => `(${fk.columns.join(", ")}) → ${fk.referencesTable}`)
      .join("; ");
    return (
      `- ${table.name} (${table.rowCount} rows): ${table.description} ` +
      `Primary key (${table.primaryKey.join(", ")})` +
      (fks ? `; foreign keys ${fks}` : "") +
      `. Columns: ${table.columns.map((column) => column.name).join(", ")}.`
    );
  });
  return ["The sales data is in five normalized tables:", ...lines, "", ...schema.notes].join("\n");
}

// ---------------------------------------------------------------------------
// answer_business_question
// ---------------------------------------------------------------------------

/** A value in a result row: numbers for counts and money, text otherwise. */
const cellSchema = z.union([z.string(), z.number(), z.null()]);
type Cell = z.infer<typeof cellSchema>;
type ResultRow = Record<string, Cell>;

export interface QuestionFilters {
  from: string | null;
  to: string | null;
  limit: number;
}

interface BusinessQuestion {
  description: string;
  /** Fixed SQL. $1 is always the company, $2 and $3 the date range, $4 the limit. */
  sql: string;
}

// Shared fragments. They are constants, never built from input.
const ORDER_IN_RANGE = `($2::date is null or o.order_date >= $2::date)
               and ($3::date is null or o.order_date <= $3::date)`;
const LINE_REVENUE = "i.quantity * i.unit_price";

export const BUSINESS_QUESTIONS = {
  monthly_revenue: {
    description: "Revenue, orders and units sold for each month.",
    sql: `select to_char(date_trunc('month', o.order_date), 'YYYY-MM') as month,
                 count(distinct o.order_id)::int as orders,
                 sum(i.quantity)::int as units,
                 round(sum(${LINE_REVENUE}), 2)::float8 as revenue
            from public.orders o
            join public.order_items i on i.org_id = o.org_id and i.order_id = o.order_id
           where o.org_id = $1 and ${ORDER_IN_RANGE}
           group by 1
           order by 1
           limit $4`,
  },
  top_products: {
    description: "Products ranked by revenue, with units sold.",
    sql: `select p.name as product, c.name as category,
                 sum(i.quantity)::int as units,
                 round(sum(${LINE_REVENUE}), 2)::float8 as revenue
            from public.order_items i
            join public.orders o on o.org_id = i.org_id and o.order_id = i.order_id
            join public.products p on p.org_id = i.org_id and p.product_id = i.product_id
            join public.categories c on c.org_id = p.org_id and c.category_id = p.category_id
           where i.org_id = $1 and ${ORDER_IN_RANGE}
           group by p.name, c.name
           order by revenue desc, product
           limit $4`,
  },
  best_customers: {
    description: "Customers ranked by revenue, with their order count and city.",
    sql: `select cu.name as customer, cu.city,
                 count(distinct o.order_id)::int as orders,
                 round(sum(${LINE_REVENUE}), 2)::float8 as revenue
            from public.orders o
            join public.customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
            join public.order_items i on i.org_id = o.org_id and i.order_id = o.order_id
           where o.org_id = $1 and ${ORDER_IN_RANGE}
           group by cu.name, cu.city
           order by revenue desc, customer
           limit $4`,
  },
  revenue_by_category: {
    description: "Revenue and units for each product category.",
    sql: `select c.name as category,
                 sum(i.quantity)::int as units,
                 round(sum(${LINE_REVENUE}), 2)::float8 as revenue
            from public.order_items i
            join public.orders o on o.org_id = i.org_id and o.order_id = i.order_id
            join public.products p on p.org_id = i.org_id and p.product_id = i.product_id
            join public.categories c on c.org_id = p.org_id and c.category_id = p.category_id
           where i.org_id = $1 and ${ORDER_IN_RANGE}
           group by c.name
           order by revenue desc, category
           limit $4`,
  },
  revenue_by_city: {
    description: "Revenue and customers for each customer city (the customer's current city).",
    sql: `select cu.city,
                 count(distinct cu.customer_id)::int as customers,
                 count(distinct o.order_id)::int as orders,
                 round(sum(${LINE_REVENUE}), 2)::float8 as revenue
            from public.orders o
            join public.customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
            join public.order_items i on i.org_id = o.org_id and i.order_id = o.order_id
           where o.org_id = $1 and ${ORDER_IN_RANGE}
           group by cu.city
           order by revenue desc, city
           limit $4`,
  },
  average_order_value: {
    description: "Number of orders, total revenue and the average order value.",
    sql: `select count(*)::int as orders,
                 coalesce(round(sum(order_total), 2), 0)::float8 as revenue,
                 coalesce(round(avg(order_total), 2), 0)::float8 as average_order_value
            from (select o.order_id, sum(${LINE_REVENUE}) as order_total
                    from public.orders o
                    join public.order_items i on i.org_id = o.org_id and i.order_id = o.order_id
                   where o.org_id = $1 and ${ORDER_IN_RANGE}
                   group by o.order_id) totals
           limit $4`,
  },
  largest_orders: {
    description: "The biggest orders by value, with customer and date.",
    sql: `select o.order_number, o.order_date::text as order_date, cu.name as customer,
                 count(*)::int as lines,
                 round(sum(${LINE_REVENUE}), 2)::float8 as order_total
            from public.orders o
            join public.customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
            join public.order_items i on i.org_id = o.org_id and i.order_id = o.order_id
           where o.org_id = $1 and ${ORDER_IN_RANGE}
           group by o.order_number, o.order_date, cu.name
           order by order_total desc, o.order_number
           limit $4`,
  },
  repeat_customers: {
    description: "Customers who ordered more than once, with their first and last order dates.",
    sql: `select cu.name as customer,
                 count(*)::int as orders,
                 min(o.order_date)::text as first_order,
                 max(o.order_date)::text as last_order
            from public.orders o
            join public.customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
           where o.org_id = $1 and ${ORDER_IN_RANGE}
           group by cu.name
          having count(*) > 1
           order by orders desc, customer
           limit $4`,
  },
  inactive_customers: {
    description:
      "Customers with no order since the 'from' date (default: 90 days before the company's latest order), with their last order date.",
    sql: `with cutoff as (
            select coalesce($2::date, max(order_date) - 90) as since
              from public.orders where org_id = $1
          )
          select cu.name as customer, cu.city, max(o.order_date)::text as last_order
            from public.customers cu
            left join public.orders o
              on o.org_id = cu.org_id and o.customer_id = cu.customer_id
               and ($3::date is null or o.order_date <= $3::date)
           where cu.org_id = $1
           group by cu.name, cu.city
          having max(o.order_date) is null or max(o.order_date) < (select since from cutoff)
           order by last_order nulls first, customer
           limit $4`,
  },
  price_changes: {
    description:
      "Products sold at more than one price, with the lowest and highest sale price and today's list price.",
    sql: `select p.name as product,
                 min(i.unit_price)::float8 as lowest_sale_price,
                 max(i.unit_price)::float8 as highest_sale_price,
                 p.list_price::float8 as list_price,
                 count(distinct i.unit_price)::int as prices
            from public.order_items i
            join public.orders o on o.org_id = i.org_id and o.order_id = i.order_id
            join public.products p on p.org_id = i.org_id and p.product_id = i.product_id
           where i.org_id = $1 and ${ORDER_IN_RANGE}
           group by p.name, p.list_price
          having count(distinct i.unit_price) > 1
           order by product
           limit $4`,
  },
} as const satisfies Record<string, BusinessQuestion>;

export type BusinessQuestionName = keyof typeof BUSINESS_QUESTIONS;

export const BUSINESS_QUESTION_NAMES = Object.keys(BUSINESS_QUESTIONS) as [
  BusinessQuestionName,
  ...BusinessQuestionName[],
];

export const businessAnswerOutputSchema = z.object({
  question: z.enum(BUSINESS_QUESTION_NAMES).describe("The question that was answered."),
  description: z.string().describe("What the answer contains."),
  filters: z.object({
    from: z.string().nullable(),
    to: z.string().nullable(),
    limit: z.number().int(),
  }),
  rowCount: z.number().int().nonnegative(),
  rows: z.array(z.record(z.string(), cellSchema)).describe("The answer, one object per row."),
});

export type BusinessAnswer = z.infer<typeof businessAnswerOutputSchema>;

export async function answerBusinessQuestion(
  client: Client,
  orgId: string,
  question: BusinessQuestionName,
  filters: QuestionFilters,
): Promise<BusinessAnswer> {
  const { sql, description } = BUSINESS_QUESTIONS[question];
  const { rows } = await client.query<ResultRow>(sql, [orgId, filters.from, filters.to, filters.limit]);
  return { question, description, filters, rowCount: rows.length, rows };
}

/** True when the caller's company has no orders at all, so an empty answer needs explaining. */
export async function companyHasNoSales(client: Client, orgId: string): Promise<boolean> {
  const { rows } = await client.query<{ any: boolean }>(
    "select exists (select 1 from public.orders where org_id = $1) as any",
    [orgId],
  );
  return rows[0]?.any !== true;
}

export function answerSummary(answer: BusinessAnswer): string {
  if (answer.rowCount === 0) {
    return `${answer.description}\nNo rows matched.`;
  }
  const columns = Object.keys(answer.rows[0] ?? {});
  const table = [
    `| ${columns.join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`,
    ...answer.rows.map((row) => `| ${columns.map((column) => String(row[column] ?? "")).join(" | ")} |`),
  ];
  return [`${answer.description} (${answer.rowCount} rows)`, "", ...table].join("\n");
}

// ---------------------------------------------------------------------------
// compare_designs
// ---------------------------------------------------------------------------

interface ComparisonQuestion {
  description: string;
  /** Rows of (key, value) from staging.flat_sales for company $1. */
  flatSql: string;
  /** Rows of (key, value) from the normalized tables for company $1. */
  normalizedSql: string;
  /** Spreadsheet rows the flat query had to leave out, and why. */
  skippedSql?: string;
  /** The value column: money, a count, or a list of text values. */
  kind: "money" | "list";
}

// A flat row whose product cells hold several values ("Tea, Crisps") can't be
// cast to one number, so money questions skip them and report how many.
const SINGLE_VALUE_ROW = "position(',' in quantity) = 0 and position(',' in unit_price) = 0";

export const COMPARISON_QUESTIONS = {
  revenue_by_category: {
    description: "Revenue for each product category.",
    kind: "money",
    flatSql: `select product_category as key,
                     round(sum(quantity::integer * unit_price::numeric), 2)::float8 as value
                from staging.flat_sales
               where org_id = $1 and ${SINGLE_VALUE_ROW}
               group by product_category
               order by key`,
    normalizedSql: `select c.name as key, round(sum(i.quantity * i.unit_price), 2)::float8 as value
                      from public.order_items i
                      join public.products p on p.org_id = i.org_id and p.product_id = i.product_id
                      join public.categories c on c.org_id = p.org_id and c.category_id = p.category_id
                     where i.org_id = $1
                     group by c.name
                     order by key`,
    skippedSql: `select count(*)::int as skipped from staging.flat_sales
                  where org_id = $1 and not (${SINGLE_VALUE_ROW})`,
  },
  revenue_by_city: {
    description: "Revenue for each customer city.",
    kind: "money",
    flatSql: `select customer_city as key,
                     round(sum(quantity::integer * unit_price::numeric), 2)::float8 as value
                from staging.flat_sales
               where org_id = $1 and ${SINGLE_VALUE_ROW}
               group by customer_city
               order by key`,
    normalizedSql: `select cu.city as key, round(sum(i.quantity * i.unit_price), 2)::float8 as value
                      from public.order_items i
                      join public.orders o on o.org_id = i.org_id and o.order_id = i.order_id
                      join public.customers cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
                     where i.org_id = $1
                     group by cu.city
                     order by key`,
    skippedSql: `select count(*)::int as skipped from staging.flat_sales
                  where org_id = $1 and not (${SINGLE_VALUE_ROW})`,
  },
  customer_cities: {
    description: "The city recorded for each customer.",
    kind: "list",
    flatSql: `select customer_name as key, string_agg(distinct customer_city, ', ' order by customer_city) as value
                from staging.flat_sales
               where org_id = $1
               group by customer_name
               order by key`,
    normalizedSql: `select name as key, city as value
                      from public.customers
                     where org_id = $1
                     order by key`,
  },
  product_categories: {
    description: "The category recorded for each product.",
    kind: "list",
    // Split multi-product cells first, so each product is counted under its own category.
    flatSql: `select trim(item.product) as key,
                     string_agg(distinct trim(coalesce(item.category, f.product_category)), ', '
                                order by trim(coalesce(item.category, f.product_category))) as value
                from staging.flat_sales f
                cross join lateral unnest(
                  string_to_array(f.product_name, ', '),
                  case when position(', ' in f.product_category) > 0
                       then string_to_array(f.product_category, ', ') end
                ) as item(product, category)
               where f.org_id = $1
               group by trim(item.product)
               order by key`,
    normalizedSql: `select p.name as key, c.name as value
                      from public.products p
                      join public.categories c on c.org_id = p.org_id and c.category_id = p.category_id
                     where p.org_id = $1
                     order by key`,
  },
} as const satisfies Record<string, ComparisonQuestion>;

export type ComparisonQuestionName = keyof typeof COMPARISON_QUESTIONS;

export const COMPARISON_QUESTION_NAMES = Object.keys(COMPARISON_QUESTIONS) as [
  ComparisonQuestionName,
  ...ComparisonQuestionName[],
];

const comparedValueSchema = z.object({
  key: z.string(),
  flat: z.union([z.string(), z.number(), z.null()]).describe("Value from staging.flat_sales, or null if absent."),
  normalized: z
    .union([z.string(), z.number(), z.null()])
    .describe("Value from the normalized tables, or null if absent."),
  same: z.boolean(),
});

export const compareDesignsOutputSchema = z.object({
  question: z.enum(COMPARISON_QUESTION_NAMES),
  description: z.string(),
  skippedFlatRows: z
    .number()
    .int()
    .nonnegative()
    .describe("Spreadsheet rows the flat query could not use because a cell held several values."),
  flatTotal: z.number().nullable().describe("Sum of the flat values, for money questions."),
  normalizedTotal: z.number().nullable().describe("Sum of the normalized values, for money questions."),
  values: z.array(comparedValueSchema).describe("Each key, with both designs' values side by side."),
  differences: z.array(z.string()).describe("Where the two designs disagree, in plain words."),
  anomalies: z.array(z.string()).describe("The flat-design problems that cause those differences."),
});

export type DesignComparison = z.infer<typeof compareDesignsOutputSchema>;

type KeyValue = { key: string; value: string | number | null };

const money = (value: number) =>
  value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const sum = (rows: KeyValue[]) =>
  Math.round(rows.reduce((total, row) => total + Number(row.value ?? 0), 0) * 100) / 100;

export async function compareDesigns(
  client: Client,
  orgId: string,
  question: ComparisonQuestionName,
): Promise<DesignComparison> {
  const definition: ComparisonQuestion = COMPARISON_QUESTIONS[question];
  const flat = (await client.query<KeyValue>(definition.flatSql, [orgId])).rows;
  const normalized = (await client.query<KeyValue>(definition.normalizedSql, [orgId])).rows;
  const skippedFlatRows = definition.skippedSql
    ? Number((await client.query<{ skipped: number }>(definition.skippedSql, [orgId])).rows[0]?.skipped ?? 0)
    : 0;

  const flatByKey = new Map(flat.map((row) => [row.key, row.value]));
  const normalizedByKey = new Map(normalized.map((row) => [row.key, row.value]));
  const keys = [...new Set([...flatByKey.keys(), ...normalizedByKey.keys()])].sort();

  const values = keys.map((key) => {
    const flatValue = flatByKey.get(key) ?? null;
    const normalizedValue = normalizedByKey.get(key) ?? null;
    return { key, flat: flatValue, normalized: normalizedValue, same: flatValue === normalizedValue };
  });

  const differences: string[] = [];
  const anomalies: string[] = [];

  if (definition.kind === "money") {
    for (const value of values.filter((entry) => !entry.same)) {
      if (value.normalized === null) {
        differences.push(`${value.key}: only in the flat table (${money(Number(value.flat))}).`);
      } else if (value.flat === null) {
        differences.push(`${value.key}: only in the normalized tables (${money(Number(value.normalized))}).`);
      } else {
        differences.push(
          `${value.key}: flat ${money(Number(value.flat))}, normalized ${money(Number(value.normalized))}.`,
        );
      }
    }
    if (skippedFlatRows > 0) {
      anomalies.push(
        `${skippedFlatRows} spreadsheet row(s) hold several products in one cell, so their quantity and price can't be read as numbers and the flat total leaves them out (a first normal form problem).`,
      );
    }
  } else {
    for (const value of values.filter((entry) => typeof entry.flat === "string" && entry.flat.includes(", "))) {
      differences.push(
        `${value.key}: the flat table records ${value.flat}; the normalized tables record only ${value.normalized ?? "nothing"}.`,
      );
    }
  }

  if (question === "revenue_by_category" || question === "product_categories") {
    const conflicting = (
      await client.query<{ product: string; categories: string }>(
        `select product_name as product,
                string_agg(distinct product_category, ', ' order by product_category) as categories
           from staging.flat_sales
          where org_id = $1 and position(',' in product_name) = 0
          group by product_name
         having count(distinct product_category) > 1
          order by product`,
        [orgId],
      )
    ).rows;
    for (const row of conflicting) {
      anomalies.push(
        `Update anomaly: ${row.product} is filed under ${row.categories} on different rows, because the category is copied onto every sale instead of stored once on the product.`,
      );
    }
  }

  if (question === "revenue_by_city" || question === "customer_cities") {
    const moved = (
      await client.query<{ customer: string; cities: string }>(
        `select customer_name as customer,
                string_agg(distinct customer_city, ', ' order by customer_city) as cities
           from staging.flat_sales
          where org_id = $1
          group by customer_name
         having count(distinct customer_city) > 1
          order by customer`,
        [orgId],
      )
    ).rows;
    for (const row of moved) {
      anomalies.push(
        `Update anomaly: ${row.customer} appears with the cities ${row.cities}, because the city is copied onto every order line; when the customer moved, some rows were not updated. The normalized design stores the city once, on the customer.`,
      );
    }
  }

  const isMoney = definition.kind === "money";
  return {
    question,
    description: definition.description,
    skippedFlatRows,
    flatTotal: isMoney ? sum(flat) : null,
    normalizedTotal: isMoney ? sum(normalized) : null,
    values,
    differences,
    anomalies,
  };
}

export function comparisonSummary(comparison: DesignComparison): string {
  const lines = [`Compared "${comparison.description}" in the flat spreadsheet and the normalized tables.`];
  if (comparison.flatTotal !== null && comparison.normalizedTotal !== null) {
    lines.push(
      `Totals: flat ${money(comparison.flatTotal)}, normalized ${money(comparison.normalizedTotal)}.`,
    );
  }
  lines.push(
    comparison.differences.length === 0
      ? "The two designs agree."
      : `Differences:\n${comparison.differences.map((line) => `- ${line}`).join("\n")}`,
  );
  if (comparison.anomalies.length > 0) {
    lines.push(`Why:\n${comparison.anomalies.map((line) => `- ${line}`).join("\n")}`);
  }
  return lines.join("\n");
}
