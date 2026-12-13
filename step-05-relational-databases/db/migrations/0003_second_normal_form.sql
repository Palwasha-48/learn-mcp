-- 0003: second normal form (2NF).
--
-- Rule: in a table whose key has more than one column, every other column
-- depends on the whole key, not on part of it.
--
-- In staging.order_lines_1nf, one order line is identified by its order and
-- its product: (org_id, order_number, product_name). Checking every other
-- column against that key:
--   * quantity and unit_price depend on the whole key: they describe this
--     product on this order. They stay.
--   * order_date, customer_name, customer_email and customer_city depend only
--     on order_number, part of the key. They are repeated on every line of
--     the same order.
--   * product_category depends only on product_name, the other part of the
--     key. It is repeated on every line that sells the product, which is how
--     "Dishwashing Liquid 500ml" ended up filed under two categories.
--
-- Fix: move each partial dependency to a table keyed by the part it depends
-- on. Orders get one row each, products get one row each, and the order lines
-- keep only the key plus quantity and unit_price.
--
-- unit_price stays on the order line on purpose: it is the price on the day of
-- the sale, a fact about the sale, and it must not change when the catalog
-- price does (NOTES.md, "The copy we keep on purpose").

create table staging.orders_2nf (
  org_id text not null,
  order_number text not null,
  order_date date not null,
  customer_name text not null,
  customer_email text not null,
  customer_city text not null,
  primary key (org_id, order_number)
);

create table staging.products_2nf (
  org_id text not null,
  product_name text not null,
  product_category text not null,
  primary key (org_id, product_name)
);

create table staging.order_lines_2nf (
  org_id text not null,
  order_number text not null,
  product_name text not null,
  unit_price numeric(10, 2) not null check (unit_price >= 0),
  quantity integer not null check (quantity > 0),
  primary key (org_id, order_number, product_name),
  foreign key (org_id, order_number) references staging.orders_2nf (org_id, order_number),
  foreign key (org_id, product_name) references staging.products_2nf (org_id, product_name)
);

comment on table staging.orders_2nf is
  'Step 2 of normalization (2NF): order facts, which depended on only the order part of the order-line key.';
comment on table staging.products_2nf is
  'Step 2 of normalization (2NF): product facts, which depended on only the product part of the order-line key.';
comment on table staging.order_lines_2nf is
  'Step 2 of normalization (2NF): order lines keyed by order and product, holding only facts about that pair.';

-- Every line of one order must agree on the order's facts. If the
-- spreadsheet ever disagreed within a single order, stop rather than pick one
-- silently.
do $$
declare
  conflicting text;
begin
  select string_agg(order_number, ', ')
    into conflicting
    from (
      select org_id, order_number
        from staging.order_lines_1nf
       group by org_id, order_number
      having count(distinct (order_date, customer_name, customer_email, customer_city)) > 1
    ) bad;

  if conflicting is not null then
    raise exception 'Orders with conflicting details on different lines: %', conflicting;
  end if;
end
$$;

insert into staging.orders_2nf (
  org_id, order_number, order_date, customer_name, customer_email, customer_city
)
select distinct org_id, order_number, order_date, customer_name, customer_email, customer_city
  from staging.order_lines_1nf;

-- A product filed under two categories is a contradiction the flat design
-- allowed. Resolve it by the category most rows use (Household beats the two
-- Cleaning rows); NOTES.md records this decision.
insert into staging.products_2nf (org_id, product_name, product_category)
select org_id, product_name, mode() within group (order by product_category)
  from staging.order_lines_1nf
 group by org_id, product_name;

-- The primary key stops the same product appearing twice on one order: if the
-- spreadsheet had done that, this insert would fail instead of merging lines.
insert into staging.order_lines_2nf (org_id, order_number, product_name, unit_price, quantity)
select org_id, order_number, product_name, unit_price, quantity
  from staging.order_lines_1nf;
