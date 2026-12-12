# Step 12: Background Work with Queues

Some work doesn't belong in a single tool call: a CSV with 5,000 orders, a nightly import from a supplier's FTP, a bulk price update across the catalog. The request would time out, the model would lose context, and the user would wait with no feedback. Cloudflare Queues moves that work into the background. A tool validates the input, splits it into small batches, and sends each batch to a queue. A consumer pulls batches, does the work, and reports progress back through the import record. If a batch fails, it retries, and if it fails too many times it goes to a dead-letter queue for later review. The `/mcp` handler stays stateless, and every message carries the tenant envelope so background work can never leak across companies.

> 🏬 **Stockroom's ask:** Customers send CSV files with thousands of orders. The import must run in the background, show progress, never lose a row, and never mix Company A's data into Company B's tables.

## Learn first

This bootcamp is the hands-on companion to [The AI Agent Factory](https://agentfactory.panaversity.org/). Study these lessons from the book **before** you start building this step:

> **Note:** The book mentions Queues only in passing (in the connectors field guide), not in a lesson yet. The lessons below give the ideas this step relies on. Use the [Cloudflare Queues docs](https://developers.cloudflare.com/queues/) for the feature itself.

- [17.4 What if a different copy answers the next call?](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/stateless-servers/). Why the Worker keeps nothing in memory, and why background work needs a queue.
- [19.6 How do you change tables that are in use?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/changing-the-tables-safely/). Idempotent writes and the pattern of checking before you write.
- [18.12 What can still leak after the token is checked?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/). The tenant envelope that travels with every background message.
- *Optional:* [20.14 What if the caller has left the building?](https://agentfactory.panaversity.org/building-ai-workers/governance-and-compliance/the-service-identity/). Work that runs with no person behind it and its least-privilege service identity.

**Official docs.** Keep these open while you build:

- [Cloudflare Queues](https://developers.cloudflare.com/queues/). Producers, consumers, batching, retries, dead-letter queues, and at-least-once delivery.
- [Cloudflare: Workers queue consumer](https://developers.cloudflare.com/queues/configuration/consumer/). `max_batch_size`, `max_batch_timeout_ms`, `max_retries`, `dead_letter_queue`.
- [Cloudflare: Workers queue producer](https://developers.cloudflare.com/queues/configuration/producer/). `send` and `sendBatch` from an MCP tool.

## Why this step matters

Client servers process files that are too big for one request. A queue turns a 5,000-row CSV into 100 batches of 50, each processed by a consumer that can retry, pause, and report progress. The import record in Neon becomes the single source of truth for status, rows processed, and errors. The model sees `import_started`, then polls `get_import_status` until it's `completed` or `failed`, and never waits more than a few seconds per tool call.

## Why this technology in an MCP server: Cloudflare Queues

- **What it is.** A durable, ordered queue of messages. A producer (your tool) sends a message; a consumer (your queue handler) pulls batches, processes them, and acknowledges them. Messages are delivered at least once. Batching, retries, and a dead-letter queue are built in.
- **Why an MCP server uses it.** An MCP tool must return quickly, but some work (bulk imports, scheduled syncs, large generations) takes minutes. Queues let the tool enqueue the work and return a tracking ID immediately. The consumer runs in the same Worker, so it has the same bindings (Neon, Hyperdrive, KV, Durable Objects) and the same tenant helpers.
- **What it solves.** Timeouts on large inputs, lost work when a request fails, no progress visibility, and the temptation to keep state in memory.
- **Alternatives.** Running the work inline (times out), a separate cron Worker that polls a table (adds latency and complexity), or an external queue such as RabbitMQ (another system to operate).

**In the Agent Factory Stack.** Queues are one of the Cloudflare services the stack adds only when a step needs them, and one of the parts that ties you to Cloudflare. See [Cloudflare services, one at a time](../docs/agent-factory-stack.md#cloudflare-services-one-at-a-time) in the stack guide.

## What you will learn

- Explain Cloudflare Queues: producer, consumer, batching, at-least-once delivery, retries, and the dead-letter queue
- Add queue bindings to your Worker and deploy a consumer that runs in the same Worker as `/mcp`
- Build a `bulk_import_orders` tool that validates a CSV, splits it into batches of 50, and enqueues them
- Build a queue consumer that processes batches, writes orders idempotently to Neon under row-level security, and updates the import record
- Carry the tenant envelope (`orgId`, `userId`, `requestId`) in every message and re-check membership before each write
- Handle retries and the dead-letter queue so no row is lost and no bad row blocks the queue
- Add a `get_import_status` tool that returns progress, counts, and errors from the import record

## What you will build

A `bulk_import_orders` tool that accepts CSV text, creates an `imports` row in Neon, splits the CSV into batches of 50, and sends each batch to the `learn-mcp-step-12-order-imports` queue. A queue consumer pulls batches, validates each row against the orders schema, upserts into `orders` and `order_lines` with the tenant's `org_id`, updates the `imports` row with `rows_processed`, `rows_succeeded`, `rows_failed`, and `last_error`, and on repeated failure sends the batch to the `learn-mcp-step-12-order-imports-dlq` dead-letter queue. A `get_import_status` tool returns the import record so the model can poll for completion. Cross-tenant tests verify that Company A's import never touches Company B's data.

## Key concepts

- **Queue producer**: The tool that calls `env.ORDER_IMPORT_QUEUE.sendBatch([...])` to enqueue work.
- **Queue consumer**: The exported `queue` handler that receives batches, processes them, and acknowledges or retries.
- **Batching**: `max_batch_size` and `max_batch_timeout_ms` in the consumer config control how many messages are grouped.
- **At-least-once delivery**: A batch may be delivered more than once, so every consumer write must be idempotent.
- **Dead-letter queue (DLQ)**: After `max_retries` failures, the batch goes to the DLQ for manual review, not lost.
- **Tenant envelope**: Every queued message carries `orgId`, `userId`, `requestId`. The consumer re-checks the user's current membership and role before writing.

## Outline

1. What background work looks like in an MCP server
2. Queues in one picture: producer, batch, consumer, retry, DLQ
3. Adding the queue bindings and the `imports` table in Neon
4. The `bulk_import_orders` tool: validate, create import row, split, enqueue
5. The queue consumer: idempotent upserts, tenant envelope, progress updates
6. Retries, the dead-letter queue, and manual recovery
7. The `get_import_status` tool
8. Cross-tenant tests and deploy

## Prerequisites

- [Step 11](../step-11-durable-objects/)
- The tools and accounts listed in the [main README](../README.md#prerequisites)

## Build it with Claude Code

> 🧭 **Work with the [Panaversity AI Method](../docs/panaversity-ai-method.md).** Read Stockroom's ask and the submission checklist first, paste the prompts below as your brief, then improve, check and commit with the [end-of-step prompt](../docs/panaversity-ai-method.md#a-prompt-for-the-end-of-each-step).

Every step is built with **Claude in a thread of your bootcamp's Claude project**, working on your local clone (see [How we work](../README.md#how-we-work-local-first-human-in-the-loop)). Follow the instructions in order and paste each prompt into the thread. Read what Claude proposes before you approve it, because understanding the code is the point. Claude never commits or pushes: you review the changes, then commit and push them in GitHub Desktop. The prompts use Anthropic's `build-mcp-server` skill (see [Built-in skills](../README.md#built-in-skills)).

**1. Start a new thread for this step in your bootcamp's Claude project, then copy your step 11 code into `step-12-queues/`.**

```text
Copy my step-11 code into step-12-queues/ and set it up as a new step by following "Copying a step" in AGENTS.md, so it deploys as learn-mcp-step-12 with its own resources and my earlier steps keep working while they are graded. Before you create anything, list what you will copy, rename and create, and tell me anything I have to do by hand.
```

**2. Switch to plan mode and plan the queue and the imports table.**

```text
Read the Cloudflare Queues docs (https://developers.cloudflare.com/queues/) and explain the producer, consumer, batching, at-least-once delivery, retries, and dead-letter queue in plain words. Then plan the `imports` table for Neon (columns, RLS policy, indexes) and the message schema that carries a batch of CSV rows plus the tenant envelope (orgId, userId, requestId). Confirm that the consumer will run in the same Worker as /mcp, re-check membership before each write, and use idempotent upserts.
```

**3. Create the Neon migration for the imports table and update the wrangler config.**

```text
Create a migration file for the imports table with columns: id (uuid, pk), org_id (uuid, not null), user_id (uuid, not null), request_id (text, not null), filename (text), total_rows (int), rows_processed (int default 0), rows_succeeded (int default 0), rows_failed (int default 0), status (text: pending/processing/completed/failed), last_error (text), created_at (timestamptz), updated_at (timestamptz). Add an RLS policy using current_setting('app.tenant_id', true) and an index on (org_id, created_at desc). Add the queue producer and consumer bindings to wrangler.jsonc with queue names learn-mcp-step-12-order-imports and learn-mcp-step-12-order-imports-dlq. Set compatibility_date to today.
```

**4. Build the `bulk_import_orders` tool.**

```text
Create the bulk_import_orders tool. It receives a CSV string and an optional filename. Parse the CSV (header row required, columns matching orders + order_lines), validate each row with Zod, create an imports row in Neon (status: pending), split valid rows into batches of 50, and send each batch to ORDER_IMPORT_QUEUE.sendBatch with the tenant envelope (orgId, userId, requestId). Return the import_id so the model can poll status. Set the right tool annotations.
```

**5. Build the queue consumer.**

```text
Export a queue handler that receives batches of messages. For each message, extract the batch rows and the tenant envelope. Open a Neon transaction with the tenant context (set_config('app.tenant_id', orgId, true)). Re-check that the user still has membership and write role in the company. For each row, upsert into orders and order_lines using the import's request_id as an idempotency key so retries don't duplicate. Update the imports row: increment rows_processed, rows_succeeded, rows_failed, set last_error on failure, and when all batches are done set status to completed or failed. On error, throw to trigger a retry; after max_retries the batch goes to the DLQ automatically.
```

**6. Build the `get_import_status` tool.**

```text
Create get_import_status(import_id). It reads the imports row for the current tenant (RLS ensures isolation) and returns status, total_rows, rows_processed, rows_succeeded, rows_failed, last_error, and a progress percentage. If the import doesn't exist or belongs to another tenant, return a clear error. Set readOnlyHint: true.
```

**7. Add cross-tenant tests and deploy.**

```text
Write tests that: (a) Company A imports a CSV and Company B imports a different CSV; verify each company's imports table only shows its own rows and orders only go to its tables. (b) A batch fails validation, retries, and lands in the DLQ after max_retries. (c) The same batch sent twice (simulating at-least-once) produces only one order per row. (d) A user removed mid-import: the consumer re-checks membership and stops with a clear reason. Deploy, then give me prompts to try in Claude and ChatGPT that upload a CSV, poll get_import_status, and verify the orders appear in Neon.
```

## Testing targets

- claude.ai and Claude Desktop (primary)
- ChatGPT (custom MCP server)

## Practice questions

> 📝 **Practice in the CCDV-F 1.1 style.** Fifteen scenario questions, written like the exam's: each has four options and one right answer. Answer them on your own, without AI and without your code open, in about two minutes each. Write your answers on one line in this step's `NOTES.md` (for example `Practice: 1 B, 2 D, 3 A, …`) before you open the answers, then mark them. They were written for this bootcamp, so they are not the exam's own questions, and they aren't graded: they add nothing to this step's submission checklist. If you miss one, read the book section its answer names. [Step 22](../step-22-know-the-exam/) brings your scores together by exam domain.

**1.** A `bulk_import_orders` tool sends 100 batches of 50 rows each to a queue. The consumer crashes after processing batch 47. What happens when the consumer restarts? *Choose one.*

- **A.** Batches 1–47 are lost, and the import starts over from batch 1
- **B.** Batch 47 is redelivered, and batches 48–100 are processed next
- **C.** All 100 batches are redelivered from the start because the consumer didn't acknowledge them
- **D.** The queue pauses until an admin manually resends the remaining batches

**2.** A developer wants to ensure that a CSV row imported twice (because of at-least-once delivery) creates only one order in Neon. What is the correct pattern? *Choose one.*

- **A.** Check if the order exists before inserting, and skip if it does
- **B.** Use the import's `request_id` as an idempotency key in an upsert (ON CONFLICT DO UPDATE)
- **C.** Set `max_retries: 0` on the consumer so no batch is ever retried
- **D.** Delete the message from the queue after processing it, so it can't be redelivered

**3.** Company A and Company B both run imports at the same time. How does the queue consumer ensure Company A's rows never go into Company B's tables? *Choose one.*

- **A.** The consumer reads the company from the message and runs `SET ROLE company_a` before writing
- **B.** Each message carries `orgId`, and the consumer calls `set_config('app.tenant_id', orgId, true)` per transaction
- **C.** The consumer opens a separate Neon connection for each company, kept in a map
- **D.** Rows are tagged with `org_id` in the CSV, and the consumer filters by that column before inserting

**4.** A batch of 50 rows fails validation on row 3. The consumer throws an error. The queue retries the batch 3 times (max_retries = 3). Where does the batch go after the third failure? *Choose one.*

- **A.** It is deleted from the queue and lost
- **B.** It stays in the main queue and keeps retrying forever
- **C.** It is moved to the dead-letter queue `learn-mcp-step-12-order-imports-dlq`
- **D.** It is returned to the producer tool, which must handle it

**5.** An import runs for 10 minutes. Halfway through, the user who started it is removed from the company. What should the consumer do on the next batch? *Choose one.*

- **A.** Continue, because the user had permission when the import started
- **B.** Re-check the user's current membership and role; if removed, stop and record a clear reason
- **C.** Switch to a service identity and finish the import with admin privileges
- **D.** Pause the queue until an admin decides what to do

**6.** The `get_import_status` tool is called while an import is processing. What should it return? *Choose one.*

- **A.** Only the final status (completed or failed), because the import isn't done yet
- **B.** The import row with `rows_processed`, `rows_succeeded`, `rows_failed`, `last_error`, and a progress percentage
- **C.** An error telling the model to wait until the import finishes
- **D.** A WebSocket URL the model can subscribe to for live updates

**7.** A developer sets `max_batch_size: 500` and `max_batch_timeout_ms: 30000` for a consumer that does a slow external API call per row. What is the likely problem? *Choose one.*

- **A.** The batch is too large, so the consumer times out before acknowledging, and the batch is redelivered
- **B.** The timeout is too short, so batches are sent before they fill up, wasting throughput
- **C.** Large batches skip the dead-letter queue and go straight to the main queue on failure
- **D.** The consumer processes rows in parallel, so `max_batch_size` has no effect

**8.** A tool validates a 10,000-row CSV, creates an `imports` row, and sends 200 batches to the queue. The tool returns the `import_id`. The model calls `get_import_status` immediately. What status should it see? *Choose one.*

- **A.** `completed` with all 10,000 rows processed
- **B.** `pending` with `rows_processed: 0`, because the consumer hasn't started yet
- **C.** `processing` with some rows already processed, because the consumer runs in parallel
- **D.** An error, because the import hasn't finished

**9.** A CSV has a column `customer_email` that the orders table doesn't have. The validation schema uses `z.object({...})` without `.strict()`. What happens to the extra column? *Choose one.*

- **A.** It causes a validation error and the row is rejected
- **B.** It is silently ignored, and the rest of the row is validated
- **C.** It is stored in a JSON column automatically
- **D.** The validation passes but the database insert fails

**10.** The `imports` table has an RLS policy `USING (org_id = current_setting('app.tenant_id', true))`. A Company A user calls `get_import_status` with a Company B import ID. What happens? *Choose one.*

- **A.** The tool returns Company B's import status because the ID is valid
- **B.** The query returns no rows (RLS filters it out), and the tool returns a clear not-found error
- **C.** The database throws a permission error that bubbles up as a 500
- **D.** The tool returns a 403 because the user isn't in Company B

**11.** A consumer processes a batch, updates the `imports` row, and then crashes before acknowledging. The batch is redelivered. What must the consumer's update logic guarantee? *Choose one.*

- **A.** That the `imports` row is locked so the redelivered batch waits
- **B.** That incrementing `rows_processed` and `rows_succeeded` is idempotent, so the counts don't double
- **C.** That the batch is marked with a unique ID so the consumer can skip it if already done
- **D.** That the database rolls back the transaction automatically on crash

**12.** A developer wants to run a nightly import from a supplier's SFTP server with no user logged in. What identity should the consumer use? *Choose one.*

- **A.** The first admin user it finds in the database
- **B.** A dedicated service identity with the least scope it needs, and the audit log says so
- **C.** The `public` role with all permissions, since it's a background job
- **D.** The user who last ran the import manually

**13.** The `bulk_import_orders` tool splits a CSV into batches of 50 and calls `sendBatch`. The queue's `max_batch_size` is also 50. What happens if the tool sends 51 messages in one `sendBatch` call? *Choose one.*

- **A.** The 51st message is dropped silently
- **B.** The call fails with an error because the batch exceeds the consumer's `max_batch_size`
- **C.** The queue splits the 51 messages into two batches for the consumer
- **D.** The consumer receives all 51 in one batch, ignoring its `max_batch_size`

**14.** A batch fails, retries, and lands in the DLQ. An admin fixes the bad row in the CSV and wants to reprocess the batch. What is the correct recovery? *Choose one.*

- **A.** Delete the batch from the DLQ and resend it from the producer tool
- **B.** Use the Cloudflare dashboard to retry the DLQ message, which puts it back in the main queue
- **C.** Write a one-off script that reads the DLQ, fixes the row, and inserts directly into Neon
- **D.** Change the consumer code to skip validation and redeploy

**15.** The `imports` table has an index on `(org_id, created_at DESC)`. A Company A user with 100 imports calls `get_import_status` for the most recent one. How does the index help? *Choose one.*

- **A.** It makes the insert into `imports` faster
- **B.** It lets the query find the latest import for that `org_id` without scanning all 100 rows
- **C.** It enforces the RLS policy automatically
- **D.** It prevents Company A from seeing Company B's imports

### Answers

<details>
<summary>Open the answers only after you have answered all fifteen</summary>

**1. B.** Queues deliver at least once. Unacknowledged batches (including the one being processed when the crash happened) are redelivered. Acknowledged batches (1–46) are not. (A) loses work, (C) redelivers acknowledged work, and (D) queues don't pause for admin. *Domain 1, Agents and Workflows (1.1 Architecture and Runtime Selection). Read:* [Cloudflare Queues: Retries and Dead Letter Queues](https://developers.cloudflare.com/queues/configuration/consumer/#retries-and-dead-letter-queues)

**2. B.** An upsert with a unique idempotency key (the import's `request_id` plus a row sequence) makes retries safe. (A) has a race between check and insert, (C) disables retries entirely so transient failures lose data, and (D) is not how Queues works; the consumer acknowledges after processing. *Domain 2, Applications and Integration (2.4 Integration Resilience). Read:* [19.6 How do you change tables that are in use?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/changing-the-tables-safely/)

**3. B.** The tenant envelope carries `orgId`. The consumer sets `app.tenant_id` per transaction, and RLS does the rest. (A) uses roles incorrectly, (C) doesn't scale and leaks connections, and (D) trusts the CSV instead of the token. *Domain 7, Security and Safety (7.1 Tenant Isolation). Read:* [18.12 What can still leak after the token is checked?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/)

**4. C.** After `max_retries` failures, the batch goes to the configured dead-letter queue. (A) loses data, (B) would retry forever, and (D) the producer doesn't receive failed batches back. *Domain 1, Agents and Workflows (1.1 Architecture and Runtime Selection). Read:* [Cloudflare Queues: Dead Letter Queues](https://developers.cloudflare.com/queues/configuration/consumer/#dead-letter-queues)

**5. B.** Background work re-checks authority at run time. If the user is gone, it stops and records why. (A) ignores revocation, (C) escalates privilege, and (D) adds manual latency. *Domain 7, Security and Safety (7.2 Deterministic Guardrails and Least Privilege). Read:* [20.14 What if the caller has left the building?](https://agentfactory.panaversity.org/building-ai-workers/governance-and-compliance/the-service-identity/)

**6. B.** The import row is the single source of truth. Polling it gives live progress. (A) defeats polling, (C) is not an MCP pattern, and (D) adds WebSocket complexity the spec doesn't require. *Domain 8, Tools and MCP (8.3 Long-Running Operations). Read:* [19.6 How do you change tables that are in use?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/changing-the-tables-safely/)

**7. A.** A large batch with slow per-row work exceeds the Worker's CPU limit, the consumer doesn't acknowledge in time, and the batch is redelivered (and may hit the limit again). (B) is a throughput trade-off, not a crash, (C) is false, and (D) is false; the consumer processes one batch at a time. *Domain 4, Eval, Testing, and Debugging (4.1 Instrumentation and Observability). Read:* [Cloudflare Queues: Consumer Configuration](https://developers.cloudflare.com/queues/configuration/consumer/)

**8. B.** The tool enqueues and returns immediately. The consumer starts asynchronously, so the first poll shows `pending` or early `processing`. (A) is impossible, (C) might be true on later polls but not the first, and (D) is not an error condition. *Domain 8, Tools and MCP (8.3 Long-Running Operations). Read:* [Cloudflare Queues: Producing Messages](https://developers.cloudflare.com/queues/configuration/producer/)

**9. B.** Without `.strict()`, Zod ignores unknown keys. The extra column is dropped, and the row validates. (A) requires `.strict()`, (C) doesn't happen automatically, and (D) would only happen if the column were in the schema. *Domain 2, Applications and Integration (2.2 Input Validation). Read:* [Zod 4: Unknown Keys](https://zod.dev/?id=unknown-keys)

**10. B.** RLS filters the row out, so the query returns zero rows. The tool should return a clear not-found error, not a 500 or 403. (A) would be a leak, (C) and (D) are the wrong status codes. *Domain 7, Security and Safety (7.1 Tenant Isolation). Read:* [19.9 What if the last call's company is still set?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/)

**11. B.** The consumer's progress updates must be idempotent (for example, `rows_processed = rows_processed + batch_size` only if the batch's rows weren't already counted, or upserting a per-batch progress row). (A) queues don't lock across redeliveries, (C) is one way to do B but not required, and (D) is false; the transaction commits before the crash. *Domain 2, Applications and Integration (2.4 Integration Resilience). Read:* [19.6 How do you change tables that are in use?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/changing-the-tables-safely/)

**12. B.** Scheduled work runs under a service identity with least privilege, and the audit log records it. (A) and (C) over-privilege, and (D) depends on a person. *Domain 7, Security and Safety (7.2 Deterministic Guardrails and Least Privilege). Read:* [20.14 What if the caller has left the building?](https://agentfactory.panaversity.org/building-ai-workers/governance-and-compliance/the-service-identity/)

**13. C.** The producer's `sendBatch` can send any number of messages. The consumer's `max_batch_size` controls how many it pulls at once, so 51 messages become two consumer batches. (A), (B), and (D) misunderstand the producer/consumer split. *Domain 1, Agents and Workflows (1.1 Architecture and Runtime Selection). Read:* [Cloudflare Queues: Producing Messages](https://developers.cloudflare.com/queues/configuration/producer/)

**14. B.** The dashboard's "Retry" on a DLQ message re-enqueues it to the main queue. (A) loses the message, (C) bypasses the consumer's logic, and (D) weakens validation for everyone. *Domain 4, Eval, Testing, and Debugging (4.2 Failure-Mode Diagnosis). Read:* [Cloudflare Queues: Dead Letter Queues](https://developers.cloudflare.com/queues/configuration/consumer/#dead-letter-queues)

**15. B.** The leading `org_id` in the index lets the query seek to that company's section and scan only its rows in `created_at` order. (A) is about inserts, (C) is RLS's job, and (D) is also RLS's job. *Domain 2, Applications and Integration (2.3 Configuration and SDLC Integration). Read:* [PostgreSQL: Indexes and Ordering](https://www.postgresql.org/docs/current/indexes-ordering.html)

</details>

## Submission checklist

Submit through your **fork**, following [SUBMITTING.md](../SUBMITTING.md). ⛔ Do not open a pull request to the bootcamp repo.

- [ ] Your fork is synced with the bootcamp repo
- [ ] All code for this step is in `step-12-queues/` and pushed to your fork
- [ ] No secrets are committed (`.dev.vars.example` only)
- [ ] The server is deployed to your own Cloudflare account and the `/mcp` URL works
- [ ] Tenant isolation: every queue message carries the tenant envelope, the consumer re-checks membership before each write, and the cross-tenant suite still passes
- [ ] It works in claude.ai or Claude Desktop
- [ ] It works in ChatGPT (custom MCP server)
- [ ] Screenshots are committed in this step's folder as `claude.png` and `chatgpt.png` (add more files if you need them, and crop out anything private), showing a bulk import started, `get_import_status` polling progress, and the final orders in Neon, in **Claude** and **ChatGPT**
- [ ] NOTES.md starts with this step's live `/mcp` URL
- [ ] **[Reflection](../docs/take-charge-of-your-own-learning.md#after-each-step-reflect):** `NOTES.md` ends with three lines in your own words: what you learned, what was hard and how you got past it, and what you will learn next on your own
- [ ] Tagged `step-12-done` and pushed (in GitHub Desktop: **History**, right-click the commit, **Create Tag…**, then **Push origin**)
- [ ] Submitted once through the [form](https://forms.gle/u1m8F7UjDJxk3J9M6), or your response there updated: fork URL, the last step you completed and its live server URL (see [SUBMITTING.md](../SUBMITTING.md#8-submit-your-work))

## References

- [Cloudflare Queues](https://developers.cloudflare.com/queues/)
- [Cloudflare: Queue Consumer Configuration](https://developers.cloudflare.com/queues/configuration/consumer/)
- [Cloudflare: Queue Producer Configuration](https://developers.cloudflare.com/queues/configuration/producer/)
- [Cloudflare: Model Context Protocol](https://developers.cloudflare.com/agents/model-context-protocol/)

---

← [Step 11: Per-User State with Durable Objects](../step-11-durable-objects/) · [Roadmap](../README.md#roadmap) · [Step 13: Durable Jobs with Cloudflare Workflows](../step-13-cloudflare-workflows/) →