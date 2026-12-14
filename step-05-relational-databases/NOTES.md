https://learn-mcp-step-05.palwasheyqureshi.workers.dev/mcp

# Step 05 notes

## What I built, design choices and how to run it

### What the server does

The step 04 server (one Worker, `learn-mcp-step-05`, with Better Auth sign-in, companies and roles) now reads business data from Neon Postgres. The step 04 notes tools, the `note://` resource, the `summarize_notes` prompt and the `NOTES` KV binding are gone. It has four read-only tools, each scoped to the signed-in user's company:

| Tool | What it does |
| --- | --- |
| `describe_schema` | The five sales tables, their columns, primary keys, foreign keys and CHECK constraints, read from Postgres's own catalog, with the caller's row counts |
| `answer_business_question` | One of ten named questions (`monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `largest_orders`, `repeat_customers`, `inactive_customers`, `price_changes`), with optional `from`/`to` dates and a `limit` of 1 to 50 |
| `compare_designs` | Runs one question against the flat spreadsheet (`staging.flat_sales`) and the normalized tables and explains each difference with the anomaly behind it |
| `list_company_members` | Kept from step 04, admin only |

### Design choices

- **D1 for sign-in, Neon for business data.** Auth stays in D1 (`learn-mcp-step-05-auth`); sales live in Postgres, where keys and constraints can protect them.
- **Fixed SQL only.** Every query is written in `src/sales.ts`. The model picks a question from an enum; every value reaches Postgres as a `$n` parameter, and every business query filters on `org_id = $1`, the company from the verified token. No tool takes SQL, a company ID or a user ID as input.
- **`pg` with one connection per request** (`src/db.ts`), closed at the end, with an error listener so a dropped connection is logged instead of crashing the request. The Worker uses the pooled connection string; migrations and tests use direct ones. Step 6 adds Hyperdrive.
- **Errors the model can act on.** A database failure returns a plain message and logs the real error on the server only; a company with no data is told how to load it.
- **My own migration runner** (`scripts/migrate.ts`): numbered files in `db/migrations/`, run in order, each in its own transaction, recorded with a checksum in `schema_migrations`, under an advisory lock. An edited or missing applied file stops the run.
- **A Neon branch per purpose:** `step-05` (what the deployed Worker reads), `dev` (to experiment on) and `step-05-test` (each test run creates a throwaway `test_run_*` database there, migrates it from empty and drops it).

### How to run it

From `step-05-relational-databases/`:

1. `npm install`
2. Copy `.dev.vars.example` to `.dev.vars` (a `BETTER_AUTH_SECRET` and the dev branch's pooled `DATABASE_URL`) and `.env.example` to `.env` (the dev branch's direct `MIGRATION_DATABASE_URL` and the test branch's direct `TEST_DATABASE_URL`). These files are git-ignored.
3. `npm run db:migrate` applies `db/migrations/` to the database in `MIGRATION_DATABASE_URL`.
4. `npm run db:seed -- <orgId>` copies the demo company's data into your company (`list_company_members` shows your `orgId`).
5. `npm run dev` runs it locally; `npm run typecheck` and `npm test` check it (the Neon tests skip if `TEST_DATABASE_URL` is unset).
6. `npm run deploy`. The first deploy of a new Worker needs its secrets at the same time (`npx cf deploy --secrets-file <file>`); after that, change them with `npx cf workers secrets update <NAME>`.

## Live verification in Claude and ChatGPT

Deployed on 2026-12-13 (version `f77ee2f1-6d48-4079-9d7b-26ee0c865c8a`). The migrations ran cleanly on the fresh `step-05` branch (all four applied), and the demo data was then copied into my own company.

| Client | Schema explained | Business question | Two cities explained |
| --- | --- | --- | --- |
| Claude (claude.ai) | `claude.png` (same as `screenshots/claude-schema.png`) | `screenshots/claude-business.png` (row counts, monthly revenue), `screenshots/claude-business-details.png` (top 5 products) | `screenshots/claude-business-details.png` |
| ChatGPT (custom MCP server) | `chatgpt.png` (same as `screenshots/chatgpt-schema.png`) | `screenshots/chatgpt-business.png` (monthly revenue) | `screenshots/chatgpt-customer-cities.png` |

Both clients returned the figures the database holds: 168 orders and 402 order items, December 2025 revenue of 309,070, Black Tea 950g as the top product, and Bismillah Traders recorded as "Lahore, Rawalpindi" in the flat table but only Rawalpindi in `customers`.

## From a flat spreadsheet to 3NF

Stockroom's demo company sells household goods to 15 shops. Its sales arrived as one spreadsheet: a year of order lines (December 2025 to November 2026), 398 rows, each repeating the customer's name, email and city and the product's name, category and price. The migrations in `db/migrations/` load it as it arrived, then normalize it one form at a time:

| Migration | What it does |
| --- | --- |
| `0001_create_staging_flat_sales.sql` | Creates `staging.flat_sales` and loads the spreadsheet unchanged |
| `0002_first_normal_form.sql` | 1NF: splits cells that hold several products (`staging.order_lines_1nf`) |
| `0003_second_normal_form.sql` | 2NF: moves order and product facts out of the order line (`staging.orders_2nf`, `products_2nf`, `order_lines_2nf`) |
| `0004_third_normal_form.sql` | 3NF: the tables the server uses: `customers`, `categories`, `products`, `orders`, `order_items` |

The staging tables are kept, so every step of the walkthrough can be queried, and so `compare_designs` can run the same question against the flat table and the normalized one.

### The anomalies in the flat table

I ran each of these against my dev branch. The insert and delete were inside a transaction that I rolled back, so the data didn't change.

**Update anomaly.** Bismillah Traders moved from Lahore to Rawalpindi on 1 July 2026. Its city is stored on every one of its rows, so the move meant editing every row, and some were missed:

```sql
select customer_city, count(*) as rows
  from staging.flat_sales
 where customer_name = 'Bismillah Traders' and order_date >= '2026-07-01'
 group by customer_city;
-- Lahore      3   (wrong: copied from an old row)
-- Rawalpindi 24
```

The same thing happened to a product: "Dishwashing Liquid 500ml" is filed under Household on 17 rows and Cleaning on 2. Ask "revenue by category" and the answer depends on which rows you happened to read.

**Insert anomaly.** Stockroom adds a new product, Cardamom Tea 500g, before anyone has bought it. The only way to record it in this table is a fake order line with no order, no date, no customer and no quantity:

```sql
insert into staging.flat_sales (org_id, row_number, product_name, product_category, unit_price)
values ('demo', 100000, 'Cardamom Tea 500g', 'Beverages', '990.00');
-- accepted: order_number, order_date and customer_name are all NULL
```

Every report now has to know to skip that row. The same goes for a new customer who hasn't ordered yet.

**Delete anomaly.** The Heavy-Duty Stapler was sold once. Deleting that order (a cancellation) deletes 3 order lines, and with them the only place the stapler's price and category were recorded:

```sql
delete from staging.flat_sales
 where order_number = (select order_number from staging.flat_sales
                        where product_name like '%Heavy-Duty Stapler%');
-- 3 rows deleted; the stapler is now nowhere in the table
```

In the 3NF design the stapler keeps its own row in `products` (Stationery, 2350.00), whatever happens to orders.

### 1NF: one value in each cell

**Rule.** Every cell holds a single value, and there are no repeating groups.

**What breaks it.** `product_name`, `product_category`, `unit_price` and `quantity`. In 4 rows someone typed two products into one cell: `'Salted Crisps 90g, Mineral Water 1.5L x6'`, with prices `'120.00, 540.00'` and quantities `'16, 20'`. You can't sum revenue or count a product's sales without first taking those cells apart, which is why quantity and price had to stay text in the staging table.

**Fix (`0002`).** `staging.order_lines_1nf` has one row per product per order line. The lists are split on `", "` and matched by position (the first product goes with the first price and quantity). If the lists had different lengths, a NOT NULL constraint would stop the migration rather than load a half-matched row. Now quantity is an `integer` with `CHECK (quantity > 0)` and price a `numeric(10,2)` with `CHECK (unit_price >= 0)`. 398 rows became 402, and the total revenue is the same (2,629,470.00).

### 2NF: every column depends on the whole key

**Rule.** In a table with a key of several columns, each other column depends on the whole key, not part of it.

**The key.** An order line is identified by its order and its product: `(org_id, order_number, product_name)`.

**What breaks it.**
- `order_date`, `customer_name`, `customer_email` and `customer_city` depend only on `order_number`, part of the key. They repeat on every line of the order.
- `product_category` depends only on `product_name`, the other part. It repeats on every line that sells the product, which is how Dishwashing Liquid got two categories.
- `quantity` and `unit_price` depend on the whole key: this product on this order. They stay.

**Fix (`0003`).** `staging.orders_2nf` (one row per order, 168), `staging.products_2nf` (one row per product, 20) and `staging.order_lines_2nf` (the key, quantity and unit_price). The migration first checks that every line of one order agrees on the order's details, and stops if not. The primary key on the order lines would refuse the same product twice on one order, instead of silently merging them.

**Decision.** Dishwashing Liquid's two categories had to become one. I kept the category most rows use (Household, 17 rows against 2).

### 3NF: no column depends on another non-key column

**Rule.** Each fact is stored once, in the table it describes. No column depends on the key through another column (a transitive dependency).

**What breaks it.**
- In `orders_2nf`, the customer's name and city depend on the customer (`customer_email`), not on the order: `order_number → customer_email → customer_city`. So the city is still copied onto every order, which is exactly how Bismillah Traders' stale Lahore rows happened.
- In `products_2nf`, the category is free text on each product, so it can still be spelled two ways. A category is a thing of its own.

**Fix (`0004`).** `customers` and `categories` get their own tables; `orders` point to customers and `products` point to categories by key.

**Decision.** Bismillah Traders' orders disagree on the city. The customer gets the city on its most recent order (Rawalpindi), the newest thing the spreadsheet says. A product's `list_price` is the price on its most recent sale.

#### The copy we keep on purpose

`order_items.unit_price` repeats a product's price, which looks like the kind of copy 3NF removes. It stays, deliberately. It is the price **on the day of the sale**, a fact about the sale, not about the product. Black Tea 950g sold at 1450.00 until June and 1560.00 after; `products.list_price` says 1560.00 today. If the order lines looked the price up from `products`, raising a price would silently rewrite last year's revenue and every past invoice. So `products.list_price` is today's catalog price, and `order_items.unit_price` is what the customer paid.

### The final design

Every row belongs to a company. `org_id` (the company from step 4's token) is the first column of every primary key, and every foreign key includes it, so a row can never point at another company's row (book lesson 19.7). The ids are generated numbers; the natural keys stay unique within a company.

Constraints:
- **NOT NULL** on every column.
- **CHECK:** `quantity > 0`, `unit_price >= 0`, `list_price >= 0`, names and cities not blank, and an email that looks like an address.
- **UNIQUE:** `(org_id, name)` on categories and products, `(org_id, email)` on customers, `(org_id, order_number)` on orders.
- **Foreign keys** with no cascade: deleting a customer who still has orders is refused, so the sales history can't vanish by accident.
- Indexes on the foreign keys and on `(org_id, order_date)`, because Postgres doesn't index foreign keys by itself.

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers ||--o{ orders : "places"
    orders ||--|{ order_items : "contains"
    products ||--o{ order_items : "is sold as"

    categories {
        text org_id PK
        bigint category_id PK
        text name "unique per company"
    }
    customers {
        text org_id PK
        bigint customer_id PK
        text name
        text email "unique per company"
        text city
    }
    products {
        text org_id PK
        bigint product_id PK
        bigint category_id FK
        text name "unique per company"
        numeric list_price "today's catalog price"
    }
    orders {
        text org_id PK
        bigint order_id PK
        text order_number "unique per company"
        bigint customer_id FK
        date order_date
    }
    order_items {
        text org_id PK
        bigint order_id PK
        bigint product_id PK
        integer quantity "check > 0"
        numeric unit_price "price at time of sale"
    }
```

Each foreign key is `(org_id, …)`: for example `order_items (org_id, order_id) → orders (org_id, order_id)`.

Demo company totals after migration: 5 categories, 15 customers, 20 products, 168 orders, 402 order items, revenue 2,629,470.00 (the same as the spreadsheet).

## Seeding my own company

The migrations load the data into the company `demo`. To see it while signed in, copy it into my own company:

```
npm run db:seed -- <orgId>
```

My `orgId` is the company in my access token; `list_company_members` returns it. The script writes to the database in `MIGRATION_DATABASE_URL`, copies every table in one transaction, matches rows by their natural keys because the copies get new ids, and refuses to run twice for the same company.

## Tests

`test/normalization.test.ts` runs against a throwaway Neon database that the test setup creates on the `step-05-test` branch, migrates, and drops at the end. It checks the row counts at each form, that revenue is the same in the flat and 3NF tables, the decisions above, that the constraints refuse bad rows (a zero quantity, a link to another company's order, deleting a customer with orders, a duplicate email, a bad email), and the seed script.

## Reflection

- What I learned: I learned how normalization removes duplicate data and the update anomalies it causes, how primary keys, foreign keys and `org_id` keep the data consistent and each company's rows separate, and how SQL queries can compare the flat and normalized tables to answer real business questions.
- What was hard and how I got past it: Connecting the deployed MCP server to the correct Neon database branch and seeding data for the correct organization was challenging. I resolved it by checking the connection configuration, verifying the organization ID, and running the seed script again.
- What I will learn next on my own: I want to improve my SQL skills, understand database migrations and multi-tenant database design more deeply, and practise writing business queries on real datasets.
