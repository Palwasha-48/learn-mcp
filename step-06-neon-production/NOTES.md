https://learn-mcp-step-06.palwasheyqureshi.workers.dev/mcp

# Step 06 notes

## What I built, design choices and how to run it

### What the server does

The step 05 server (now `learn-mcp-step-06`) reads and writes Stockroom's sales data through Cloudflare Hyperdrive, as a least-privilege database role, with row-level security under every query. It keeps `describe_schema`, `answer_business_question`, `compare_designs` and `list_company_members`, and adds:

| Tool | What it does |
| --- | --- |
| `list_orders` | Orders, newest first, filtered by date range, customer or product, one page at a time (20 by default, 50 at most) with a cursor |
| `get_sales_summary` | Total orders, units and revenue, broken down by month, product or customer; reuses the step 05 questions |
| `create_order` | Saves an order and its lines in one transaction, copying each product's current list price into `unit_price`. Not read-only, not destructive, not idempotent |

### Design choices

- **Two roles.** The owner (`neondb_owner`) runs migrations and the seed. The Worker connects as `stockroom_connector`, made in SQL (`0005_connector_role.sql`) with NOBYPASSRLS. It can read and write rows in the five sales tables and read the staging tables, and owns nothing. A role made in the Neon console would join `neon_superuser`, get BYPASSRLS and skip every policy.
- **Forced row-level security on all ten business tables** (`0006_row_level_security.sql`), with the same `USING` and `WITH CHECK`: `org_id = current_setting('app.tenant_id', true)`. With no company set, that is never true, so a query sees nothing.
- **One way in: `forTenant(ctx, work)`** (`src/tenant.ts`). It opens a transaction, sets the company from the verified token with `set_config('app.tenant_id', $1, true)`, runs the work and commits, or rolls everything back.
- **Every query still filters on `org_id = $1`.** Row-level security is the second lock, not a replacement for the first.
- **What pooling changes.** Hyperdrive keeps database connections open and lends them out, so a request skips most of the connection setup, but the next borrower may be another company. That is why the company is set for the transaction only (the `true` in `set_config`) and ends at COMMIT. A session-wide setting could stay on the connection for the next request.
- **Query caching is off.** Hyperdrive's cache matches a query by its text and parameters. It does not know about `app.tenant_id`, so the same query sent for two companies could get one company's cached rows. It would also hide a new order for a while.
- **Cursor, not page numbers.** The cursor holds the last order's date and ID, so an order added between two pages doesn't make the next page skip or repeat a row.
- **The gaps row-level security doesn't cover.** Neither role may TRUNCATE; the connector can reach no SECURITY DEFINER function, no view that runs as its owner and no materialized view; "not found" reads the same for a missing row and another company's row; and the log gets only the Postgres error code and constraint name, because a Postgres message can quote a row.

### How to run it

From `step-06-neon-production/`:

1. `npm install`
2. In Neon, create three branches: `step-06` (production) from `step-05`, `step-06-dev` from `step-06`, and `step-06-test` from `step-06`.
3. Copy `.env.example` to `.env` and `.dev.vars.example` to `.dev.vars` and fill them in. Both are git-ignored.
4. `npm run db:migrate` applies the migrations to the branch in `MIGRATION_DATABASE_URL`.
5. `npm run db:connector-password`, in my own terminal, gives the connector a password on that branch and prints its connection string once. Each branch needs its own.
6. `npm run db:seed -- <orgId>` copies the demo data into a company that has none.
7. `npm run dev`, `npm run typecheck` and `npm test`. The database tests open many connections to Neon, so on a slow link run one file at a time, for example `npx vitest run test/data-matrix.test.ts`.

### Creating the Hyperdrive config

1. Migrate the `step-06` branch and run `npm run db:connector-password` against it.
2. Put that branch's direct host (no `-pooler`) and the connector password in `hyperdrive.json` (git-ignored, query caching already off).
3. In my own terminal. Windows PowerShell 5.1 strips double quotes from arguments, so the JSON is compressed and its quotes escaped:

   ```powershell
   npx cf hyperdrive create --body ((Get-Content hyperdrive.json -Raw | ConvertFrom-Json | ConvertTo-Json -Compress -Depth 5) -replace '"','\"')
   ```

