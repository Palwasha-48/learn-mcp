import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      // Read the Worker's bindings from cloudflare.config.ts.
      config: true,
      miniflare: {
        // A fresh clone has no .dev.vars, so tests supply their own fake signing
        // secret. It only ever exists inside a test run.
        bindings: {
          BETTER_AUTH_SECRET: "test-only-secret-that-is-at-least-32-chars",
        },
      },
    }),
  ],
  test: {
    // Reads the D1 migration files in Node; their contents are injected into
    // each test so it can apply them to its own database.
    globalSetup: ["./test/global-setup.ts"],
    // Workers tests pay a per-test startup cost (a fresh module graph and local
    // D1), and the default five seconds is tight once sign-up also hashes a
    // password. Twenty seconds still fails a hung test quickly.
    testTimeout: 20_000,
  },
});
