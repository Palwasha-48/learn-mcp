-- 0006: row-level security on every business table (book lessons 19.8, 19.9).
--
-- Every table that holds a company's rows gets the same three things:
--   * ENABLE ROW LEVEL SECURITY: the policies apply.
--   * FORCE ROW LEVEL SECURITY: they apply to the table's owner too, so no role
--     can skip them by owning the table. (A role with BYPASSRLS still skips
--     them; that is why the Worker connects as stockroom_connector, which has
--     NOBYPASSRLS.)
--   * One policy for all roles and all commands:
--       USING      which rows a query may see, update or delete
--       WITH CHECK which rows it may insert, or turn a row into
--     both "org_id = the company set for this transaction".
--
-- current_setting('app.tenant_id', true) returns NULL when no company is set,
-- and org_id = NULL is never true, so a query with no company sees nothing and
-- can write nothing: the policy fails closed. The company is set per
-- transaction by forTenant in src/tenant.ts, from the verified token only.
--
-- The policy is for PUBLIC, not only the connector, so a script that runs as
-- another role without BYPASSRLS is held to the same rule.

do $$
declare
  business_table regclass;
begin
  foreach business_table in array array[
    'staging.flat_sales',
    'staging.order_lines_1nf',
    'staging.orders_2nf',
    'staging.products_2nf',
    'staging.order_lines_2nf',
    'public.categories',
    'public.customers',
    'public.products',
    'public.orders',
    'public.order_items'
  ]::regclass[]
  loop
    execute format('alter table %s enable row level security', business_table);
    execute format('alter table %s force row level security', business_table);
    execute format(
      'create policy tenant_isolation on %s for all to public '
      'using (org_id = current_setting(''app.tenant_id'', true)) '
      'with check (org_id = current_setting(''app.tenant_id'', true))',
      business_table
    );
  end loop;
end
$$;
