-- 0005: the least-privilege connector role the Worker uses.
--
-- Two roles from step 06 on:
--   * the OWNER (neondb_owner, the role these migrations run as) owns the
--     tables and changes the schema. Neon makes console-created roles members
--     of neon_superuser, which has BYPASSRLS, so the owner skips every
--     row-level security policy. The Worker never connects as it.
--   * the CONNECTOR (stockroom_connector, made here) is what Hyperdrive logs in
--     as. It can read and write business rows and nothing else: it owns no
--     table, can't create or alter one, can't TRUNCATE, and has NOBYPASSRLS, so
--     every policy applies to it.
--
-- The role is made here in SQL, not in the Neon console, because a role made
-- in the console or API joins neon_superuser and gets BYPASSRLS. It is made
-- without a password; scripts/set-connector-password.ts sets one, on each
-- branch, from your own terminal, so no password is ever in this repository.
--
-- Roles belong to the whole branch, not one database, and the test run
-- migrates a fresh database on a branch that may already have the role, so
-- this creates it only once and then re-applies the safe attributes.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'stockroom_connector') then
    create role stockroom_connector
      login nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
  end if;
  -- Postgres lets only a superuser even mention SUPERUSER or REPLICATION in
  -- ALTER ROLE, and Neon's owner is not one, so re-apply the attributes the
  -- owner may change and check the other two instead.
  alter role stockroom_connector login nocreatedb nocreaterole nobypassrls;
  if exists (select 1 from pg_roles
              where rolname = 'stockroom_connector' and (rolsuper or rolreplication)) then
    raise exception 'stockroom_connector has SUPERUSER or REPLICATION; drop the role and migrate again';
  end if;
end
$$;

-- The connector may reach the two schemas, but create nothing in them.
revoke create on schema public from public;
grant usage on schema public, staging to stockroom_connector;

-- The five sales tables: read and write rows, nothing more. The identity
-- columns need their sequences.
grant select, insert, update, delete
  on public.categories, public.customers, public.products, public.orders, public.order_items
  to stockroom_connector;
grant usage on all sequences in schema public to stockroom_connector;

-- The flat spreadsheet and the normalization steps: read only, for
-- compare_designs. The server never writes them.
grant select on all tables in schema staging to stockroom_connector;

-- The migration records are the owner's business, not the Worker's.
revoke all on public.schema_migrations from stockroom_connector;

-- Row-level security does not apply to TRUNCATE, which empties a table for
-- every company at once, so neither role may do it. A table's owner gets every
-- privilege by default, so the owner's own TRUNCATE is revoked too; a later
-- migration that creates a table must revoke it again (the tests check).
revoke truncate on all tables in schema public, staging from public, stockroom_connector, current_user;

-- No function in these schemas should run with someone else's rights for the
-- connector. There are none today; this keeps any future one closed by default.
revoke execute on all functions in schema public, staging from public;
alter default privileges in schema public, staging revoke execute on functions from public;
