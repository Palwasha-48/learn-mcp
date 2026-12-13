-- 0002: first normal form (1NF).
--
-- Rule: every cell holds one value, and there are no repeating groups.
--
-- What breaks it in staging.flat_sales: product_name, product_category,
-- unit_price and quantity. In four rows a single cell holds two products
-- ("Salted Crisps 90g, Mineral Water 1.5L x6"), with the matching prices and
-- quantities as comma-separated lists. You can't total revenue, count a
-- product's sales or check a quantity without first taking those cells apart.
--
-- Fix: one row per product per order line. Each list is split on ", " and the
-- pieces are matched by position (the first product goes with the first price
-- and the first quantity). Now every cell is a single value, so quantity and
-- price become real numbers with checks on them.
--
-- The key: a row is identified by the spreadsheet row it came from plus its
-- position in that row's lists, within its company.

create table staging.order_lines_1nf (
  org_id text not null,
  row_number integer not null,
  item_position integer not null,
  order_number text not null,
  order_date date not null,
  customer_name text not null,
  customer_email text not null,
  customer_city text not null,
  product_name text not null,
  product_category text not null,
  unit_price numeric(10, 2) not null check (unit_price >= 0),
  quantity integer not null check (quantity > 0),
  primary key (org_id, row_number, item_position)
);

comment on table staging.order_lines_1nf is
  'Step 1 of normalization (1NF): staging.flat_sales with every multi-product cell split into one row per product.';

-- unnest() over several arrays walks them side by side, padding with NULL if
-- one list is shorter; the NOT NULL constraints above would then stop the
-- migration instead of loading a half-matched row. A row whose category cell
-- holds a single value applies it to every product in that row.
insert into staging.order_lines_1nf (
  org_id, row_number, item_position, order_number, order_date, customer_name,
  customer_email, customer_city, product_name, product_category, unit_price, quantity
)
select
  f.org_id,
  f.row_number,
  item.position,
  f.order_number,
  f.order_date,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  trim(item.product_name),
  trim(coalesce(item.product_category, f.product_category)),
  trim(item.unit_price)::numeric(10, 2),
  trim(item.quantity)::integer
from staging.flat_sales f
cross join lateral unnest(
  string_to_array(f.product_name, ', '),
  case
    when position(', ' in f.product_category) > 0 then string_to_array(f.product_category, ', ')
    else null
  end,
  string_to_array(f.unit_price, ', '),
  string_to_array(f.quantity, ', ')
) with ordinality as item(product_name, product_category, unit_price, quantity, position);
