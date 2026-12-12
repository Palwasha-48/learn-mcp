import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";
import { createAuth } from "../src/auth";
import { callbackSource } from "../src/auth-pages";
import { getCaller, protectMcpRequest } from "../src/mcp-auth";
import {
  ORIGIN,
  PASSWORD,
  call,
  clearAuthTables,
  formBody,
  jwtClaims,
  locationOf,
  mintAccessToken,
  pkce,
  row,
  sessionCookie,
  signUp,
} from "./support";

const CIMD_CLIENT_ID = "https://client.example/client.json";
const CIMD_REDIRECT_URI = "https://client.example/callback";

beforeEach(async () => {
  // Every test starts from an empty database with the Better Auth schema, so a
  // local `wrangler dev` database is never a hidden dependency.
  await applyD1Migrations(env.AUTH_DB, inject("d1Migrations"));
  await clearAuthTables();
});

describe("Step 04 OAuth discovery", () => {
  it("publishes the protected-resource metadata an MCP client looks for", async () => {
    const response = await call("/.well-known/oauth-protected-resource/mcp");

    expect(response.status).toBe(200);

    const metadata = (await response.json()) as {
      resource: string;
      authorization_servers: string[];
      scopes_supported?: string[];
    };

    expect(metadata.resource).toBe(`${ORIGIN}/mcp`);
    expect(metadata.authorization_servers).toEqual([`${ORIGIN}/api/auth`]);
    expect(metadata.scopes_supported).toContain("mcp:tools");
  });

  it("publishes authorization-server metadata that advertises CIMD and DCR", async () => {
    const response = await call("/.well-known/oauth-authorization-server/api/auth");

    expect(response.status).toBe(200);

    const metadata = (await response.json()) as {
      issuer: string;
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint?: string;
      client_id_metadata_document_supported?: boolean;
    };

    expect(metadata.issuer).toBe(`${ORIGIN}/api/auth`);
    expect(metadata.authorization_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/authorize`);
    expect(metadata.token_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/token`);
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    expect(metadata.registration_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/register`);
  });

  it("does not serve the JWT plugin's session-token endpoint", async () => {
    const response = await call("/api/auth/token");

    expect(response.status).toBe(404);
  });
});

describe("Step 04 sign-in pages", () => {
  it("explains how to start when opened without an authorization request", async () => {
    const response = await call("/sign-in");

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Start from your AI app");
  });

  it("refuses an authorization request whose signature does not verify", async () => {
    const response = await call(
      "/sign-in?client_id=https%3A%2F%2Fevil.example%2Fclient.json&sig=forged&exp=9999999999",
    );

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("This sign-in link has expired");
  });

  it("sends a browser with no session from the consent page back to sign in", async () => {
    const response = await call(
      "/consent?client_id=https%3A%2F%2Fevil.example%2Fclient.json&sig=forged&exp=9999999999",
    );

    expect(response.status).toBe(400);
  });
});

describe("Step 04 companies on first sign-in", () => {
  it("creates a user, a personal company and an admin membership", async () => {
    const response = await signUp("Ada Lovelace", "ada@example.com");

    const user = await row(`select * from "user" where email = ?`, "ada@example.com");
    expect(user).not.toBeNull();

    const company = await row(`select * from "organization" where slug = ?`, `personal-${user?.id}`);
    expect(company).not.toBeNull();
    expect(company?.name).toBe("Ada Lovelace's company");

    const membership = await row(`select * from "member" where userId = ?`, user?.id);
    expect(membership).toMatchObject({
      organizationId: company?.id,
      userId: user?.id,
      role: "admin",
    });

    // The session starts on the user's company, which is what the OAuth consent
    // uses as its reference and what ends up in the access token.
    const session = await row(`select * from "session" where userId = ?`, user?.id);
    expect(session?.activeOrganizationId).toBe(company?.id);

    expect(sessionCookie(response)).toContain("session_token=");
  });

  it("keeps each user's company separate", async () => {
    await signUp("Ada Lovelace", "ada@example.com");
    await signUp("Grace Hopper", "grace@example.com");

    const ada = await row(`select * from "user" where email = ?`, "ada@example.com");
    const grace = await row(`select * from "user" where email = ?`, "grace@example.com");

    const adaMembership = await row(`select * from "member" where userId = ?`, ada?.id);
    const graceMembership = await row(`select * from "member" where userId = ?`, grace?.id);

    expect(adaMembership?.organizationId).not.toBe(graceMembership?.organizationId);

    const companies = await env.AUTH_DB.prepare(`select count(*) as count from "organization"`).first<{
      count: number;
    }>();
    expect(companies?.count).toBe(2);
  });
});

describe("Step 04 sign-in flow", () => {
  it("carries a user from authorize to consent to an access token for their company", async () => {
    await signUp("Ada Lovelace", "ada@example.com");

    const redirectUri = "https://client.example/callback";
    const { verifier, challenge } = await pkce();

    // 1. A client registers itself and asks for access to this server.
    const registration = await call("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Stockroom Test Client",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    expect([200, 201]).toContain(registration.status);
    const { client_id: clientId } = (await registration.json()) as { client_id: string };

    const authorizeQuery = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid profile email mcp:tools",
      state: "state-123",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: `${ORIGIN}/mcp`,
    });

    const authorize = await call(`/api/auth/oauth2/authorize?${authorizeQuery}`);
    expect(authorize.status).toBe(302);

    const signInUrl = locationOf(authorize);
    expect(signInUrl.pathname).toBe("/sign-in");

    // 2. Our sign-in page renders the signed request the provider sent.
    const page = await call(`${signInUrl.pathname}${signInUrl.search}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Sign in to Stockroom");

    // 3. Signing in continues the request instead of ending it.
    const signIn = await call("/api/auth/sign-in/email", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "text/html,application/xhtml+xml",
        "sec-fetch-mode": "navigate",
        // A browser sends Origin on a form POST, and Better Auth's CSRF check
        // requires it whenever a Sec-Fetch-* header is present.
        origin: ORIGIN,
      },
      body: formBody({
        email: "ada@example.com",
        password: PASSWORD,
        oauth_query: signInUrl.search.slice(1),
      }),
    });
    expect(signIn.status).toBe(302);

    const consentUrl = locationOf(signIn);
    expect(consentUrl.pathname).toBe("/consent");
    const cookie = sessionCookie(signIn);

    // 4. The consent page shows which account is about to be used.
    const consent = await call(`${consentUrl.pathname}${consentUrl.search}`, {
      headers: { cookie },
    });
    expect(consent.status).toBe(200);
    expect(await consent.text()).toContain("Allow access?");

    // 5. Allowing sends the browser back to the client with a code.
    const approve = await call("/consent", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: formBody({ accept: "true", oauth_query: consentUrl.search.slice(1) }),
    });
    expect(approve.status).toBe(303);

    const callback = locationOf(approve);
    expect(`${callback.origin}${callback.pathname}`).toBe(redirectUri);
    expect(callback.searchParams.get("state")).toBe("state-123");
    const code = callback.searchParams.get("code");
    expect(code).toBeTruthy();

    // 6. The code buys a token that names the user's company.
    const token = await call("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({
        grant_type: "authorization_code",
        code: code ?? "",
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
      }),
    });
    expect(token.status).toBe(200);

    const { access_token: accessToken } = (await token.json()) as { access_token: string };
    const claims = jwtClaims(accessToken);

    const ada = await row(`select * from "user" where email = ?`, "ada@example.com");
    const membership = await row(`select * from "member" where userId = ?`, ada?.id);

    expect(claims.orgId).toBe(membership?.organizationId);
    // The resource server reads these three claims: who the user is, which
    // client the token was issued to, and what it may do.
    expect(claims.sub).toBe(ada?.id);
    expect(claims.azp).toBe(clientId);
    expect(String(claims.scope).split(" ")).toContain("mcp:tools");
    // `aud` is an array when the token also names the userinfo endpoint (the
    // `openid` scope adds it); what matters for an MCP server is that its own
    // resource is in the audience.
    expect(claims.aud).toContain(`${ORIGIN}/mcp`);
  });
});

