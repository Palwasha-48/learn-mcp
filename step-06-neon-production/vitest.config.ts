import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { testDatabase } from "./test/test-database";

const database = testDatabase();

// cloudflare.config.ts reads the Hyperdrive binding's local connection string
// from this variable. Set it before the plugin loads that file, and always set
// it, so the dev branch in .env never reaches a test: either this run's
// throwaway database as the connector role, or an address that refuses
// connections, which the database tests skip.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE =
  database?.connectorUrl ?? "postgresql://not-configured:unused@127.0.0.1:9/none";

export default defineConfig({
  plugins: [
    cloudflareTest({
      // Read the Worker's bindings from cloudflare.config.ts.
      config: true,
      miniflare: {
        bindings: {
          // A fresh clone has no .dev.vars, so tests supply their own fake
          // signing secret. It only ever exists inside a test run.
          BETTER_AUTH_SECRET: "test-only-secret-that-is-at-least-32-chars",
          // Test-only: this run's database as the owner role, for seeding and
          // the query check. The Worker itself has no such binding.
          TEST_OWNER_DATABASE_URL: database?.url ?? "",
        },
      },
    }),
  ],
  test: {
    // Runs in Node before the tests: reads the D1 migration files, and creates
    // and migrates this run's throwaway Postgres database (dropped at the end).
    globalSetup: ["./test/global-setup.ts"],
    // Workers tests pay a per-test startup cost (a fresh module graph and local
    // D1), and the default five seconds is tight once sign-up also hashes a
    // password. The database tests also open several connections to Neon, at one to
    // three seconds each on a slow link, so allow a minute.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
