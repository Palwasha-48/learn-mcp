import { AsyncLocalStorage } from "node:async_hooks";
import { requireMcpAuth } from "@better-auth/mcp";
import { baseUrlFor, createAuth } from "./auth";
import { MCP_TOOL_SCOPE } from "./auth-options";

/**
 * The identity of the person a tool call is acting for.
 *
 * `userId` and `orgId` come only from the verified access token. `role` is read
 * from the membership table on every request, so a demotion or removal applies
 * to the next call instead of waiting for the token to expire.
 */
export interface Caller {
  userId: string;
  orgId: string;
  role: string;
}

/**
 * Request-scoped identity for tool handlers.
 *
 * The MCP handler is created once at module level (the agents SDK requirement),
 * so per-request state cannot be closed over at creation time. `protectMcpRequest`
 * opens this store around one authenticated request; `getCaller()` reads it.
 * There is deliberately no default: a tool that runs without an authenticated
 * caller fails loudly rather than acting for the wrong person.
 */
const callerStorage = new AsyncLocalStorage<Caller>();

export function getCaller(): Caller {
  const caller = callerStorage.getStore();

  if (!caller) {
    throw new Error(
      "getCaller() is only available inside an authenticated /mcp request. " +
        "Call tools through the protected MCP endpoint.",
    );
  }

  return caller;
}

/** A valid token whose company and membership do not line up. */
function forbidden(message: string): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32001, message },
      id: null,
    }),
    {
      status: 403,
      headers: { "content-type": "application/json" },
    },
  );
}

/**
 * Resolve the caller from verified claims, failing closed on anything missing.
 *
 * The company is the token's `orgId` claim. It is never a tool argument, so a
 * model cannot ask for another company's data. Membership is re-checked here,
 * on every request, rather than trusting the role captured when the token was
 * issued.
 */
async function callerFromClaims(
  env: Env,
  claims: { sub?: unknown; orgId?: unknown },
): Promise<Caller | null> {
  const userId = claims.sub;
  const orgId = claims.orgId;

  if (typeof userId !== "string" || userId.length === 0) {
    return null;
  }

  if (typeof orgId !== "string" || orgId.length === 0) {
    return null;
  }

  const membership = await env.AUTH_DB.prepare(
    `select role from "member" where userId = ? and organizationId = ? limit 1`,
  )
    .bind(userId, orgId)
    .first<{ role: string }>();

  if (!membership || typeof membership.role !== "string" || membership.role.length === 0) {
    return null;
  }

  return { userId, orgId, role: membership.role };
}

/**
 * Verify the bearer token before an MCP request reaches the handler.
 *
 * `requireMcpAuth` checks the JWT signature against this server's own keys,
 * plus the issuer, expiry, `azp` client claim and this server's `/mcp` audience.
 * A missing or invalid token gets an RFC 6750 `401` whose `WWW-Authenticate`
 * header points at the RFC 9728 protected-resource metadata, which is what lets
 * a client start the sign-in flow. A token without `mcp:tools` gets a `403`
 * `insufficient_scope` challenge instead.
 *
 * Only after those checks does this function look up the caller's current
 * membership and run the inner handler inside the request-scoped store.
 */
export function protectMcpRequest(
  request: Request,
  env: Env,
  handler: (request: Request) => Response | Promise<Response>,
): Promise<Response> {
  const auth = createAuth(env, request);

  const protectedHandler = requireMcpAuth(
    auth,
    async (authenticatedRequest, claims) => {
      const caller = await callerFromClaims(env, claims);

      if (!caller) {
        return forbidden(
          "This token does not name a company you belong to. Reconnect the connector, or ask a company admin to restore your access.",
        );
      }

      return callerStorage.run(caller, () => handler(authenticatedRequest));
    },
    {
      // `mcp()` binds every issued token to this exact URL, so the audience
      // check rejects a token minted for another MCP server, even one run by
      // the same company.
      resource: `${baseUrlFor(request)}/mcp`,
      requiredScopes: [MCP_TOOL_SCOPE],
    },
  );

  return protectedHandler(request);
}