/**
 * The sign-in and consent forms post to this origin, but their response can be
 * a redirect to the AI app's callback. Chrome checks the page's `form-action`
 * again on that redirect, so each page must allow its own request's registered
 * callback origin, and nothing wider. `fetch` does not enforce CSP, so these
 * tests check the header and the redirects; the browser itself is checked by
 * connecting from claude.ai with the DevTools console open.
 */
describe("Step 04 sign-in page security policy", () => {
  const redirectUri = "https://client.example/callback";
  const callbackOrigin = "https://client.example";

  function formAction(response: Response): string {
    const policy = response.headers.get("content-security-policy") ?? "";
    const directive = policy
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith("form-action "));

    return directive ?? "";
  }

  /** Register a client and start an authorize request; returns the signed sign-in URL. */
  async function startAuthorize(): Promise<URL> {
    const registration = await call("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Stockroom Test Client",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    expect([200, 201]).toContain(registration.status);
    const { client_id: clientId } = (await registration.json()) as { client_id: string };

    return authorizeFor(clientId);
  }

  async function authorizeFor(clientId: string): Promise<URL> {
    const { challenge } = await pkce();
    const authorize = await call(
      `/api/auth/oauth2/authorize?${new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "openid profile email mcp:tools",
        state: "state-123",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: `${ORIGIN}/mcp`,
      })}`,
    );
    const signInUrl = locationOf(authorize);
    expect(signInUrl.pathname).toBe("/sign-in");

    return signInUrl;
  }

  /** Submit the sign-in form the way a browser does. */
  function submitSignIn(signInUrl: URL): Promise<Response> {
    return call("/api/auth/sign-in/email", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "text/html,application/xhtml+xml",
        "sec-fetch-mode": "navigate",
        origin: ORIGIN,
      },
      body: formBody({
        email: "ada@example.com",
        password: PASSWORD,
        oauth_query: signInUrl.search.slice(1),
      }),
    });
  }

  it("lets the sign-in page's form lead only here and to the request's callback", async () => {
    const signInUrl = await startAuthorize();

    const page = await call(`${signInUrl.pathname}${signInUrl.search}`);

    expect(page.status).toBe(200);
    expect(formAction(page)).toBe(`form-action 'self' ${callbackOrigin}`);
  });

  it("lets the consent page's form lead only here and to the request's callback", async () => {
    await signUp("Ada Lovelace", "ada@example.com");
    const signIn = await submitSignIn(await startAuthorize());
    const consentUrl = locationOf(signIn);

    const page = await call(`${consentUrl.pathname}${consentUrl.search}`, {
      headers: { cookie: sessionCookie(signIn) },
    });

    expect(page.status).toBe(200);
    expect(formAction(page)).toBe(`form-action 'self' ${callbackOrigin}`);
  });

  it("keeps message pages, which have no form, on this origin only", async () => {
    const missing = await call("/sign-in");
    const forged = await call(
      `/sign-in?client_id=x&redirect_uri=${encodeURIComponent("https://attacker.example/cb")}&sig=forged&exp=9999999999`,
    );

    // A forged request never gets its redirect_uri into the policy, because
    // the page refuses it before reading the callback.
    expect(formAction(missing)).toBe("form-action 'self'");
    expect(formAction(forged)).toBe("form-action 'self'");
  });

  it("keeps the other protections on every page", async () => {
    await signUp("Ada Lovelace", "ada@example.com");
    const signInUrl = await startAuthorize();
    const signIn = await submitSignIn(signInUrl);
    const consentUrl = locationOf(signIn);

    const pages = [
      await call("/sign-in"),
      await call(`${signInUrl.pathname}${signInUrl.search}`),
      await call(`${consentUrl.pathname}${consentUrl.search}`, {
        headers: { cookie: sessionCookie(signIn) },
      }),
    ];

    for (const page of pages) {
      const policy = page.headers.get("content-security-policy") ?? "";
      expect(policy).toContain("default-src 'none'");
      expect(policy).toContain("base-uri 'none'");
      expect(policy).toContain("frame-ancestors 'none'");
    }
  });

  it("sends a returning user from the sign-in form straight to the callback", async () => {
    await signUp("Ada Lovelace", "ada@example.com");

    // First connection: sign in, then allow on the consent page.
    const first = await submitSignIn(await startAuthorize());
    const consentUrl = locationOf(first);
    const clientId = new URLSearchParams(consentUrl.search).get("client_id") ?? "";
    const approve = await call("/consent", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: sessionCookie(first),
      },
      body: formBody({ accept: "true", oauth_query: consentUrl.search.slice(1) }),
    });
    expect(approve.status).toBe(303);

    // Reconnecting from a fresh browser: the consent already exists, so the
    // sign-in form's own redirect goes to the AI app. This is the redirect
    // the sign-in page's form-action has to allow.
    const again = await submitSignIn(await authorizeFor(clientId));
    const callback = locationOf(again);

    expect(`${callback.origin}${callback.pathname}`).toBe(redirectUri);
    expect(callback.searchParams.get("code")).toBeTruthy();
  });

  it("sends the browser back to the callback with access_denied when the user denies", async () => {
    await signUp("Ada Lovelace", "ada@example.com");
    const signIn = await submitSignIn(await startAuthorize());
    const consentUrl = locationOf(signIn);

    const deny = await call("/consent", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: sessionCookie(signIn),
      },
      body: formBody({ accept: "false", oauth_query: consentUrl.search.slice(1) }),
    });

    expect(deny.status).toBe(303);
    const callback = locationOf(deny);
    expect(`${callback.origin}${callback.pathname}`).toBe(redirectUri);
    expect(callback.searchParams.get("error")).toBe("access_denied");
    expect(callback.searchParams.get("code")).toBeNull();
  });

  it("turns each kind of callback into the narrowest CSP source", () => {
    const query = (uri: string) => new URLSearchParams({ redirect_uri: uri }).toString();

    expect(callbackSource(query("https://claude.ai/api/mcp/auth_callback"))).toBe(
      "https://claude.ai",
    );
    expect(callbackSource(query("http://localhost:6274/oauth/callback"))).toBe(
      "http://localhost:6274",
    );
    expect(callbackSource(query("cursor://anysphere.cursor-mcp/oauth/callback"))).toBe("cursor:");
    expect(callbackSource(query("not a url"))).toBeUndefined();
    expect(callbackSource("client_id=abc")).toBeUndefined();
  });
});

