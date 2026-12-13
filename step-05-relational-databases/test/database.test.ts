import { env } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";
import { DatabaseNotConfiguredError, withDatabase } from "../src/db";

const testDatabaseName = inject("testDatabaseName");

describe("Step 05 database connection", () => {
  it("refuses to connect, with the fix in the message, when DATABASE_URL is missing", async () => {
    await expect(withDatabase({ DATABASE_URL: "" }, async () => "unreachable")).rejects.toThrow(
      DatabaseNotConfiguredError,
    );
  });
});

// These run real SQL from inside the Workers runtime against this run's
// throwaway Neon database. They skip when TEST_DATABASE_URL is not set.
describe.skipIf(testDatabaseName === "")("Step 05 database connection to Neon", () => {
  it("reaches this run's throwaway database, never the dev branch", async () => {
    const database = await withDatabase(env, async (client) => {
      const { rows } = await client.query<{ name: string }>("select current_database() as name");
      return rows[0]?.name;
    });

    expect(database).toBe(testDatabaseName);
  });

  it("finds the migration table the runner created", async () => {
    const table = await withDatabase(env, async (client) => {
      const { rows } = await client.query<{ table: string | null }>(
        "select to_regclass('public.schema_migrations')::text as table",
      );
      return rows[0]?.table;
    });

    expect(table).toBe("schema_migrations");
  });

  it("sends values as parameters, so a quote in the input is just data", async () => {
    const echoed = await withDatabase(env, async (client) => {
      const { rows } = await client.query<{ value: string }>("select $1::text as value", [
        "O'Brien'; drop table schema_migrations; --",
      ]);
      return rows[0]?.value;
    });

    expect(echoed).toBe("O'Brien'; drop table schema_migrations; --");
  });

  it("passes a failed query's error to the caller and still serves the next request", async () => {
    await expect(
      withDatabase(env, (client) => client.query("select * from no_such_table")),
    ).rejects.toThrow(/no_such_table/);

    const value = await withDatabase(env, async (client) => {
      const { rows } = await client.query<{ value: number }>("select 1 as value");
      return rows[0]?.value;
    });

    expect(value).toBe(1);
  });
});
