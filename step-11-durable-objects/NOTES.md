LIVE MCP URL: https://learn-mcp-step-11.fsheekhi.workers.dev/mcp

## Deployment

| Item | Value |
| --- | --- |
| Worker name | `learn-mcp-step-11` |
| Worker URL | https://learn-mcp-step-11.fsheekhi.workers.dev |
| MCP URL | https://learn-mcp-step-11.fsheekhi.workers.dev/mcp |
| Deploy version ID | `16360cc5-7aa6-4d4b-b599-3da41acf1814` |

- **Logs:** `npx wrangler tail learn-mcp-step-11`
- **Bindings:** `USER_STATE` (Durable Object), `SETTINGS_KV` (KV), `AUTH_D1` (D1), `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`, `AI`
- **Env vars:** `BETTER_AUTH_URL`, `RETRIEVAL_SIMILARITY_THRESHOLD` (`0.75`)

## What I built

This step adds **Durable Objects** for per-user state to the Stockroom sales server. Two Durable Object classes are implemented:

1. **`UserState`** (SQLite-backed) – provides per-user draft order state with:
   - Draft building: `add_to_draft`, `view_draft`, `clear_draft` tools
   - Atomic submission: `submit_draft` tool with rate limiting (20 writes/min/user) and 24-hour alarm cleanup for abandoned drafts
   - Tenant-scoped naming: `org:<orgId>:user:<userId>` via `tenantObjectName()` helper

2. **`RateLimit`** (in-memory) – enforces write rate limits per user using a sliding window algorithm

The server retains all 26 tools from step 10 (schema, customers, products, orders, business questions, sales summary, company settings, membership, vector search, monthly-sales-review skill, company-playbook skill) plus the three MCP Apps widgets.

## Key choices

- Used Cloudflare's `createMcpHandler` from `agents/mcp/server` (not the deprecated `McpAgent` class) with Durable Objects bound in Wrangler
- `tenantObjectName(ctx)` helper extracts verified `orgId` and `userId` from the auth token — never from tool input — ensuring tenant isolation at the DO level
- `consumeWrite()` uses a sliding window with millisecond timestamps, cleaned up on each call; 20 writes/minute per user
- `alarm()` handler clears drafts untouched for 24 hours (`DRAFT_TTL_MS = 24 * 60 * 60 * 1000`)
- All write tools call `rateLimitCheck()` first via `writeLimitFailure()` helper for consistent `input_required` elicitation
- `submit_draft` flow: `beginSubmit()` → `draftToOrderInput()` validation → `forTenant(createOrder)` → `finishSubmit()` → clear draft
- Tool annotations on all 26 tools match MCP spec: `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` set appropriately per tool
- Cross-tenant isolation verified by tests: same `userId` in two companies gets different DO instances; rate limits don't leak across tenants

## How to run

```bash
cd step-11-durable-objects
npm install
npm run dev          # local development with Durable Objects
npm run typecheck    # wrangler types && tsc
npm test             # 119 tests including tenancy isolation, rate limit, alarm
npm run deploy       # deploy to Cloudflare as learn-mcp-step-11
# List durable object names
npx cf durable-objects namespaces list

# D1: the database is <worker-name>-auth, not <worker-name>, and the auth
# tables have no prefix (user, session, organization, member, ...)
npx wrangler d1 list
npx wrangler d1 execute learn-mcp-step-11-auth --remote --command "SELECT id, email, name FROM [user] LIMIT 5;"

```

## Reflection

**What I learned:** How Durable Objects provide strongly consistent per-user state in a distributed Workers environment. The SQLite-backed DO class lets me keep draft orders, rate limits, and alarm state together atomically. The tenant-scoped naming (`org:<orgId>:user:<userId>`) derived from the verified token (not tool input) is a clean pattern that prevents cross-tenant leaks at the infrastructure level.

**What was hard and how I got past it:** Ensuring the rate limit alarm reschedules correctly when a draft is touched. The fix: `scheduleExpiry()` calls `storage.setAlarm()` with `Date.now() + DRAFT_TTL_MS` on every draft modification, and `alarm()` checks `Date.now() >= expiry` before clearing. The test `alarm: clears draft untouched for 24h` simulates time advancement via `ctx.storage.setAlarm()` to verify the cleanup fires.

**What I will learn next on my own:** Step 12 adds Cloudflare Queues for background bulk imports. I want to understand how the tenant envelope (`orgId`, `userId`, `requestId`) travels with each queue message and how the consumer re-checks membership before each consequential write — the authority-at-runtime pattern from the bootcamp rules.
