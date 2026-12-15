LIVE MCP URL: https://learn-mcp-step-12.fsheekhi.workers.dev/mcp

## Deployment

| Item | Value |
| --- | --- |
| Worker name | `learn-mcp-step-12` |
| Worker URL | https://learn-mcp-step-12.fsheekhi.workers.dev |
| MCP URL | https://learn-mcp-step-12.fsheekhi.workers.dev/mcp |
| Deploy version ID | `8952be57-b24d-40ac-910f-cd861cff2f3c` |
| Deployed | 15 December 2026, 08:47 UTC |

- **Logs:** `npx wrangler tail learn-mcp-step-12`
- **Bindings:** `ORDER_IMPORT_QUEUE` (Queues producer and consumer), `USER_STATE` (Durable Object), `SETTINGS_KV` (KV), `AUTH_D1` (D1), `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`, `AI`
- **Queues:** `learn-mcp-step-12-order-imports` (consumer: `max_batch_size` 50, `max_batch_timeout` 5 s, `max_retries` 3) and `learn-mcp-step-12-order-imports-dlq` (dead-letter queue)
- **Env vars:** `BETTER_AUTH_URL`, `RETRIEVAL_SIMILARITY_THRESHOLD` (`0.75`)

## What I built

This step adds **background bulk order imports** to the Stockroom sales server. A CSV that would time out a single tool call is split into batches and processed by a queue consumer in the same Worker as `/mcp`, while the import row in Neon tracks progress.

1. **Producer: `bulk_import_orders`** – takes CSV text plus an optional filename, validates the header and every row with Zod (`customerId`, `productId`, `quantity` required; `orderDate`, `notes` optional), rejects files over 5,000 rows, creates an `imports` row, splits the rows into batches of 50 and sends them with `sendBatch`.
2. **Consumer: `queueHandler`** (decision logic in `src/queue.ts`) – validates each message and its tenant envelope, re-checks the caller's membership, claims the batch in `import_batches`, then writes orders and line items idempotently inside one tenant transaction and updates the import counters.
3. **Status tools: `get_import_status`** (one import, with a progress percentage) and **`list_imports`** (a company's recent imports, paginated).
4. **Migrations** – `0013_imports.sql` (the `imports` table with RLS and an index on `(org_id, created_at DESC)`) and `0014_import_batches.sql` (the per-batch claim table with a primary key on `(import_id, batch_index)`).

The server keeps all 26 tools from step 11 (schema, customers, products, orders, business questions, sales summary, company settings, membership, vector search, the two skills, drafts) plus the three MCP Apps widgets, and adds the three import tools.

## Key choices

- **The batch claim is the idempotency guard for progress.** Queues deliver at least once, so a redelivered batch could double-count. The consumer first inserts into `import_batches` with `ON CONFLICT (import_id, batch_index) DO NOTHING`; no row inserted means the batch was already counted, so it is acknowledged as `duplicate` and skipped.
- **Order identity is `<importId>:<rowIndex>`**, backed by the unique index on `(org_id, idempotency_key)` from step 11. A retry finds the order it already saved and only adds a missing line item, so a row cannot become two orders.
- **The claim, the rows and the counters share one transaction**, so a crash mid-batch rolls all of it back and the retry starts from a clean state.
- **Authority is re-checked on every batch.** Membership is read before the transaction opens; if the user has left the company the import is marked `failed` with a readable reason, so `get_import_status` explains the stop instead of showing a job that never ends.
- **Two failure kinds.** A bad row (unknown customer, inactive product) fails only that row and lands in `last_error`. Anything else is rethrown so the queue retries, and after `max_retries` (4 attempts, tracked with `MAX_IMPORT_ATTEMPTS`) the batch goes to the DLQ and the import is marked `failed` on that final attempt.
- **Completion is decided by the counters, not by the last batch number**, because batches can arrive in any order: the import completes when `rows_processed >= total_rows`.
- **The producer respects both `sendBatch` limits.** Messages are grouped into at most 100 per call and about 240 KB in total, because 100 batches of a 5,000-row file can pass 256 KB.
- **A malformed message is dropped, not retried**, since retrying bad JSON can never succeed; the error names the field, never a row's contents.
- **Progress never shows 100 percent early.** A running import is capped at 99 percent so the model does not report "done" before every batch is counted.
- **The tenant envelope travels with every message** (`orgId`, `userId`, `requestId`) and comes from the verified token, never from the CSV; the consumer sets `app.tenant_id` per transaction and RLS does the rest.

## Testing

```bash
cd step-12-queues
npm install
npm run typecheck               # wrangler types && tsc
npm test                        # 167 tests in 12 files
npm run test:tenant-isolation   # cross-tenant checks against the connector role
```

The suite covers the import lifecycle (parse, split, chunk for `sendBatch` limits, progress), the queue consumer with fakes (processed, duplicate, membership revoked, invalid message, final attempt), and the cross-tenant isolation that must keep passing from step 7 on.

## Sample CSVs

`samples/` holds small files for trying the tool end to end. All use the same header the tool expects:

```text
customerId,productId,quantity,orderDate,notes
```

- `orders-org_demo.csv` – ten rows for the demo tenant (`org_demo`).
- `orders-org_demo_target.csv` and `orders-company-<id>.csv` – ten rows written against another company's customer and product IDs, for a seeded company.
- `orders-org_placeholder.csv` – ten rows whose IDs may not exist in the company you import into, useful for checking the row-level error path (`last_error`, `rows_failed`).

Upload one with `bulk_import_orders`, then poll `get_import_status` and confirm the orders in Neon:

```bash
npx wrangler d1 execute learn-mcp-step-12-auth --remote --command "SELECT id, email FROM [user] LIMIT 5;"
npx tsx scripts/seed.ts <userId>
```

```sql
SELECT status, total_rows, rows_processed, rows_succeeded, rows_failed, last_error
FROM imports ORDER BY created_at DESC LIMIT 5;
```

## Reflection

**What I learned:** How a queue turns one oversized request into many small, retryable pieces. The import row is the single source of truth the model polls, and progress is only trustworthy because the batch claim, the order writes and the counters commit together, so a redelivery cannot count a batch twice.

**What was hard and how I got past it:** Making retries safe without making them silent. My first instinct was to skip a batch if it looked processed, which also skipped genuinely failed rows. The fix was to separate the two cases: a per-batch claim row for "this work already ran", and a per-row `RowValidationError` for "this row is bad", with everything else thrown so the queue retries and the DLQ eventually catches it.

**What I will learn next on my own:** Step 13 replaces hand-built batching with Cloudflare Workflows, where the job's steps, waits and retries are declared in code. I want to compare the two directly: what a Workflow gives me for "one job with ordered steps" that a queue plus an import row cannot, and which job I would still send to a queue.
