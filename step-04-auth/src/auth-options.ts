import type { BetterAuthOptions } from "better-auth";
import { jwt } from "better-auth/plugins";
import { organization } from "better-auth/plugins/organization";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { fetchClientMetadataResource } from "./oauth-network";

/** The scope an access token must carry before `/mcp` lets it call the tools. */
export const MCP_TOOL_SCOPE = "mcp:tools";

/** Scopes this server lets an MCP client ask for. */
export const MCP_SCOPES = ["openid", "profile", "email", MCP_TOOL_SCOPE];

export interface AuthOptionsInput {
  /** The Worker's public origin, for example `https://learn-mcp-step-04.example.workers.dev`. */
  baseURL: string;
  /** Better Auth's signing secret, at least 32 characters (book field guide F3). */
  secret: string;
}

/**
 * Better Auth options shared by the Worker (`src/auth.ts`) and the schema CLI
 * (`src/auth.cli.ts`).
 *
 * This module deliberately does not import `cloudflare:workers` or touch a
 * database: the Worker adds the D1 binding per request, and the CLI adds an
 * in-memory SQLite database, so both generate and serve the same schema.
 */
export function authOptions({ baseURL, secret }: AuthOptionsInput) {
  return {
    baseURL,
    secret,

    // Email and password is the only sign-in method in this step. Email
    // verification stays off because the bootcamp has no mail provider; a real
    // client deployment would turn it on before going live.
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
    },

    // The JWT plugin exposes its own `/token` endpoint that mints a session JWT
    // for any signed-in browser session. MCP clients get their tokens from the
    // OAuth endpoints instead, so disable it: a token that proves a session must
    // not be obtainable by a web page.
    disabledPaths: ["/token"],

    plugins: [
      // Signs access tokens as JWTs, so the MCP endpoint can check them without
      // a database lookup. `disableSettingJwtHeader` stops Better Auth from also
      // returning a session JWT in a response header.
      jwt({
        disableSettingJwtHeader: true,
      }),

      // Companies (tenants) and roles. The first member of a company is its
      // admin, which matches the roles this step teaches: `member` and `admin`.
      organization({
        creatorRole: "admin",
      }),

      // The OAuth 2.1 authorization server for MCP. `mcp()` is built on
      // `oauthProvider()`, so we must not add that plugin as well. Keeping the
      // plugin determines the options that make it an MCP resource server:
      // - `resource` is this server's own `/mcp` URL, the audience every token
      //   is bound to (RFC 8707 / RFC 9728), so a token minted for another
      //   server cannot be replayed here;
      // - `loginPage` and `consentPage` are the pages the browser is sent to
      //   during the flow;
      // - `postLogin` ties a consent to the user's company, which is how the
      //   company reaches the access token (see `customAccessTokenClaims`);
      // - Dynamic Client Registration is off by default, and the 2026-07-28
      //   spec now prefers Client ID Metadata Documents (the `cimd()` plugin
      //   below) instead. The two flags keep DCR on as the fallback the spec
      //   still allows, for clients that have not moved over yet. Open
      //   registration means anyone who can reach this Worker may create a
      //   client record; step 16 tightens that.
      mcp({
        resource: `${baseURL}/mcp`,
        scopes: MCP_SCOPES,
        loginPage: "/sign-in",
        consentPage: "/consent",
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        postLogin: {
          // Only used when `shouldRedirect` returns true. Every user starts
          // with exactly one company in this step, so there is nothing to
          // choose and the page is never shown.
          page: "/sign-in",
          shouldRedirect: () => false,
          // The company recorded on the session becomes the consent's
          // reference, so a token issued for this consent names that company.
          consentReferenceId: ({ session }) => {
            const organizationId = session.activeOrganizationId;
            if (typeof organizationId !== "string" || organizationId.length === 0) {
              // Fail closed: a token without a company would let a tool read
              // across tenants later. Every user gets a company when their
              // account is created, so this means something is broken.
              throw new Error("Signed-in user has no active company; cannot issue a token.");
            }
            return organizationId;
          },
        },
        // The company travels inside the access token as `orgId`. The role is
        // deliberately left out: it is looked up from the `member` table on
        // every request, so a demotion takes effect on the next call.
        customAccessTokenClaims: ({ referenceId }) =>
          referenceId === undefined ? {} : { orgId: referenceId },
      }),

      // Client ID Metadata Documents: a client identifies itself with an HTTPS
      // URL that serves a JSON description of itself. The MCP 2026-07-28
      // profile requires `client_name` and `redirect_uris` in that document.
      cimd({
        metadataProfile: "mcp-2026-07-28",
        fetchClientMetadataResource,
      }),
    ],

    databaseHooks: {
      session: {
        create: {
          // Every session starts on the user's company. That company is what
          // the OAuth consent names (see `postLogin` above) and what ends up in
          // the access token as `orgId`, so a session without one could not
          // issue a usable token.
          //
          // A user who has no company yet gets a personal one here. This runs
          // on session creation rather than on user creation because sign-up
          // inserts the user and its first session in the same transaction: a
          // `user.create.after` hook is queued until that transaction finishes,
          // which is too late for the session that was created inside it.
          //
          // One company per user in this step; step 7 introduces choosing one
          // company when connecting.
          before: async (session, context) => {
            if (!context) {
              return;
            }

            const adapter = context.context.adapter;

            const membership = await adapter.findOne<{ organizationId: string }>({
              model: "member",
              where: [{ field: "userId", value: session.userId }],
            });

            if (membership) {
              return { data: { ...session, activeOrganizationId: membership.organizationId } };
            }

            const user = await adapter.findOne<{
              name?: string | null;
              email?: string | null;
            }>({
              model: "user",
              where: [{ field: "id", value: session.userId }],
            });

            if (!user) {
              return;
            }

            // `forceAllowId` keeps the ids generated here. Without it the
            // adapter would mint its own organisation id and the membership
            // below would point at a company that does not exist.
            const organizationId = crypto.randomUUID();
            const now = new Date();

            await adapter.create({
              model: "organization",
              data: {
                id: organizationId,
                name: companyNameFor(user),
                // Unique per user, so two people called Alex never collide.
                slug: `personal-${session.userId}`,
                createdAt: now,
              },
              forceAllowId: true,
            });

            await adapter.create({
              model: "member",
              data: {
                id: crypto.randomUUID(),
                organizationId,
                userId: session.userId,
                // `creatorRole: "admin"` above covers companies made through
                // the organization plugin's API; this hook makes the same
                // choice for the personal company it creates itself.
                role: "admin",
                createdAt: now,
              },
              forceAllowId: true,
            });

            return { data: { ...session, activeOrganizationId: organizationId } };
          },
        },
      },
    },
  } satisfies BetterAuthOptions;
}

function companyNameFor(user: { name?: string | null; email?: string | null }): string {
  const name = (user.name ?? "").trim();
  const fromEmail = (user.email ?? "").split("@")[0]?.trim() ?? "";
  const who = name || fromEmail || "My";

  return `${who}'s company`;
}