/** A request to the protected MCP endpoint, with an optional bearer token. */
function mcpRequest(token?: string): Request {
  const headers = new Headers();

  if (token !== undefined) {
    headers.set("authorization", `Bearer ${token}`);
  }

  return new Request(`${ORIGIN}/mcp`, { method: "POST", headers });
}

describe("Step 04 MCP endpoint protection", () => {
  it("challenges a request with no token and points at the discovery metadata", async () => {
    const response = await call("/mcp");

    expect(response.status).toBe(401);

    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(challenge).toContain('scope="mcp:tools"');

    const body = (await response.json()) as {
      jsonrpc?: string;
      error?: { code?: number; message?: string };
    };
    expect(body.jsonrpc).toBe("2.0");
    expect(body.error?.code).toBe(-32000);

    // The metadata the challenge points at stays public, so a client can read
    // it before it has a token.
    const metadata = await call("/.well-known/oauth-protected-resource/mcp");
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toMatchObject({
      resource: `${ORIGIN}/mcp`,
      authorization_servers: [`${ORIGIN}/api/auth`],
    });
  });

  it("rejects a bearer value that is not a verifiable token", async () => {
    const response = await call("/mcp", {
      headers: { authorization: "Bearer not-a-jwt" },
    });

    expect(response.status).toBe(401);

    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain('error="invalid_token"');
    expect(challenge).toContain("resource_metadata=");
  });

  it("asks for the tools scope when a valid token lacks it", async () => {
    const { accessToken } = await mintAccessToken({
      email: "ada@example.com",
      scopes: "openid profile email",
    });

    const response = await call("/mcp", {
      headers: { authorization: `Bearer ${accessToken}` },
    });

    expect(response.status).toBe(403);

    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain('scope="mcp:tools"');
  });

  it("lets a CORS preflight through without a token", async () => {
    const response = await call("/mcp", {
      method: "OPTIONS",
      headers: {
        // The handler only accepts browser Origins it knows: localhost-class
        // origins and the endpoint's own workers.dev host. MCP clients that are
        // not browsers send no Origin at all.
        origin: "http://localhost:3000",
        "access-control-request-method": "POST",
      },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-allow-methods")).toContain("POST");
  });
});

describe("Step 04 redirect URI validation", () => {
  it("refuses an authorize request whose redirect_uri is not registered for the client", async () => {
    const redirectUri = "https://client.example/callback";
    const unregisteredRedirectUri = "https://attacker.example/callback";

    const registration = await call("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Stockroom Test Client",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    expect([200, 201]).toContain(registration.status);
    const { client_id: clientId } = (await registration.json()) as { client_id: string };

    const authorizeQuery = (requestedRedirectUri: string): string =>
      new URLSearchParams({
        client_id: clientId,
        redirect_uri: requestedRedirectUri,
        response_type: "code",
        scope: "openid profile email mcp:tools",
        state: "state-123",
        code_challenge: "pkce-challenge",
        code_challenge_method: "S256",
        resource: `${ORIGIN}/mcp`,
      }).toString();

    // An attacker-chosen redirect URI must never receive the browser. Better
    // Auth reports the error on its own error page instead of redirecting to it.
    const rejected = await call(
      `/api/auth/oauth2/authorize?${authorizeQuery(unregisteredRedirectUri)}`,
    );
    expect(rejected.status).toBe(302);

    const errorPage = locationOf(rejected);
    expect(errorPage.origin).toBe(ORIGIN);
    expect(errorPage.pathname).toBe("/api/auth/error");
    expect(errorPage.searchParams.get("error")).toBe("invalid_redirect");
    expect(errorPage.toString()).not.toContain("attacker.example");

    // The registered URI still continues the normal flow, so the check rejects
    // only what the client did not register.
    const accepted = await call(`/api/auth/oauth2/authorize?${authorizeQuery(redirectUri)}`);
    expect(accepted.status).toBe(302);
    expect(locationOf(accepted).pathname).toBe("/sign-in");
  });
});

describe("Step 04 caller identity for tool handlers", () => {
  it("fails closed when a tool asks for a caller outside an authenticated request", () => {
    expect(() => getCaller()).toThrow(/only available inside an authenticated \/mcp request/);
  });

  it("exposes the token's user and company with the role read from the membership table", async () => {
    const minted = await mintAccessToken({ email: "ada@example.com" });

    const response = await protectMcpRequest(mcpRequest(minted.accessToken), env, () =>
      Response.json(getCaller()),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      userId: minted.userId,
      orgId: minted.orgId,
      role: "admin",
    });
  });

  it("sees a demotion on the next request, without a new token", async () => {
    const minted = await mintAccessToken({ email: "ada@example.com" });

    await env.AUTH_DB.prepare(
      `update "member" set role = ? where userId = ? and organizationId = ?`,
    )
      .bind("member", minted.userId, minted.orgId)
      .run();

    const response = await protectMcpRequest(mcpRequest(minted.accessToken), env, () =>
      Response.json(getCaller()),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ role: "member" });
  });

  it("refuses the next request once the membership is gone, and never runs the handler", async () => {
    const minted = await mintAccessToken({ email: "ada@example.com" });

    await env.AUTH_DB.prepare(`delete from "member" where userId = ? and organizationId = ?`)
      .bind(minted.userId, minted.orgId)
      .run();

    let handlerRan = false;

    const response = await protectMcpRequest(mcpRequest(minted.accessToken), env, () => {
      handlerRan = true;
      return Response.json(getCaller());
    });

    expect(response.status).toBe(403);
    expect(handlerRan).toBe(false);

    const body = (await response.json()) as {
      error?: { message?: string };
    };
    expect(body.error?.message).toContain("does not name a company you belong to");
  });
});

/** The `client_id` URL and the OAuth parameters an MCP client would send. */
function cimdAuthorizePath(): string {
  const query = new URLSearchParams({
    client_id: CIMD_CLIENT_ID,
    redirect_uri: CIMD_REDIRECT_URI,
    response_type: "code",
    scope: "openid profile email mcp:tools",
    state: "state-123",
    code_challenge: "pkce-challenge",
    code_challenge_method: "S256",
  });

  return `/api/auth/oauth2/authorize?${query}`;
}

/** A metadata document the plugin accepts when the fetch itself succeeds. */
function cimdMetadataDocument(): string {
  return JSON.stringify({
    client_id: CIMD_CLIENT_ID,
    client_name: "Stockroom Test Client",
    redirect_uris: [CIMD_REDIRECT_URI],
  });
}

describe("Step 04 CIMD metadata document fetches", () => {
  afterEach(() => {
    // Every test here replaces the outbound `fetch`; put the real one back.
    vi.unstubAllGlobals();
  });

  // A Client ID Metadata Document is the one URL this server fetches because a
  // stranger named it, so it must not be able to bounce the request elsewhere.
  // One case per redirect status the README names.
  it.each([301, 302, 303, 307, 308])(
    "refuses a metadata document that answers with HTTP %i",
    async (status) => {
      const fetchStub = vi.fn(
        async (_input: RequestInfo | URL, _init?: RequestInit) =>
          new Response(null, {
            status,
            headers: { location: "https://elsewhere.example/client.json" },
          }),
      );
      vi.stubGlobal("fetch", fetchStub);

      const response = await call(cimdAuthorizePath());

      expect(response.status).toBe(400);
      const body = (await response.json()) as {
        error?: string;
        error_description?: string;
      };
      expect(body.error).toBe("invalid_client");
      expect(body.error_description).toBe(`Metadata document fetch returned HTTP ${status}`);

      // Exactly one request, and the transport handed the 3xx straight back
      // instead of following the Location header. `redirect: "manual"` is the
      // setting that makes the runtime do that; the plugin then refuses it.
      expect(fetchStub).toHaveBeenCalledTimes(1);
      expect(String(fetchStub.mock.calls[0]?.[0])).toBe(CIMD_CLIENT_ID);
      expect(fetchStub.mock.calls[0]?.[1]?.redirect).toBe("manual");
    },
  );

  it("accepts 304 Not Modified when it revalidates with a cached ETag", async () => {
    let fetches = 0;
    const fetchStub = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      fetches += 1;

      if (fetches === 1) {
        return new Response(cimdMetadataDocument(), {
          status: 200,
          headers: {
            "content-type": "application/json",
            // Immediately stale, so the next authorize call has to revalidate
            // instead of answering from the plugin's cache.
            "cache-control": "no-cache",
            etag: '"v1"',
          },
        });
      }

      return new Response(null, { status: 304, headers: { etag: '"v1"' } });
    });
    vi.stubGlobal("fetch", fetchStub);

    // The Worker builds a Better Auth instance per request, so the plugin's
    // metadata cache, and the validator it sends from it, only lives inside one
    // instance. This test keeps one instance across two authorize calls: that is
    // the only way the conditional 304 branch can be reached.
    const auth = createAuth(env, new Request(`${ORIGIN}${cimdAuthorizePath()}`));

    const first = await auth.handler(new Request(`${ORIGIN}${cimdAuthorizePath()}`));
    expect(first.status).toBe(302);
    expect(locationOf(first).pathname).toBe("/sign-in");
    // The first request has nothing to revalidate yet.
    expect(
      new Headers(fetchStub.mock.calls[0]?.[1]?.headers).get("if-none-match"),
    ).toBeNull();

    const second = await auth.handler(new Request(`${ORIGIN}${cimdAuthorizePath()}`));

    // Still a normal authorize redirect: the 304 was accepted as "not modified"
    // and the cached document was reused, rather than failing the request.
    expect(second.status).toBe(302);
    expect(locationOf(second).pathname).toBe("/sign-in");
    expect(fetches).toBe(2);
    expect(
      new Headers(fetchStub.mock.calls[1]?.[1]?.headers).get("if-none-match"),
    ).toBe('"v1"');
  });
});
