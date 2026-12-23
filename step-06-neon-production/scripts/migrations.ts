import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Client } from "pg";

/**
 * A tiny migration runner for the business database (book lesson 19.6):
 * numbered SQL files, each applied once, in order, and recorded.
 *
 * It runs in Node (the `db:migrate` script and the test setup), never in the
 * Worker, and it needs a direct (non-pooled) Neon connection: it holds a
 * session-level advisory lock, which Neon's pooled connections don't support.
 */

/** Files must look like `0001_create_staging.sql`. */
const MIGRATION_FILE = /^\d{4}_[a-z0-9_]+\.sql$/;

/** Any fixed number works; it only has to be the same for every run. */
const MIGRATION_LOCK_KEY = 5_050_505;

export interface MigrationFile {
  name: string;
  sql: string;
  checksum: string;
}

/**
 * Read the migration files in name order.
 *
 * Line endings are normalised before hashing, so a checkout with Windows
 * line endings has the same checksum as one with Unix line endings. A `.sql`
 * file whose name doesn't match the pattern is an error rather than being
 * skipped, so a typo can't hide a migration.
 */
export async function readMigrations(dir: string): Promise<MigrationFile[]> {
  const entries = (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort();

  const misnamed = entries.filter((name) => !MIGRATION_FILE.test(name));
  if (misnamed.length > 0) {
    throw new Error(
      `Migration files must be named like 0001_create_tables.sql; fix: ${misnamed.join(", ")}`,
    );
  }

  return Promise.all(
    entries.map(async (name) => {
      const sql = (await readFile(join(dir, name), "utf8")).replaceAll("\r\n", "\n");
      const checksum = createHash("sha256").update(sql).digest("hex");
      return { name, sql, checksum };
    }),
  );
}

/**
 * Apply every migration that hasn't run yet, and return the names applied.
 *
 * Each file runs in its own transaction together with the row that records
 * it, so a failing file leaves no half-applied change and is not recorded.
 * A file that was already applied and has since been edited stops the run:
 * the fix is a new numbered migration, never an edit to an old one.
 */
export async function applyMigrations(
  client: Client,
  dir: string,
  log: (message: string) => void = () => {},
): Promise<string[]> {
  const files = await readMigrations(dir);

  await client.query("select pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
  try {
    await client.query(`
      create table if not exists public.schema_migrations (
        name text primary key,
        checksum text not null,
        applied_at timestamptz not null default now()
      )
    `);

    const { rows } = await client.query<{ name: string; checksum: string }>(
      "select name, checksum from public.schema_migrations order by name",
    );
    const applied = new Map(rows.map((row) => [row.name, row.checksum]));

    for (const [name, checksum] of applied) {
      const file = files.find((candidate) => candidate.name === name);
      if (!file) {
        throw new Error(`Migration ${name} was applied but its file is missing.`);
      }
      if (file.checksum !== checksum) {
        throw new Error(
          `Migration ${name} was edited after it was applied. Add a new numbered migration instead.`,
        );
      }
    }

    const ran: string[] = [];
    for (const file of files) {
      if (applied.has(file.name)) {
        continue;
      }

      await client.query("begin");
      try {
        await client.query(file.sql);
        await client.query("insert into public.schema_migrations (name, checksum) values ($1, $2)", [
          file.name,
          file.checksum,
        ]);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw new Error(
          `Migration ${file.name} failed and was rolled back: ${(error as Error).message}`,
        );
      }

      log(`applied ${file.name}`);
      ran.push(file.name);
    }

    return ran;
  } finally {
    await client.query("select pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
  }
}
