import { Client } from "pg";

/**
 * The only module that talks to Neon Postgres. Tools call `withDatabase`; they
 * never import `pg` or open a connection themselves.
 *
 * One client per request: a Worker must not keep a connection (or any data) in
 * memory between requests, and Cloudflare's TCP sockets cannot be created in
 * global scope and shared across requests. Step 6 puts Hyperdrive in front of
 * Neon so these short connections are pooled, without changing this API.
 */

/** Thrown when the Worker has no DATABASE_URL, with the fix in the message. */
export class DatabaseNotConfiguredError extends Error {
  constructor() {
    super(
      "DATABASE_URL is not set. Locally, add it to .dev.vars (see .dev.vars.example). " +
        "When deployed, run: npx cf workers secrets update DATABASE_URL",
    );
    this.name = "DatabaseNotConfiguredError";
  }
}

/**
 * Open a connection, run `work` with it, and always close it.
 *
 * pg emits an `error` event when an open connection drops (for example when
 * Neon restarts a compute). With no listener that event is thrown as an
 * unhandled error and crashes the request, so we attach one that logs it; the
 * query that was running still rejects, and `work`'s caller sees that error.
 */
export async function withDatabase<T>(
  env: Pick<Env, "DATABASE_URL">,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const connectionString = env.DATABASE_URL;
  if (!connectionString) {
    throw new DatabaseNotConfiguredError();
  }

  const client = new Client({ connectionString });
  // Once we have asked to close, the Workers socket can still report that it
  // closed; that is the shutdown we asked for, not a failure worth logging.
  let closing = false;
  client.on("error", (error) => {
    if (closing) return;
    // Never log the connection string: it holds the database password.
    console.error("Postgres connection error:", error.message);
  });

  await client.connect();
  try {
    return await work(client);
  } finally {
    closing = true;
    await client.end();
  }
}
