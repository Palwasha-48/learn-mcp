// `wrangler types` reads wrangler.jsonc, so it can see KV namespaces and D1
// bindings but not secrets added with `wrangler secret put` or a local
// `.dev.vars`. Declare them here so `Env` matches what the Worker receives at
// run time.
interface Env {
  BETTER_AUTH_SECRET: string;
}
