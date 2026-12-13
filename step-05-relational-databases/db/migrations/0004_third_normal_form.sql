-- 0004: third normal form (3NF), and the tables the server uses.
--
-- Rule: no column depends on another non-key column. Each fact is stored once,
-- in the table it describes.
--
-- What still breaks it after 2NF:
--   * staging.orders_2nf: customer_name and customer_city depend on the
--     customer (identified by customer_email), not on the order. order_number
--     -> customer_email -> customer_city is a transitive dependency, so a
--     customer's city is copied onto every order. That is how Bismillah
--     Traders has orders after its move that still say Lahore.
--   * staging.products_2nf: the category is a thing of its own with a name.
--     Keeping it as free text on each product lets the same category be
--     spelled two ways. A categories table names each category once, and
--     products point to it by key.
--
-- Fix: customers and categories get their own tables; orders point to
-- customers and products point to categories.
--
-- Every table belongs to a company: org_id is the first column of every
-- primary key, and every foreign key includes org_id, so no row can point at
-- another company's row (book lesson 19.7). The ids are generated numbers;
-- the natural keys (category name, customer email, product name, order
-- number) are still unique within a company.

create table public.categories (
  org_id text not null,
  category_id bigint generated always as identity,
  name text not null check (length(trim(name)) > 0),
  primary key (org_id, category_id),
  unique (org_id, name)
);

create table public.customers (
  org_id text not null,
  customer_id bigint generated always as identity,
  name text not null check (length(trim(name)) > 0),
  email text not null check (email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  city text not null check (length(trim(city)) > 0),
  primary key (org_id, customer_id),
  unique (org_id, email)
);

create table public.products (
  org_id text not null,
  product_id bigint generated always as identity,
  category_id bigint not null,
  name text not null check (length(trim(name)) > 0),
  -- Today's catalog price. Past sales keep their own price on order_items.
  list_price numeric(10, 2) not null check (list_price >= 0),
  primary key (org_id, product_id),
  unique (org_id, name),
  foreign key (org_id, category_id) references public.categories (org_id, category_id)
);

create table public.orders (
  org_id text not null,
  order_id bigint generated always as identity,
  order_number text not null,
  customer_id bigint not null,
  order_date date not null,
  primary key (org_id, order_id),
  unique (org_id, order_number),
  foreign key (org_id, customer_id) references public.customers (org_id, customer_id)
);

create table public.order_items (
  org_id text not null,
  order_id bigint not null,
  product_id bigint not null,
  quantity integer not null check (quantity > 0),
  -- The copy we keep on purpose: the price on the day of the sale. It breaks
  -- 3NF deliberately, because it must not change when the catalog price does.
  unit_price numeric(10, 2) not null check (unit_price >= 0),
  primary key (org_id, order_id, product_id),
  foreign key (org_id, order_id) references public.orders (org_id, order_id),
  foreign key (org_id, product_id) references public.products (org_id, product_id)
);

-- Postgres indexes primary keys and unique columns, but not foreign keys. These
-- keep the joins the tools run, and the checks a delete triggers, fast.
create index products_category_idx on public.products (org_id, category_id);
create index orders_customer_idx on public.orders (org_id, customer_id);
create index orders_date_idx on public.orders (org_id, order_date);
create index order_items_product_idx on public.order_items (org_id, product_id);

comment on table public.categories is 'Product categories, one row per category per company.';
comment on table public.customers is 'The shops a company sells to, one row per customer, with their current city.';
comment on table public.products is 'The catalog, one row per product, with today''s list price.';
comment on table public.orders is 'One row per order: who ordered and when.';
comment on table public.order_items is 'One row per product on an order, with the quantity and the price at the time of sale.';

-- Move the data from the 2NF tables.

insert into public.categories (org_id, name)
select distinct org_id, product_category
  from staging.products_2nf
 order by org_id, product_category;

-- A customer whose orders disagree on the city (Bismillah Traders) gets the
-- city on their most recent order: the newest thing the spreadsheet says.
-- NOTES.md records this decision.
insert into public.customers (org_id, name, email, city)
select org_id, customer_name, customer_email, customer_city
  from (
    select distinct on (org_id, customer_email)
           org_id, customer_name, customer_email, customer_city
      from staging.orders_2nf
     order by org_id, customer_email, order_date desc, order_number desc
  ) latest
 order by org_id, customer_name;

-- A product's list price is the price on its most recent sale.
insert into public.products (org_id, category_id, name, list_price)
select p.org_id, c.category_id, p.product_name, latest.unit_price
  from staging.products_2nf p
  join public.categories c
    on c.org_id = p.org_id and c.name = p.product_category
  join lateral (
    select l.unit_price
      from staging.order_lines_2nf l
      join staging.orders_2nf o
        on o.org_id = l.org_id and o.order_number = l.order_number
     where l.org_id = p.org_id and l.product_name = p.product_name
     order by o.order_date desc, o.order_number desc
     limit 1
  ) latest on true
 order by p.org_id, p.product_name;

insert into public.orders (org_id, order_number, customer_id, order_date)
select o.org_id, o.order_number, c.customer_id, o.order_date
  from staging.orders_2nf o
  join public.customers c
    on c.org_id = o.org_id and c.email = o.customer_email
 order by o.org_id, o.order_date, o.order_number;

insert into public.order_items (org_id, order_id, product_id, quantity, unit_price)
select l.org_id, o.order_id, p.product_id, l.quantity, l.unit_price
  from staging.order_lines_2nf l
  join public.orders o
    on o.org_id = l.org_id and o.order_number = l.order_number
  join public.products p
    on p.org_id = l.org_id and p.name = l.product_name;
