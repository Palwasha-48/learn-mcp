import { env } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";
import { withConnection } from "../src/db";
import { asOwner, BUSINESS_TABLES } from "./owner";

/**
 * The database's own guards (book lessons 19.8 to 19.10), checked on this
 * run's throwaway database: the connector role's rights, forced row-level
 * security with USING and WITH CHECK on every business table, and the gaps
 * row-level security doesn't cover.
 */
const testDatabaseName = inject("testDatabaseName");
const asConnector = <T>(work: Parameters<typeof withConnection<T>>[1]) =>
  withConnection(env.HYPERDRIVE.connectionString, work);

describe.skipIf(testDatabaseName === "")("Step 06 least-privilege connector role", () => {
  it("has NOBYPASSRLS and no superuser, role-making or database-making rights", async () => {
    const role = await asOwner(async (client) => {
      const { rows } = await client.query(
        `select rolbypassrls, rolsuper, rolcreaterole, rolcreatedb, rolcanlogin,
                pg_has_role('stockroom_connector', 'neon_superuser', 'member') as in_neon_superuser
           from pg_roles where rolname = 'stockroom_connector'`,
      );
      return rows[0];
    });

    // The one line this whole step rests on: a BYPASSRLS connector skips every policy.
    expect(role?.rolbypassrls).toBe(false);
    expect(role).toMatchObject({
      rolsuper: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolcanlogin: true,
      in_neon_superuser: false,
    });
  });

  it("owns no table and can't create, alter or drop one", async () => {
    const owned = await asOwner(async (client) => {
      const { rows } = await client.query<{ n: number }>(
        `select count(*)::int as n from pg_class c
           join pg_roles r on r.oid = c.relowner
          where r.rolname = 'stockroom_connector'`,
      );
      return rows[0]?.n;
    });
    expect(owned).toBe(0);

    await asConnector(async (client) => {
      await expect(client.query("create table public.sneaky (id int)")).rejects.toThrow(/permission denied/);
      await expect(client.query("create table staging.sneaky (id int)")).rejects.toThrow(/permission denied/);
      await expect(client.query("alter table public.orders add column sneaky int")).rejects.toThrow(
        /must be owner/,
      );
      await expect(client.query("drop table public.order_items")).rejects.toThrow(/must be owner/);
    });
  });

  it("can't read the migration records", async () => {
    await asConnector(async (client) => {
      await expect(client.query("select * from public.schema_migrations")).rejects.toThrow(/permission denied/);
    });
  });
});

describe.skipIf(testDatabaseName === "")("Step 06 row-level security on every business table", () => {
  it("is enabled and forced on every table with an org_id column, and only those", async () => {
    const tables = await asOwner(async (client) => {
      const { rows } = await client.query<{ name: string; rls: boolean; forced: boolean }>(
        `select format('%I.%I', n.nspname, c.relname) as name,
                c.relrowsecurity as rls, c.relforcerowsecurity as forced
           from pg_class c
           join pg_namespace n on n.oid = c.relnamespace
          where c.relkind = 'r'
            and n.nspname in ('public', 'staging')
            and exists (select 1 from pg_attribute a
                         where a.attrelid = c.oid and a.attname = 'org_id' and not a.attisdropped)
          order by 1`,
      );
      return rows;
    });

    expect(tables.map((table) => table.name)).toEqual([...BUSINESS_TABLES].sort());
    for (const table of tables) {
      expect(table, table.name).toMatchObject({ rls: true, forced: true });
    }
  });

  it("has one policy per table, for every role and command, with USING and WITH CHECK on the company", async () => {
    const policies = await asOwner(async (client) => {
      const { rows } = await client.query<{
        name: string;
        roles: string[];
        cmd: string;
        qual: string;
        with_check: string;
      }>(
        `select format('%I.%I', schemaname, tablename) as name, roles::text[] as roles, cmd, qual, with_check
           from pg_policies
          where schemaname in ('public', 'staging')
          order by 1`,
      );
      return rows;
    });

    expect(policies.map((policy) => policy.name)).toEqual([...BUSINESS_TABLES].sort());
    for (const policy of policies) {
      expect(policy.roles, policy.name).toEqual(["public"]);
      expect(policy.cmd, policy.name).toBe("ALL");
      expect(policy.qual, policy.name).toBe("(org_id = current_setting('app.tenant_id'::text, true))");
      expect(policy.with_check, policy.name).toBe("(org_id = current_setting('app.tenant_id'::text, true))");
    }
  });
});

describe.skipIf(testDatabaseName === "")("Step 06 gaps row-level security doesn't cover (lesson 19.10)", () => {
  it("gives neither role TRUNCATE on any table, because policies don't apply to it", async () => {
    const truncatable = await asOwner(async (client) => {
      const { rows } = await client.query<{ role: string; table: string }>(
        `select r.role, format('%I.%I', n.nspname, c.relname) as table
           from pg_class c
           join pg_namespace n on n.oid = c.relnamespace
           cross join (values ('stockroom_connector'), (current_user::text)) as r(role)
          where c.relkind in ('r', 'p') and n.nspname in ('public', 'staging')
            and has_table_privilege(r.role, c.oid, 'TRUNCATE')`,
      );
      return rows;
    });
    expect(truncatable).toEqual([]);

    await asConnector(async (client) => {
      await expect(client.query("truncate public.orders cascade")).rejects.toThrow(/permission denied/);
    });
  });

  it("leaves the connector no SECURITY DEFINER function to call", async () => {
    const functions = await asOwner(async (client) => {
      const { rows } = await client.query<{ name: string }>(
        `select format('%I.%I', n.nspname, p.proname) as name
           from pg_proc p
           join pg_namespace n on n.oid = p.pronamespace
          where p.prosecdef
            and n.nspname not in ('pg_catalog', 'information_schema')
            and has_function_privilege('stockroom_connector', p.oid, 'EXECUTE')`,
      );
      return rows;
    });
    expect(functions).toEqual([]);
  });

  it("leaves the connector no view that runs as its owner, and no materialized view", async () => {
    const views = await asOwner(async (client) => {
      const { rows } = await client.query<{ name: string; kind: string }>(
        `select format('%I.%I', n.nspname, c.relname) as name, c.relkind::text as kind
           from pg_class c
           join pg_namespace n on n.oid = c.relnamespace
          where n.nspname in ('public', 'staging')
            and (c.relkind = 'm'
                 or (c.relkind = 'v'
                     and not coalesce('security_invoker=true' = any(c.reloptions), false)))
            and has_table_privilege('stockroom_connector', c.oid, 'SELECT')`,
      );
      return rows;
    });
    expect(views).toEqual([]);
  });
});
