import { betterAuth } from "better-auth";
import { authOptions } from "./auth-options";

/**
 * The public origin this request arrived on, used as the OAuth issuer.
 *
 * Deriving it per request means local development (`http://localhost:8787`) and
 * the deployed Worker (`https://learn-mcp-step-06.<you>.workers.dev`) both work
 * without editing config, and the issuer always matches the URL a client used.
 * Cloudflare routes a request to the Worker by its real hostname, so the value
 * is not something an attacker can choose.
 */
export function baseUrlFor(request: Request): string {
  return new URL(request.url).origin;
}

/** Read the signing secret, failing with a clear message instead of a vague 500. */
export function readAuthSecret(env: Env): string {
  const secret = env.BETTER_AUTH_SECRET;

  if (!secret || secret.length < 32) {
    throw new Error(
      "BETTER_AUTH_SECRET is missing or shorter than 32 characters. " +
        "Locally, copy .dev.vars.example to .dev.vars and set it. " +
        "When deployed, run: npx cf workers secrets update BETTER_AUTH_SECRET",
    );
  }

  return secret;
}

/**
 * Build the Better Auth instance for one request.
 *
 * The book (field guide F3) builds auth per request on Workers because bindings
 * such as D1 belong to the request's environment; a module-level instance would
 * capture the first request's bindings and share them with every later one.
 */
export function createAuth(env: Env, request: Request) {
  return betterAuth({
    ...authOptions({ baseURL: baseUrlFor(request), secret: readAuthSecret(env) }),
    database: env.AUTH_DB,
  });
}

/** The auth instance type, including the endpoints our plugins add to `auth.api`. */
export type Auth = ReturnType<typeof createAuth>;
