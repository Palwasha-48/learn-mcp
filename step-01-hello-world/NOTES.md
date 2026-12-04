# Step 01 Notes — Hello World MCP Server

Live MCP URL: https://learn-mcp-step-01.palwasheyqureshi.workers.dev/mcp

## 1. What I Built

I built a minimal remote MCP server for Stockroom using TypeScript and Cloudflare Workers.

The server uses:
- **Cloudflare Worker:** `learn-mcp-step-01`
- **Transport:** Streamable HTTP
- **MCP endpoint:** `/mcp`
- **MCP SDK:** v2
- **Handler:** `createMcpHandler` from `agents/mcp/server`

The server follows a stateless architecture:
- The handler is created once at module scope.
- A fresh `McpServer` is created for every request.
- Request-specific data is not stored in module scope.

### Tools

**1. greet**
- Accepts a required `name` string.
- Returns a friendly greeting.
- Trims whitespace before validating the name.

**2. get_time**
- Accepts an optional IANA timezone.
- Defaults to UTC when no timezone is provided.
- Returns a recoverable tool error for an invalid timezone.

## 2. Deployment

- Worker name: `learn-mcp-step-01`
- Worker URL: https://learn-mcp-step-01.palwasheyqureshi.workers.dev
- MCP endpoint: https://learn-mcp-step-01.palwasheyqureshi.workers.dev/mcp
- Version ID: `eec87492-68da-4cd1-90d5-3f6b68940908`

Deployment command:

```bash
npm run deploy
```

The deployment completed successfully.

**Note:** Opening `/mcp` directly in a browser sends a GET request and returns `Method not allowed`. This is expected because the endpoint requires a proper MCP client request.

## 3. Testing and Verification

The following checks passed:

| Check | Result |
|---|---|
| `npm install` | Passed |
| `npm run typecheck` | Passed |
| `npm test` | Passed |
| `npx wrangler whoami` | Passed |
| `npm run deploy` | Passed |

Test results:
- 1 test file passed.
- 2 tests passed.
- The concurrency test sends 20 simultaneous `greet` requests with different names and verifies response isolation.

### Claude Testing

Connected the server using a custom connector named `Stockroom Step 01`.

Both tools were detected and tested successfully.

**greet**

Input: `name = Palwasha`

Result: `Hello, Palwasha! Welcome to Stockroom.`

Status: PASS

**get_time**

Input: `timezone = Asia/Karachi`

Result: Successfully returned the current time in Asia/Karachi.

Status: PASS

### ChatGPT Testing

Connected the same server as a custom MCP server/plugin named `Stockroom Step 01`.

Both tools were detected and tested successfully.

**greet**

Input: `name = Palwasha`

Result: `Hello, Palwasha! Welcome to Stockroom.`

Status: PASS

**get_time**

Input: `timezone = Asia/Karachi`

Result: Successfully returned the current time in Asia/Karachi.

Status: PASS

### Screenshots

The following screenshots are saved in this step folder:

- `chatgpt-test.png`
- `claude-test1.png`
- `claude-test2.png`

They show successful tool testing in both clients.

## 4. Key Concepts Learned

- **MCP Server:** Provides tools that AI applications can discover and call.
- **Remote MCP:** Allows clients to connect to a server through a public URL.
- **Streamable HTTP:** Transport used for communication with remote MCP servers.
- **MCP Tools:** Functions defined with names, descriptions and input schemas.
- **Stateless Architecture:** Each request gets a fresh server instance, preventing request-specific state from being shared.
- **Cloudflare Workers:** Serverless platform for deploying and running code without managing a traditional server.
- **Input Validation:** Ensures tool inputs meet the expected schema.
- **Recoverable Errors:** Allows tools to return understandable errors for invalid inputs.

## 5. Problems Faced and Solutions

**1. Installation delay**

Package installation took longer than expected but completed successfully.

**2. Concurrency test failure**

Generated names overlapped as substrings. Using padded unique names (`Stockroom-Person-01` to `Stockroom-Person-20`) fixed the test.

**3. Whitespace-only names**

Whitespace-only names were accepted initially. Adding `.trim()` to the validation schema fixed this.

**4. Wrangler authentication**

Completed `npx wrangler login` and verified authentication using `npx wrangler whoami`.

**5. Browser showed Method not allowed**

This happened because the browser sent a GET request. The MCP endpoint worked correctly when tested through Claude and ChatGPT.

## 6. Git Progress

- Implementation commit: `step-01: hello world MCP server`
- Documentation commit: `docs: add step 01 notes`
- Tag: `step-01-done`
- Changes pushed to my fork: `https://github.com/Palwasha-48/learn-mcp`

## 7. Three-Line Reflection

1. I learned how to build and deploy a remote MCP server using TypeScript and Cloudflare Workers.
2. I understood the importance of stateless architecture and request isolation.
3. I successfully connected and tested my MCP server in both Claude and ChatGPT.

## 8. Important Files

- `src/index.ts` — MCP server implementation.
- `test/stateless.test.ts` — Tests for tool listing and concurrent requests.
- `wrangler.jsonc` — Cloudflare Worker configuration.
- `package.json` — Dependencies and project scripts.
- `.dev.vars.example` — Example environment variables.

**Generated and local files:** `worker-configuration.d.ts` is generated by Wrangler. `node_modules/`, `.wrangler/`, `.dev.vars` and secrets should not be committed.