4. Put the ID it prints in `cloudflare.config.ts`, then delete `hyperdrive.json`.

## Which check catches which bug

I planted each bug, ran the checks against it, and then put the code back. Each run's output is summarized below.

| Planted bug | Data matrix (`test/data-matrix.test.ts`) | Query check (`test/query-check.test.ts`) | Policy test (`test/security.test.ts`) |
| --- | --- | --- | --- |
| 1. A policy whose `WITH CHECK` is `true` (in `0006_row_level_security.sql`) | **Caught.** "can't insert, move, update or delete B's rows" failed: inserting a row for company B, while acting for A, succeeded | Passed (it reads, and the bug is in writes) | **Caught.** "USING and WITH CHECK on the company" failed: `with_check` was `true` |
| 2. A query outside `forTenant` (`get_sales_summary` opened its own connection without setting the company) | **Caught.** "every tool, called as company A, returns A's data" failed: the summary found 0 orders instead of 168, because with no company set every policy hides every row | Passed (it calls the query functions directly, not the tool handler) | Passed |
| 3. A tool query with no `org_id` filter (`list_orders`' `WHERE o.org_id = $1` replaced by `WHERE $1 IS NOT NULL`) | **Missed.** All 6 tests passed, because row-level security still hid company B's rows from the connector role | **Caught.** "no tool query returns another company's rows" failed: `list_orders returned another company's "Rival"` | Passed |

**Why bug 3 needs its own check.** The data matrix runs as the connector role, just like the Worker, so row-level security filters every query. A query missing its company filter still gets the right rows, as long as the policies are correct. The query check runs the same query functions as the owner role, which Neon gives BYPASSRLS. With the policies out of the way, only each query's own `org_id = $1` keeps company B's rows out, so a missing filter shows up at once. Its first test confirms the owner really does see B's rows, so the check can't pass by accident.

**Bug 2 fails closed.** A query that skips `forTenant` leaks nothing; it returns no rows. The matrix catches it as wrong answers (0 orders instead of 168), not as a leak.

## Bug fix after the first live test: `list_orders` text

- **Symptom:** in Claude, page 1 worked but Claude could not ask for page 2. The reply said "call list_orders again with the same filters and this cursor" without showing the cursor.
- **Cause:** `listOrdersSummary` (`src/orders.ts`) left the cursor's value and the customer emails out of the text. Both were correct in `structuredContent`, but a client may show the model only the text.
- **Fix:** the text now includes the cursor and each customer's email. The queries, `structuredContent` and the output schema did not change.
- **Test:** a new test in `test/orders-tools.test.ts` pages through all 168 orders using only the text. It failed on the old code, first on the missing email and then on the missing cursor, and passes on the new code.
- **Also fixed:** `npm run db:seed` stopped with `ERR_MODULE_NOT_FOUND`, because Node needs the `.ts` extension on the import in `src/tenant.ts`.

## Live results in Claude and ChatGPT

Tested on the deployed server on 2026-12-23, after the fix.

| Check | Claude (`claude.png`) | ChatGPT (`chatgpt.png`) |
| --- | --- | --- |
| Page 1 (`limit: 20`) | 20 orders, `SO-20261223-7C4AD831` to `SO-0150`, with a cursor | 20 orders; samples `SO-20261223-1DD14F97`, `SO-20261223-7C4AD831`, `SO-0168` |
| Page 2 (page 1's cursor) | 20 orders, `SO-0149` to `SO-0130`, no overlap, with a new cursor | 20 orders with the reused cursor `WyIyMDI2LTEwLTEyIiw2NTVd`; samples `SO-0150`, `SO-0149`, `SO-0148` |
| `create_order` | `SO-20261223-1DD14F97`: Bismillah Traders, 2 x Black Tea 950g at 1,560.00 = 3,120.00 | Reported from the earlier call: `SO-20261223-7C4AD831`, 2026-12-23, Al-Noor General Store (`orders@alnoor-store.example`), 2 x Black Tea 950g, total Rs. 3,120 |
| Checked with `list_orders` | The new order is first in the list | Order found; 12 matching customer orders retrieved; no duplicate order created in this run |

The ChatGPT order was created before the fix. `chatgpt.png` shows ChatGPT's written report of that earlier creation, not the original `create_order` call. A read-only query on the `step-06` branch found both orders with these customers, quantities and prices: 170 orders for my company, which is the 168 demo orders plus these two.

## Hyperdrive evidence

| Check | Result |
| --- | --- |
| Config | `learn-mcp-step-06`, ID `1103dcec7ccb45fbb295001833855150` (an ID, not a secret), the same in `cloudflare.config.ts` and in the deploy output |
| Query caching | Off: `cf hyperdrive get` returns `caching: { "disabled": true }` |
| Database user | `stockroom_connector`, on the `step-06` branch's direct host |
| That role on `step-06` | No BYPASSRLS. Row-level security is forced on all 10 business tables |
| Live traffic | Both clients read and created orders. The Worker's only route to Neon is the `HYPERDRIVE` binding, so those calls went through it |

I have not recorded the query metrics from the Cloudflare dashboard.

## Prompts to try in Claude and ChatGPT

1. "List my most recent orders, 10 at a time. Then show me the next page."
2. "Show every order from Bismillah Traders in March 2026."
3. "Summarize my sales by month, then show my top five products."
4. "Create an order for purchasing@bismillah-traders.example: 3 Black Tea 950g and 10 Salted Crisps 90g. Then list my newest order."
5. "Create an order for nobody@nowhere.example for one Black Tea 950g." (It should refuse with a clear message and save nothing.)

**Did it go through Hyperdrive?** The Worker has no other route to Neon: it holds no connection string, only the `HYPERDRIVE` binding. To see it, open the Cloudflare dashboard, go to Hyperdrive, choose `learn-mcp-step-06` and look at its query metrics after calling a tool. Cached queries should stay at zero.

## Tests

Run from `step-06-neon-production/` against the Neon `step-06-test` branch, with a throwaway database per run. This PC runs out of memory when all files run at once, so each file ran on its own: `npx vitest run test/<file>.test.ts`.

| File | Full suite, 2026-12-22 | After the `list_orders` fix, 2026-12-23 |
| --- | --- | --- |
| `auth.test.ts` | 31 passed | Not rerun |
| `stateless.test.ts` | 5 passed | Not rerun |
| `database.test.ts` (tenant transactions through Hyperdrive) | 6 passed | Not rerun |
| `security.test.ts` (connector role, forced RLS, policies, TRUNCATE, SECURITY DEFINER, views) | 8 passed | Not rerun |
| `normalization.test.ts` (migrations as the owner) | 13 passed | Not rerun |
| `sales-tools.test.ts` | 6 passed | Not rerun |
| `orders-tools.test.ts` (`list_orders`, `get_sales_summary`, `create_order`) | 5 passed | **6 passed**, including the new test |
| `query-check.test.ts` | 2 passed | **2 passed** |
| `data-matrix.test.ts` | 6 passed | **PASS: 6 of 6 passed** in the latest run (1 test file passed, 452.14 s) |

- **2026-12-22:** all 82 tests passed.
- **2026-12-23:** an earlier `data-matrix` rerun was stopped by a 280-second limit after 3 of 6 tests, and another had a setup hook time out at Vitest's 10-second default. After `hookTimeout` was raised to 60 seconds, all 6 passed. `database.test.ts` (6) and `normalization.test.ts` (13) also passed that day after the seed import fix, before the `list_orders` fix.
- `npm run typecheck` and `npm run build` pass on the final code.

## Practice questions

My own answers, without AI.

1. b
2. c
3. a
4. d
5. b
6. a
7. d
8. c
9. c
10. a
11. a
12. d
13. d
14. b
15. c

## Reflection

- 1. What I learned: I learned how Hyperdrive manages database connections, how transactions keep writes consistent, and how Row-Level Security protects each company's data.
- 2. What was hard and how I got past it: Debugging the database setup, tenant isolation, and deployment issues was challenging. I checked the errors, reviewed the code, and tested each fix until the system worked.
- 3. What I will learn next on my own: I will learn more about multi-tenant architecture, database security, and production monitoring.