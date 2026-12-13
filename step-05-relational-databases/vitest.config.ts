import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { testDatabase } from "./test/test-database";

const database = testDatabase();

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
          // Always set, so the dev branch in .dev.vars never reaches a test:
          // either this run's throwaway database, or empty, which makes the
          // database tests skip.
          DATABASE_URL: database?.url ?? "",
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
    // password. Twenty seconds still fails a hung test quickly.
    testTimeout: 20_000,
  },
});
