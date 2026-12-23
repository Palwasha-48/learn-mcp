import { env } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";
import { withConnection } from "../src/db";
import { forTenant, inTenantTransaction } from "../src/tenant";

/**
 * The connection and tenant modules, through the Worker's own Hyperdrive
 * binding (this run's throwaway database, as stockroom_connector). They skip
 * when TEST_DATABASE_URL is not set.
 */
const testDatabaseName = inject("testDatabaseName");
const ctx = (orgId: string) => ({ orgId, hyperdrive: env.HYPERDRIVE });

describe("Step 06 tenant transactions", () => {
  it("refuses to start a tenant transaction without a company", async () => {
    // No database is needed: the check happens before any query.
    const client = { query: async () => ({ rows: [] }) } as never;
    await expect(inTenantTransaction(client, "  ", async () => "ran")).rejects.toThrow(/company ID/);
  });
});

describe.skipIf(testDatabaseName === "")("Step 06 database connection through Hyperdrive", () => {
  it("reaches this run's throwaway database as the connector role, never the dev branch", async () => {
    const who = await forTenant(ctx("org-a"), async (client) => {
      const { rows } = await client.query<{ database: string; role: string }>(
        "select current_database() as database, current_user as role",
      );
      return rows[0];
    });

    expect(who).toEqual({ database: testDatabaseName, role: "stockroom_connector" });
  });

  it("sets the company for the transaction only, so it can't leak to the next one", async () => {
    const seen = await withConnection(env.HYPERDRIVE.connectionString, async (client) => {
      const setting = async () =>
        (await client.query<{ tenant: string | null }>("select current_setting('app.tenant_id', true) as tenant"))
          .rows[0]?.tenant ?? null;

      const inside = await inTenantTransaction(client, "org-a", setting);
      // The same connection, after COMMIT: what a pooled connection would
      // carry into the next request.
      const after = await setting();
      return { inside, after };
    });

    expect(seen.inside).toBe("org-a");
    // Unset reads as NULL, or "" once the name has been used on this session.
    expect(seen.after ?? "").toBe("");
  });

  it("rolls back everything when the work fails", async () => {
    await expect(
      forTenant(ctx("org-rollback"), async (client) => {
        await client.query("insert into public.categories (org_id, name) values ($1, 'Half done')", [
          "org-rollback",
        ]);
        throw new Error("stop after the first write");
      }),
    ).rejects.toThrow("stop after the first write");

    const left = await forTenant(ctx("org-rollback"), async (client) => {
      const { rows } = await client.query<{ n: number }>(
        "select count(*)::int as n from public.categories where org_id = $1",
        ["org-rollback"],
      );
      return rows[0]?.n;
    });
    expect(left).toBe(0);
  });

  it("sends values as parameters, so a quote in the input is just data", async () => {
    const echoed = await forTenant(ctx("org-a"), async (client) => {
      const { rows } = await client.query<{ value: string }>("select $1::text as value", [
        "O'Brien'; drop table public.orders; --",
      ]);
      return rows[0]?.value;
    });

    expect(echoed).toBe("O'Brien'; drop table public.orders; --");
  });

  it("passes a failed query's error to the caller and still serves the next request", async () => {
    await expect(forTenant(ctx("org-a"), (client) => client.query("select * from no_such_table"))).rejects.toThrow(
      /no_such_table/,
    );

    const value = await forTenant(ctx("org-a"), async (client) => {
      const { rows } = await client.query<{ value: number }>("select 1 as value");
      return rows[0]?.value;
    });
    expect(value).toBe(1);
  });
});
