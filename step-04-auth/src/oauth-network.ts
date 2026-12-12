import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

/**
 * The network boundary Better Auth's Client ID Metadata Document plugin uses to
 * fetch a client's metadata document (for example `https://chatgpt.com/oauth/client.json`).
 *
 * The plugin owns the protocol checks: it applies a five second timeout, caps the
 * document at 5 KB, requires a JSON content type, rejects non-200 responses, and
 * revalidates a cached document with `If-None-Match` / `If-Modified-Since`.
 * It also hands every request `redirect: "manual"`, and refuses a response whose
 * `redirected` flag is set, so a document URL cannot bounce the server somewhere
 * else. We pass that through unchanged and only add what Workers can enforce:
 * HTTPS only, so the fetch never reaches a local or plaintext address.
 *
 * The plugin already rejects loopback, private, link-local and cloud-metadata
 * hosts. It cannot pin DNS on Workers, so a hostname that resolves differently
 * between the check and the connection (DNS rebinding) is a remaining risk.
 * Step 16 (security hardening) is where the app tightens this further, for
 * example by allowing only the origins of the clients you support:
 *
 *   const ALLOWED_ORIGINS = new Set(["https://chatgpt.com", "https://claude.ai"]);
 *   if (!ALLOWED_ORIGINS.has(url.origin)) throw new Error(...);
 *
 * We leave it open here so any MCP client that uses Client ID Metadata Documents
 * can connect, which is the portability the bootcamp asks for.
 */
export const fetchClientMetadataResource: ClientMetadataResourceFetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());

  if (url.protocol !== "https:") {
    throw new Error(`Client metadata documents must use HTTPS, got ${url.protocol}`);
  }

  return fetch(url, { ...init, redirect: "manual" });
};
