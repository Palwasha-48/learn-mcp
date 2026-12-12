import { env } from "cloudflare:workers";
import worker from "../src/index";

export const ORIGIN = "https://example.com";
export const PASSWORD = "correct-horse-battery-staple";
export const MCP_TOOL_SCOPE = "mcp:tools";

/** A row from D1, typed loosely because tests read many different tables. */
export type Row = Record<string, unknown>;

export function call(path: string, init?: RequestInit): Promise<Response> {
  return worker.fetch(new Request(`${ORIGIN}${path}`, init), env, {} as ExecutionContext);
}

export function formBody(fields: Record<string, string>): string {
  return new URLSearchParams(fields).toString();
}

/** Every `Set-Cookie` header, older runtimes included. */
export function setCookies(response: Response): string[] {
  const getSetCookie = response.headers.getSetCookie?.();
  if (getSetCookie && getSetCookie.length > 0) {
    return getSetCookie;
  }

  const combined = response.headers.get("set-cookie");
  return combined ? [combined] : [];
}

/** The `name=value` part of the Better Auth session cookie, ready to send back. */
export function sessionCookie(response: Response): string {
  const cookie = setCookies(response).find((value) => value.includes("session_token="));
  if (!cookie) {
    throw new Error("Response did not set a session cookie.");
  }

  return cookie.split(";")[0] ?? "";
}

export async function row(sql: string, ...values: unknown[]): Promise<Row | null> {
  return env.AUTH_DB.prepare(sql)
    .bind(...values)
    .first<Row>();
}

/** Create an account the way the sign-in page's sign-up form does. */
export async function signUp(name: string, email: string): Promise<Response> {
  const response = await call("/api/auth/sign-up/email", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "text/html,application/xhtml+xml",
    },
    body: formBody({ name, email, password: PASSWORD }),
  });

  if (response.status !== 200) {
    throw new Error(`Sign-up for ${email} failed: ${response.status} ${await response.clone().text()}`);
  }

  return response;
}

/**
 * Better Auth's tables, children first, so the deletes never trip a foreign
 * key. The test runtime keeps one local D1 for the whole file, so without this
 * a second test would see the first test's users (and a second sign-up with the
 * same email would be rejected).
 */
const CLEAR_AUTH_TABLES = `
  delete from "oauthAccessToken";
  delete from "oauthRefreshToken";
  delete from "oauthConsent";
  delete from "oauthClientResource";
  delete from "oauthClient";
  delete from "oauthResource";
  delete from "session";
  delete from "account";
  delete from "member";
  delete from "invitation";
  delete from "organization";
  delete from "user";
  delete from "verification";
  delete from "jwks";
`;

export async function clearAuthTables(): Promise<void> {
  await env.AUTH_DB.exec(CLEAR_AUTH_TABLES);
}

export function base64Url(value: ArrayBuffer | Uint8Array): string {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** A PKCE verifier and the S256 challenge the authorize request sends. */
export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));

  return { verifier, challenge: base64Url(digest) };
}

export function locationOf(response: Response): URL {
  const location = response.headers.get("location");

  if (!location) {
    throw new Error(`Expected a redirect, got ${response.status} with no location.`);
  }

  return new URL(location, ORIGIN);
}

/** The claims of a JWT, without verifying it (the test already trusts its own Worker). */
export function jwtClaims(token: string): Record<string, unknown> {
  const payload = token.split(".")[1];
  if (!payload) {
    throw new Error("The access token is not a JWT.");
  }

  const json = atob(payload.replaceAll("-", "+").replaceAll("/", "_"));

  return JSON.parse(json) as Record<string, unknown>;
}

export interface MintedToken {
  accessToken: string;
  claims: Record<string, unknown>;
  userId: string;
  orgId: string;
  role: string;
  email: string;
}

/**
 * Run the real OAuth flow (registration, authorize, sign-in, consent, code,
 * token) and return a usable access token plus the identity its claims name.
 *
 * Tests use this instead of hand-writing a JWT so they exercise the same
 * signing, audience and claims the deployed server issues.
 */
export async function mintAccessToken(
  options: {
    name?: string;
    email?: string;
    scopes?: string;
    resource?: string;
  } = {},
): Promise<MintedToken> {
  const name = options.name ?? "Ada Lovelace";
  const email = options.email ?? "ada@example.com";
  const scopes = options.scopes ?? `openid profile email ${MCP_TOOL_SCOPE}`;
  const resource = options.resource ?? `${ORIGIN}/mcp`;

  await signUp(name, email);

  const redirectUri = "https://client.example/callback";
  const { verifier, challenge } = await pkce();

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

  if (registration.status !== 200 && registration.status !== 201) {
    throw new Error(
      `Client registration failed: ${registration.status} ${await registration.clone().text()}`,
    );
  }

  const { client_id: clientId } = (await registration.json()) as { client_id: string };

  const authorizeQuery = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: scopes,
    state: "state-123",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource,
  });

  const authorize = await call(`/api/auth/oauth2/authorize?${authorizeQuery}`);
  const signInUrl = locationOf(authorize);
  if (signInUrl.pathname !== "/sign-in") {
    throw new Error(`Expected the sign-in page, got ${signInUrl.pathname}.`);
  }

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
      email,
      password: PASSWORD,
      oauth_query: signInUrl.search.slice(1),
    }),
  });

  const consentUrl = locationOf(signIn);
  if (consentUrl.pathname !== "/consent") {
    throw new Error(`Expected the consent page, got ${consentUrl.pathname}.`);
  }

  const approve = await call("/consent", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: sessionCookie(signIn),
    },
    body: formBody({ accept: "true", oauth_query: consentUrl.search.slice(1) }),
  });

  const callback = locationOf(approve);
  const code = callback.searchParams.get("code");
  if (!code) {
    throw new Error("The consent redirect did not include an authorization code.");
  }

  const token = await call("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: formBody({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
    }),
  });

  if (token.status !== 200) {
    throw new Error(`Token exchange failed: ${token.status} ${await token.clone().text()}`);
  }

  const { access_token: accessToken } = (await token.json()) as { access_token: string };
  const claims = jwtClaims(accessToken);

  const user = await row(`select * from "user" where email = ?`, email);
  if (!user || typeof user.id !== "string") {
    throw new Error(`No user row for ${email}.`);
  }

  if (typeof claims.orgId !== "string") {
    throw new Error("The access token did not carry an orgId claim.");
  }

  const membership = await row(
    `select * from "member" where userId = ? and organizationId = ?`,
    user.id,
    claims.orgId,
  );

  if (!membership || typeof membership.role !== "string") {
    throw new Error("The signed-in user has no membership in the token's company.");
  }

  return {
    accessToken,
    claims,
    userId: user.id,
    orgId: claims.orgId,
    role: membership.role,
    email,
  };
}
