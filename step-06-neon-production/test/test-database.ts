import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";

/**
 * Where the tests' throwaway Postgres database lives. Runs in Node (the Vitest
 * config and the global setup), never inside the Workers runtime.
 *
 * TEST_DATABASE_URL (from the git-ignored .env) is a direct connection string
 * for a Neon branch made only for tests. Each run creates its own database on
 * that branch, named test_run_<random>, applies every migration to it, points
 * the Worker's Hyperdrive binding at it as the connector role, and drops it at
 * the end. So the tests run real SQL against a real Postgres, through the same
 * role and row-level security as the deployed Worker, and never touch the dev
 * or step-06 branch.
 */

export interface TestDatabase {
  /** Connection string for the branch's existing database, used to create and drop. */
  adminUrl: string;
  /** Name of this run's throwaway database. */
  name: string;
  /** This run's throwaway database as the owner role (BYPASSRLS), for setup and the query check. */
  url: string;
  /** This run's throwaway database as stockroom_connector, for the Worker's Hyperdrive binding. */
  connectorUrl: string;
  /** The connector's password for this run, set by the global setup. */
  connectorPassword: string;
}

/**
 * The test database for this run, or null when TEST_DATABASE_URL is not set.
 *
 * The config and the global setup both call this in the same Node process,
 * so the random name is kept in an environment variable to make them agree.
 */
export function testDatabase(): TestDatabase | null {
  if (existsSync(".env")) {
    process.loadEnvFile(".env");
  }

  const adminUrl = process.env.TEST_DATABASE_URL;
  if (!adminUrl) {
    return null;
  }

  process.env.STOCKROOM_TEST_DB_NAME ??= `test_run_${randomBytes(6).toString("hex")}`;
  const name = process.env.STOCKROOM_TEST_DB_NAME;

  // A fresh password for the connector role each run, so no real one is needed.
  process.env.STOCKROOM_TEST_CONNECTOR_PASSWORD ??= randomBytes(24).toString("base64url");
  const connectorPassword = process.env.STOCKROOM_TEST_CONNECTOR_PASSWORD;

  const url = new URL(adminUrl);
  url.pathname = `/${name}`;

  const connector = new URL(url);
  connector.username = "stockroom_connector";
  connector.password = connectorPassword;

  return { adminUrl, name, url: url.toString(), connectorUrl: connector.toString(), connectorPassword };
}
