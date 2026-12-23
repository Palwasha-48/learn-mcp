import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { applyMigrations } from "./migrations.ts";

/**
 * `npm run db:migrate`: apply db/migrations/*.sql to the database in
 * MIGRATION_DATABASE_URL (read from the git-ignored .env file).
 *
 * Use Neon's direct connection string here, not the pooled one. To migrate a
 * different branch (for example a fresh one before a deploy), change the value
 * in .env; the script never prints it, because it holds the password.
 */
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");

async function main(): Promise<void> {
  const connectionString = process.env.MIGRATION_DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      "MIGRATION_DATABASE_URL is not set. Copy .env.example to .env and add the branch's direct connection string.",
    );
  }

  const client = new Client({ connectionString });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));

  await client.connect();
  try {
    const { rows } = await client.query<{ database: string }>("select current_database() as database");
    console.log(`Migrating database "${rows[0]?.database}"`);

    const ran = await applyMigrations(client, MIGRATIONS_DIR, (message) => console.log(message));
    console.log(ran.length === 0 ? "Already up to date." : `Applied ${ran.length} migration(s).`);
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
