import type { Client } from "pg";
// The seed script runs this file directly in Node, which needs the .ts extension.
import { withConnection } from "./db.ts";

/**
 * The one place that sets which company a database transaction acts for
 * (book lesson 19.9).
 *
 * Row-level security (db/migrations/0006) shows and accepts only rows whose
 * org_id equals current_setting('app.tenant_id'). That setting is made here,
 * with set_config(..., true): the `true` makes it local to the transaction,
 * so it ends at COMMIT or ROLLBACK and a pooled connection Hyperdrive hands to
 * the next request can never carry this company into it.
 *
 * The company always comes from the verified access token (getCaller() in
 * src/mcp-auth.ts), never from a tool's input.
 */

/** Who a tool call acts for, and how to reach the database. */
export interface TenantContext {
  /** The company from the verified token. */
  orgId: string;
  /** The Worker's Hyperdrive binding. */
  hyperdrive: Pick<Hyperdrive, "connectionString">;
}

/**
 * Set the company for the current transaction. The caller must already have
 * run BEGIN; outside a transaction the setting would end with the statement.
 * The ID is passed as a parameter, never pasted into the SQL.
 */
export async function setTenant(client: Client, orgId: string): Promise<void> {
  if (orgId.trim() === "") {
    throw new Error("A tenant transaction needs a company ID.");
  }
  await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
}

/**
 * Run `work` in one transaction on an open client, acting for `orgId`:
 * BEGIN, set the company, run, COMMIT (or ROLLBACK on any error, so a failed
 * write leaves nothing half done).
 */
export async function inTenantTransaction<T>(
  client: Client,
  orgId: string,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  await client.query("begin");
  try {
    await setTenant(client, orgId);
    const result = await work(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  }
}

/**
 * Every tool's database work goes through here: one connection through
 * Hyperdrive, one transaction, the company from the token.
 */
export function forTenant<T>(
  ctx: TenantContext,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  return withConnection(ctx.hyperdrive.connectionString, (client) =>
    inTenantTransaction(client, ctx.orgId, work),
  );
}
