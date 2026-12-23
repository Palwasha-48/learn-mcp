import { existsSync } from "node:fs";
import { bindings, defineConfig } from "cf/config";

/**
 * Step 06's Worker, deployed beside the earlier steps as learn-mcp-step-06.
 *
 * Every resource here is step 06's own, never step 05's, so a change here can
 * never break an earlier step while it is graded.
 *
 * The Worker reaches Neon only through Hyperdrive, as the connector role, and
 * holds no connection string of its own.
 */

// Local development reads the Hyperdrive binding's connection string from a
// git-ignored .env file (it holds a password, so it is never written here).
// loadEnvFile never overwrites a variable that is already set, which is how the
// test config points the binding at its own throwaway database instead.
if (existsSync(".env")) {
	process.loadEnvFile(".env");
}

export default defineConfig({
	worker: {
		name: "learn-mcp-step-06",
		compatibilityDate: "2026-12-14",
		entrypoint: "src/index.ts",
		env: {
			// Better Auth's sign-in database (learn-mcp-step-06-auth): users,
			// sessions, accounts, companies and members only.
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-06-auth",
				id: "ff2a0fc6-1930-4a2f-af1f-e07d1b9c1fab",
			}),
			// Neon, through Hyperdrive: pooled connections to the step-06 branch as
			// the least-privilege connector role, with query caching off
			// (set when the config was created). The ID is not a secret.
			HYPERDRIVE: bindings.hyperdrive({
				id: "1103dcec7ccb45fbb295001833855150",
				dev: {
					// The connector role on the dev branch, from .env. Never commit it.
					connectionString: process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE,
				},
			}),
			// Better Auth's signing secret. Locally it comes from .dev.vars; when
			// deployed, you set it in your own terminal (see NOTES.md).
			BETTER_AUTH_SECRET: bindings.secret(),
		},
	},
});
