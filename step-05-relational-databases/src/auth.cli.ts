import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { authOptions } from "./auth-options";

/**
 * Configuration used only by Better Auth's schema CLI:
 *
 *   npx auth generate --config src/auth.cli.ts --output migrations/0001_auth.sql --yes
 *
 * The CLI only needs the table shape, so it runs the same options against an
 * empty in-memory SQLite database and a throwaway secret. The Worker never
 * imports this file; it builds its own instance per request with D1
 * (see `src/auth.ts`).
 */
export const auth = betterAuth({
  ...authOptions({
    baseURL: "http://localhost:8787",
    // Not a real secret: the CLI never signs or verifies anything with it.
    secret: "cli-only-placeholder-secret-change-me-now",
  }),
  database: new DatabaseSync(":memory:"),
});
