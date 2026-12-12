import { readD1Migrations, type D1Migration } from "@cloudflare/vitest-plugin";
import type { TestProject } from "vitest/node";

/**
 * Runs once in Node before the tests, where the filesystem is available, to read
 * the D1 migration files. Each test injects the result and applies it to its own
 * D1 database (see `test/auth.test.ts`), so the tests need no local state left
 * over from `wrangler dev`.
 */
export default async function setup(project: TestProject): Promise<void> {
  const migrations = await readD1Migrations({
    projectPath: process.cwd(),
    migrationsDir: "./migrations",
  });

  project.provide("d1Migrations", migrations);
}

declare module "vitest" {
  interface ProvidedContext {
    d1Migrations: D1Migration[];
  }
}
