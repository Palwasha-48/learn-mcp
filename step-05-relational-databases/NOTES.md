Live /mcp URL: TODO (added after this step is deployed)

# Step 05 notes: from a flat spreadsheet to 3NF

Stockroom's demo company sells household goods to 15 shops. Its sales arrived as one spreadsheet: a year of order lines (December 2025 to November 2026), 398 rows, each repeating the customer's name, email and city and the product's name, category and price. The migrations in `db/migrations/` load it as it arrived, then normalize it one form at a time:

| Migration | What it does |
| --- | --- |
| `0001_create_staging_flat_sales.sql` | Creates `staging.flat_sales` and loads the spreadsheet unchanged |
| `0002_first_normal_form.sql` | 1NF: splits cells that hold several products (`staging.order_lines_1nf`) |
| `0003_second_normal_form.sql` | 2NF: moves order and product facts out of the order line (`staging.orders_2nf`, `products_2nf`, `order_lines_2nf`) |
| `0004_third_normal_form.sql` | 3NF: the tables the server uses: `customers`, `categories`, `products`, `orders`, `order_items` |

The staging tables are kept, so every step of the walkthrough can be queried, and so `compare_designs` can run the same question against the flat table and the normalized one.

## The anomalies in the flat table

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

## 1NF: one value in each cell

**Rule.** Every cell holds a single value, and there are no repeating groups.

**What breaks it.** `product_name`, `product_category`, `unit_price` and `quantity`. In 4 rows someone typed two products into one cell: `'Salted Crisps 90g, Mineral Water 1.5L x6'`, with prices `'120.00, 540.00'` and quantities `'16, 20'`. You can't sum revenue or count a product's sales without first taking those cells apart, which is why quantity and price had to stay text in the staging table.

**Fix (`0002`).** `staging.order_lines_1nf` has one row per product per order line. The lists are split on `", "` and matched by position (the first product goes with the first price and quantity). If the lists had different lengths, a NOT NULL constraint would stop the migration rather than load a half-matched row. Now quantity is an `integer` with `CHECK (quantity > 0)` and price a `numeric(10,2)` with `CHECK (unit_price >= 0)`. 398 rows became 402, and the total revenue is the same (2,629,470.00).

## 2NF: every column depends on the whole key

**Rule.** In a table with a key of several columns, each other column depends on the whole key, not part of it.

**The key.** An order line is identified by its order and its product: `(org_id, order_number, product_name)`.

**What breaks it.**
- `order_date`, `customer_name`, `customer_email` and `customer_city` depend only on `order_number`, part of the key. They repeat on every line of the order.
- `product_category` depends only on `product_name`, the other part. It repeats on every line that sells the product, which is how Dishwashing Liquid got two categories.
- `quantity` and `unit_price` depend on the whole key: this product on this order. They stay.

**Fix (`0003`).** `staging.orders_2nf` (one row per order, 168), `staging.products_2nf` (one row per product, 20) and `staging.order_lines_2nf` (the key, quantity and unit_price). The migration first checks that every line of one order agrees on the order's details, and stops if not. The primary key on the order lines would refuse the same product twice on one order, instead of silently merging them.

**Decision.** Dishwashing Liquid's two categories had to become one. I kept the category most rows use (Household, 17 rows against 2).

## 3NF: no column depends on another non-key column

**Rule.** Each fact is stored once, in the table it describes. No column depends on the key through another column (a transitive dependency).

**What breaks it.**
- In `orders_2nf`, the customer's name and city depend on the customer (`customer_email`), not on the order: `order_number → customer_email → customer_city`. So the city is still copied onto every order, which is exactly how Bismillah Traders' stale Lahore rows happened.
- In `products_2nf`, the category is free text on each product, so it can still be spelled two ways. A category is a thing of its own.

**Fix (`0004`).** `customers` and `categories` get their own tables; `orders` point to customers and `products` point to categories by key.

**Decision.** Bismillah Traders' orders disagree on the city. The customer gets the city on its most recent order (Rawalpindi), the newest thing the spreadsheet says. A product's `list_price` is the price on its most recent sale.

### The copy we keep on purpose

`order_items.unit_price` repeats a product's price, which looks like the kind of copy 3NF removes. It stays, deliberately. It is the price **on the day of the sale**, a fact about the sale, not about the product. Black Tea 950g sold at 1450.00 until June and 1560.00 after; `products.list_price` says 1560.00 today. If the order lines looked the price up from `products`, raising a price would silently rewrite last year's revenue and every past invoice. So `products.list_price` is today's catalog price, and `order_items.unit_price` is what the customer paid.

## The final design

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

- What I learned: TODO (in my own words)
- What was hard and how I got past it: TODO
- What I will learn next on my own: TODO
