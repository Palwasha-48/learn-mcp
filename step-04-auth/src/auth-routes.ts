import { APIError } from "better-auth/api";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { createAuth, readAuthSecret, type Auth } from "./auth";
import { consentPage, messagePage, signInPage } from "./auth-pages";

/**
 * Routes that belong to sign-in rather than to the MCP server: the two pages
 * the OAuth flow redirects to, plus everything Better Auth serves (its API under
 * `/api/auth/*` and the discovery documents under `/.well-known/*`).
 */
export function isAuthRoute(pathname: string): boolean {
  return (
    pathname === "/sign-in" ||
    pathname === "/consent" ||
    pathname.startsWith("/api/auth/") ||
    pathname.startsWith("/.well-known/")
  );
}

export async function handleAuthRoute(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === "/sign-in") {
    if (request.method !== "GET") {
      return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
    }
    return renderSignIn(request, env, url);
  }

  if (url.pathname === "/consent") {
    if (request.method === "GET") {
      return renderConsent(request, env, url);
    }
    if (request.method === "POST") {
      return submitConsent(request, env);
    }
    return new Response("Method not allowed", {
      status: 405,
      headers: { allow: "GET, POST" },
    });
  }

  // Better Auth's own endpoints and discovery metadata.
  return createAuth(env, request).handler(request);
}

/**
 * The signed authorization request, exactly as the OAuth provider signed it.
 *
 * The provider redirects to `/sign-in?<params>&sig=…`, so the page's whole query
 * string is the signed request. `URL.search` keeps the original encoding, which
 * matters because the signature covers the canonical parameters.
 */
function signedQuery(url: URL): string {
  return url.search.slice(1);
}

/** A readable label for a client id, which is a URL for CIMD clients. */
function clientLabel(clientId: string | null): string {
  if (!clientId) {
    return "An app";
  }

  try {
    return new URL(clientId).host;
  } catch {
    // Dynamic Client Registration ids are opaque strings, not URLs.
    return "An app";
  }
}

async function renderSignIn(request: Request, env: Env, url: URL): Promise<Response> {
  const oauthQuery = signedQuery(url);

  if (oauthQuery.length === 0) {
    return messagePage(
      "Start from your AI app",
      "This page is the second half of a sign-in that your AI app starts. Add Stockroom as a connector there and it will bring you here.",
      400,
    );
  }

  const secret = readAuthSecret(env);
  if (!(await verifyOAuthQueryParams(oauthQuery, secret))) {
    return messagePage(
      "This sign-in link has expired",
      "Nothing has changed. Remove Stockroom from your AI app and add it again to get a fresh link.",
      400,
    );
  }

  return signInPage({
    oauthQuery,
    clientLabel: clientLabel(new URLSearchParams(oauthQuery).get("client_id")),
  });
}

async function renderConsent(request: Request, env: Env, url: URL): Promise<Response> {
  const oauthQuery = signedQuery(url);
  const secret = readAuthSecret(env);

  if (oauthQuery.length === 0 || !(await verifyOAuthQueryParams(oauthQuery, secret))) {
    return messagePage(
      "This sign-in link has expired",
      "Nothing has changed. Remove Stockroom from your AI app and add it again to get a fresh link.",
      400,
    );
  }

  const auth = createAuth(env, request);
  const session = await auth.api.getSession({ headers: request.headers });

  if (!session) {
    // The signed request is still valid, so send the user back to sign in. The
    // provider will come back to this page afterwards.
    return Response.redirect(new URL(`/sign-in?${oauthQuery}`, url).toString(), 302);
  }

  const params = new URLSearchParams(oauthQuery);
  const clientId = params.get("client_id") ?? "";
  const scopes = (params.get("scope") ?? "").split(" ").filter((scope) => scope.length > 0);

  return consentPage({
    oauthQuery,
    clientLabel: await clientDisplayName(auth, clientId, request.headers),
    email: session.user.email,
    scopes,
  });
}

async function submitConsent(request: Request, env: Env): Promise<Response> {
  const form = await request.formData();
  const oauthQuery = String(form.get("oauth_query") ?? "");
  const accept = form.get("accept") === "true";
  const secret = readAuthSecret(env);

  if (oauthQuery.length === 0 || !(await verifyOAuthQueryParams(oauthQuery, secret))) {
    return messagePage(
      "This sign-in link has expired",
      "Nothing has changed. Remove Stockroom from your AI app and add it again to get a fresh link.",
      400,
    );
  }

  const auth = createAuth(env, request);
  const session = await auth.api.getSession({ headers: request.headers });

  if (!session) {
    // The signed request is still valid, so send the user back to sign in. The
    // provider will come back to the consent page afterwards.
    return Response.redirect(new URL(`/sign-in?${oauthQuery}`, request.url).toString(), 303);
  }

  // Better Auth owns the consent record and the authorization code. This call
  // needs the browser's session cookie, which is why it is made on the server
  // with the request's own headers rather than from client-side JavaScript.
  try {
    const result = await auth.api.oauth2Consent({
      body: { accept, oauth_query: oauthQuery },
      headers: request.headers,
    });

    // A 303 makes the browser follow the redirect with a GET, which is what the
    // client's redirect URI expects after a form post.
    return Response.redirect(new URL(result.url, request.url).toString(), 303);
  } catch (error) {
    // A refusal the plugin raises (for example an expired request or a client
    // that no longer exists) becomes a readable page instead of a bare 500.
    if (error instanceof APIError) {
      return messagePage(
        "Could not finish connecting",
        error.body?.message ??
          "The request was refused or has expired. Remove Stockroom from your AI app and add it again.",
        error.statusCode,
      );
    }

    throw error;
  }
}

/**
 * The registered name of a client, read from our own database.
 *
 * Only signed-in users can read this, which is why the consent page (after
 * sign-in) can show a name while the sign-in page can only show the client id.
 */
async function clientDisplayName(
  auth: Auth,
  clientId: string,
  headers: Headers,
): Promise<string> {
  if (clientId.length > 0) {
    try {
      const client = await auth.api.getOAuthClientPublic({
        query: { client_id: clientId },
        headers,
      });

      if (client.client_name) {
        return client.client_name;
      }
    } catch {
      // Unknown or disabled client: fall back to the id below. The consent
      // endpoint still checks the client itself, so this is only a label.
    }
  }

  return clientLabel(clientId);
}
