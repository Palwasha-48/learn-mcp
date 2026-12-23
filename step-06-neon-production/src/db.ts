import { Client } from "pg";

/**
 * Opens and closes one Postgres connection. Only src/tenant.ts calls this:
 * tools never open a connection or a transaction themselves.
 *
 * From step 06 the Worker reaches Neon only through its Hyperdrive binding.
 * Hyperdrive keeps a pool of connections to Neon near the database, so the
 * short connection a Worker request opens here is cheap: it goes to Hyperdrive
 * on Cloudflare's network, not across the internet to Neon. A Worker still
 * must not keep a connection (or any data) in memory between requests.
 */
export async function withConnection<T>(
  connectionString: string,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString });
  // Once we have asked to close, the Workers socket can still report that it
  // closed; that is the shutdown we asked for, not a failure worth logging.
  let closing = false;
  client.on("error", (error: Error & { code?: string }) => {
    if (closing) return;
    // Log the error's code only: a message can quote a value from a row, and
    // the connection string holds a password.
    console.error("Postgres connection error", { code: error.code ?? "unknown" });
  });

  await client.connect();
  try {
    return await work(client);
  } finally {
    closing = true;
    await client.end();
  }
}
