import { bindings, defineConfig } from "cf/config";

/**
 * Step 05's Worker, deployed beside the earlier steps as learn-mcp-step-05.
 *
 * Every resource here is step 05's own, never step 04's, so a change here can
 * never break an earlier step while it is graded.
 */
export default defineConfig({
	worker: {
		name: "learn-mcp-step-05",
		compatibilityDate: "2026-12-12",
		entrypoint: "src/index.ts",
		env: {
			// Better Auth's sign-in database (learn-mcp-step-05-auth): users,
			// sessions, accounts, companies and members only.
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-05-auth",
				id: "4b856bf5-9f3d-43b6-8c0a-5aca607e9298",
			}),
			// Better Auth's signing secret. Locally it comes from .dev.vars; when
			// deployed, you set it in your own terminal with
			// `npx cf workers secrets update BETTER_AUTH_SECRET`.
			BETTER_AUTH_SECRET: bindings.secret(),
			// Neon Postgres, the business database. Locally it comes from
			// .dev.vars (the dev branch's pooled string); when deployed, you set
			// it in your own terminal with
			// `npx cf workers secrets update DATABASE_URL` (the step-05 branch).
			DATABASE_URL: bindings.secret(),
		},
	},
});
