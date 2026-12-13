/**
 * The two pages the OAuth flow sends a browser to: `/sign-in` and `/consent`.
 *
 * They are plain server-rendered HTML with no client-side JavaScript, so a
 * learner can read the whole flow in the network tab, and nothing runs in the
 * browser except a normal form post. Each page's security headers are in
 * `htmlResponse` below.
 */

const STYLE = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 2rem 1rem;
    font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
    line-height: 1.5;
    background: Canvas;
    color: CanvasText;
  }
  main { max-width: 26rem; margin: 0 auto; }
  h1 { font-size: 1.4rem; margin: 0 0 0.5rem; }
  h2 { font-size: 1.05rem; margin: 1.5rem 0 0.5rem; }
  p { margin: 0 0 1rem; }
  .hint { color: GrayText; font-size: 0.9rem; }
  .client { font-weight: 600; }
  label { display: block; margin: 0 0 0.75rem; font-size: 0.9rem; }
  input {
    display: block;
    width: 100%;
    margin-top: 0.25rem;
    padding: 0.5rem;
    font: inherit;
    color: inherit;
    background: Field;
    border: 1px solid ButtonBorder;
    border-radius: 0.375rem;
  }
  button {
    margin: 0 0.5rem 0.5rem 0;
    padding: 0.55rem 1rem;
    font: inherit;
    border-radius: 0.375rem;
    border: 1px solid ButtonBorder;
    background: ButtonFace;
    color: ButtonText;
    cursor: pointer;
  }
  button.primary { background: Highlight; color: HighlightText; border-color: Highlight; }
  ul { padding-left: 1.25rem; }
  hr { border: 0; border-top: 1px solid ButtonBorder; margin: 1.5rem 0; }
`;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Where this page's forms may lead, as a CSP source: the origin of the client's
 * `redirect_uri`, for example `https://claude.ai` or `http://localhost:6274`.
 *
 * Our forms post to this origin, but the response can be a redirect to the AI
 * app's callback (after Allow or Deny, or straight after sign-in when the user
 * already consented). Chrome checks `form-action` again on that redirect, so a
 * policy of `'self'` alone blocks the last step of the sign-in.
 *
 * Only call this with a query whose signature has been verified: the authorize
 * endpoint checked `redirect_uri` against the client's registered list before
 * signing it, so the origin here is one the client registered, not one an
 * attacker chose. A custom scheme (such as `cursor://`) becomes a scheme source
 * (`cursor:`), which allows any URL with that scheme.
 */
export function callbackSource(oauthQuery: string): string | undefined {
  const redirectUri = new URLSearchParams(oauthQuery).get("redirect_uri");
  if (!redirectUri) {
    return undefined;
  }

  try {
    const url = new URL(redirectUri);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : url.protocol;
  } catch {
    return undefined;
  }
}

/** The page's security policy, allowing forms to lead only here and to `formTarget`. */
function contentSecurityPolicy(formTarget: string | undefined): string {
  const formAction = formTarget ? `'self' ${formTarget}` : "'self'";

  return `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; base-uri 'none'; frame-ancestors 'none'`;
}

function htmlResponse(body: string, status = 200, formTarget?: string): Response {
  return new Response(`<!doctype html>${body}`, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      // These pages hold a signed authorization request; never cache them.
      "cache-control": "no-store",
      // No scripts are used at all. Forms may only post back to this origin or
      // lead to this request's registered callback, and the pages cannot be
      // framed or leak the URL to another site.
      "content-security-policy": contentSecurityPolicy(formTarget),
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}

function layout(title: string, content: string): string {
  return `<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Stockroom</title>
<style>${STYLE}</style>
</head><body><main>${content}</main></body></html>`;
}

export interface SignInPageInput {
  /** The signed authorization request, sent back so the OAuth flow can continue. */
  oauthQuery: string;
  /** A readable label for the app that sent the browser here. */
  clientLabel: string;
}

export function signInPage({ oauthQuery, clientLabel }: SignInPageInput): Response {
  const hiddenQuery = `<input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}">`;

  const content = `
<h1>Sign in to Stockroom</h1>
<p><span class="client">${escapeHtml(clientLabel)}</span> wants to connect to Stockroom's sales data server.</p>
<p class="hint">Only continue if you started this from your AI app (Claude or ChatGPT). A client's name is a claim it makes about itself, not something we verified.</p>

<form method="post" action="/api/auth/sign-in/email">
  ${hiddenQuery}
  <label>Email
    <input type="email" name="email" autocomplete="username" required>
  </label>
  <label>Password
    <input type="password" name="password" autocomplete="current-password" required>
  </label>
  <button type="submit" class="primary">Sign in and continue</button>
</form>

<hr>

<h2>New here? Create an account</h2>
<form method="post" action="/api/auth/sign-up/email">
  ${hiddenQuery}
  <label>Name
    <input type="text" name="name" autocomplete="name" required>
  </label>
  <label>Email
    <input type="email" name="email" autocomplete="username" required>
  </label>
  <label>Password (at least 8 characters)
    <input type="password" name="password" autocomplete="new-password" minlength="8" required>
  </label>
  <button type="submit">Create account and continue</button>
</form>`;

  return htmlResponse(layout("Sign in", content), 200, callbackSource(oauthQuery));
}

export interface ConsentPageInput {
  oauthQuery: string;
  clientLabel: string;
  /** The signed-in user's email, so they can see which account is being used. */
  email: string;
  scopes: string[];
}

export function consentPage({ oauthQuery, clientLabel, email, scopes }: ConsentPageInput): Response {
  const scopeItems = scopes.map((scope) => `<li><code>${escapeHtml(scope)}</code></li>`).join("");

  const content = `
<h1>Allow access?</h1>
<p><span class="client">${escapeHtml(clientLabel)}</span> is asking to read your company's Stockroom sales data as <strong>${escapeHtml(email)}</strong>.</p>
<p>It will be able to:</p>
<ul>${scopeItems || "<li>Use the tools this server exposes.</li>"}</ul>
<p class="hint">You can remove its access later by reconnecting the server in your AI app. The client's name is a claim it makes about itself.</p>

<form method="post" action="/consent">
  <input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}">
  <button type="submit" name="accept" value="true" class="primary">Allow</button>
  <button type="submit" name="accept" value="false">Deny</button>
</form>`;

  return htmlResponse(layout("Allow access", content), 200, callbackSource(oauthQuery));
}

/** A plain page for a broken link, an expired request, or a missing account. */
export function messagePage(title: string, message: string, status: number): Response {
  const content = `
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(message)}</p>
<p class="hint">Close this tab and start again from your AI app.</p>`;

  return htmlResponse(layout(title, content), status);
}
