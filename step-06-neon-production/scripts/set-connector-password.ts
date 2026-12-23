import { randomBytes } from "node:crypto";
import { Client } from "pg";

/**
 * `npm run db:connector-password`: give the stockroom_connector role a new,
 * random password on the branch in MIGRATION_DATABASE_URL, and print the
 * connector's connection string ONCE, in your terminal.
 *
 * Run it yourself, in your own terminal, never through Claude: the output is a
 * password. Run it once per branch (dev, then step-06), after the migrations,
 * and paste what it prints:
 *   - for the dev branch: into .env as
 *     CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE (for npm run dev)
 *   - for the step-06 branch: the password into hyperdrive.json, for
 *     `npx cf hyperdrive create`
 *
 * Running it again replaces the password, so anything using the old one (the
 * Hyperdrive config) has to be updated too.
 */
async function main(): Promise<void> {
  const ownerUrl = process.env.MIGRATION_DATABASE_URL;
  if (!ownerUrl) {
    throw new Error("MIGRATION_DATABASE_URL is not set. Point it at the branch's owner role (see .env.example).");
  }

  // 24 random bytes is 192 bits, far above Neon's minimum for SQL-set passwords.
  const password = randomBytes(24).toString("base64url");

  const client = new Client({ connectionString: ownerUrl });
  client.on("error", (error: Error & { code?: string }) =>
    console.error("Postgres connection error", { code: error.code ?? "unknown" }),
  );
  await client.connect();
  try {
    const role = await client.query("select 1 from pg_roles where rolname = 'stockroom_connector'");
    if (role.rowCount === 0) {
      throw new Error("stockroom_connector does not exist on this branch yet. Run npm run db:migrate first.");
    }

    // ALTER ROLE can't take a $1 parameter, so the password travels as a
    // parameter into a transaction-local setting, and a DO block quotes it
    // with %L. The statement text never contains it.
    await client.query("begin");
    await client.query("select set_config('stockroom.connector_password', $1, true)", [password]);
    await client.query(`do $$
      begin
        execute format('alter role stockroom_connector with login password %L',
                       current_setting('stockroom.connector_password'));
      end
    $$`);
    await client.query("commit");
  } finally {
    await client.end();
  }

  const connector = new URL(ownerUrl);
  connector.username = "stockroom_connector";
  connector.password = password;
  console.log(`New password set on database "${connector.pathname.slice(1)}" at ${connector.hostname}.`);
  console.log("Connector connection string (shown once; paste it where NOTES.md says, then clear this terminal):");
  console.log(connector.toString());
}

main().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
