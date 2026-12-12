import { bindings, defineConfig } from "cf/config";

/**
 * Step 05's Worker, deployed beside the earlier steps as learn-mcp-step-05.
 *
 * Both resource IDs are placeholders until step 05's own resources exist, so
 * this step can never touch step 04's sign-in database or notes store.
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
				id: "REPLACE_WITH_learn-mcp-step-05-auth_ID",
			}),
			// Kept only so the copied notes tools still build. The README replaces
			// them, and this binding, with Neon sales data later in this step.
			NOTES: bindings.kv({
				id: "REPLACE_BEFORE_DEPLOY_step05_notes_placeholder",
			}),
			// Better Auth's signing secret. Locally it comes from .dev.vars; when
			// deployed, you set it in your own terminal with
			// `npx cf workers secrets update BETTER_AUTH_SECRET`.
			BETTER_AUTH_SECRET: bindings.secret(),
		},
	},
});
