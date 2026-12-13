import { Client } from "pg";
import { copyDemoCompany } from "./demo-company.ts";

/**
 * `npm run db:seed -- <orgId>`: copy the demo company's sales data into your
 * own company, so your signed-in account sees it in Claude and ChatGPT.
 *
 * Your orgId is the company in your access token. The easiest way to find it:
 * ask Claude to call list_company_members while connected to this server, and
 * read the orgId it returns.
 *
 * It writes to the database in MIGRATION_DATABASE_URL (from .env), so check
 * that it names the branch you mean before you run it. It never prints the
 * connection string.
 */
async function main(): Promise<void> {
  const orgId = process.argv[2];
  if (!orgId) {
    throw new Error("Usage: npm run db:seed -- <orgId>");
  }

  const connectionString = process.env.MIGRATION_DATABASE_URL;
  if (!connectionString) {
    throw new Error("MIGRATION_DATABASE_URL is not set. Copy .env.example to .env and fill it in.");
  }

  const client = new Client({ connectionString });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));

  await client.connect();
  try {
    const { rows } = await client.query<{ database: string }>("select current_database() as database");
    console.log(`Copying the demo company into ${orgId} in database "${rows[0]?.database}"`);

    const copied = await copyDemoCompany(client, orgId);
    console.log(
      `Copied ${copied.orders} orders with ${copied.orderItems} order lines, ` +
        `${copied.customers} customers, ${copied.products} products, ` +
        `${copied.categories} categories and ${copied.flatSales} spreadsheet rows.`,
    );
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
