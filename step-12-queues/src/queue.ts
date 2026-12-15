import { z } from "zod";
import type { QueryExecutor } from "./db/query";
import type { TenantEnvelope } from "./tenantNames";
import {
  applyBatchProgress,
  finishImportIfComplete,
  markImportFailed,
  processImportBatch,
} from "./tools/imports";

/**
 * The queue consumer's decision logic, kept out of the Worker's `queue` export
 * so it can be tested with fakes.
 *
 * The handler's job is small and strict:
 *   1. Validate the message, including the tenant envelope.
 *   2. Re-check the caller's membership in the company right now.
 *   3. Claim the batch, so a redelivery stops here instead of doing the work twice.
 *   4. Process the rows and update the import record in the same transaction.
 *   5. Complete the import when every row has been counted.
 *
 * Any error thrown from here tells Cloudflare Queues to retry the batch; after
 * the retries in `wrangler.jsonc` are used up, the batch goes to the
 * dead-letter queue.
 */

/**
 * The deliveries Cloudflare Queues will make for one batch: the first attempt
 * plus the `max_retries: 3` in `wrangler.jsonc`.
 */
export const MAX_IMPORT_ATTEMPTS = 4;

/**
 * True on the last delivery a batch will get.
 *
 * After this one the batch moves to the dead-letter queue and nothing else will
 * run for it, so the import row must stop saying "processing" and record why it
 * failed. On an earlier attempt the reason is recorded but the status is left
 * alone, because the retry that follows may still finish the import.
 */
export function isFinalImportAttempt(attempts: number | undefined): boolean {
  return (attempts ?? 1) >= MAX_IMPORT_ATTEMPTS;
}

/** One row in a batch, exactly as it was validated when the tool queued it. */
export const importBatchRowSchema = z.object({
  customerId: z.string().regex(/^\d+$/),
  productId: z.string().regex(/^\d+$/),
  quantity: z.number().int().min(1).max(10_000),
  orderDate: z.string().optional(),
  notes: z.string().max(500).optional(),
  /** 1-based row in the uploaded file; half of the order's idempotency key. */
  rowIndex: z.number().int().positive(),
});

/**
 * The message the producer sends. The first three fields are the tenant
 * envelope (`TenantEnvelope`): the consumer acts for the company and user from
 * the verified request that started the import, never for anything written in
 * the CSV.
 */
export const importBatchMessageSchema = z.object({
  orgId: z.string().min(1),
  userId: z.string().min(1),
  requestId: z.string().min(1),
  importId: z.string().uuid(),
  batchIndex: z.number().int().nonnegative(),
  totalBatches: z.number().int().positive(),
  rows: z.array(importBatchRowSchema).min(1).max(50),
});

export type ImportBatchMessage = z.infer<typeof importBatchMessageSchema> &
  TenantEnvelope;

/**
 * What happened to one message.
 *
 * - `processed`: the batch ran and its counters were added.
 * - `duplicate`: this batch was already counted, so it was acknowledged and skipped.
 * - `membership-revoked`: the user has left the company, so the import stopped.
 * - `invalid-message`: the message did not match the schema and was discarded.
 */
export type BatchOutcome =
  | "processed"
  | "duplicate"
  | "membership-revoked"
  | "invalid-message";

/** The dependencies the handler needs, injected so tests can fake them. */
export interface ImportQueueDeps {
  /** Reads the caller's current membership in this company, or null. */
  readMembership(
    userId: string,
    orgId: string,
  ): Promise<{ role: string } | null>;
  /** Runs a callback inside one tenant transaction with RLS set. */
  runInTenantTransaction<T>(
    orgId: string,
    callback: (exec: QueryExecutor) => Promise<T>,
  ): Promise<T>;
}

/**
 * Handles one queue message.
 *
 * The membership check happens before the transaction opens: a removed user
 * must not have any access, not even to mark a row. When it fails, the import
 * row records why, so `get_import_status` explains the stop instead of showing
 * a job that runs forever.
 */
export async function handleImportBatch(
  rawBody: unknown,
  deps: ImportQueueDeps,
): Promise<BatchOutcome> {
  const parsed = importBatchMessageSchema.safeParse(rawBody);
  if (!parsed.success) {
    // A malformed message cannot be fixed by retrying it, so it is dropped.
    // The errors name the field, never a row's contents.
    console.error(
      "Discarding a malformed order import message",
      parsed.error.issues.map((issue) => issue.path.join(".") || "message"),
    );
    return "invalid-message";
  }

  const message = parsed.data;

  // Authority is checked again now, because background work can run long after
  // the request that started it. Any current member may create orders (the same
  // rule as create_order), so the check is membership; the role is logged for
  // the audit trail.
  const membership = await deps.readMembership(message.userId, message.orgId);
  if (!membership) {
    await deps.runInTenantTransaction(message.orgId, (exec) =>
      markImportFailed(
        exec,
        message.importId,
        "The user who started this import is no longer a member of this company.",
        true,
      ),
    );
    console.warn("Order import stopped: the caller is no longer a member", {
      importId: message.importId,
      orgId: message.orgId,
      batchIndex: message.batchIndex,
    });
    return "membership-revoked";
  }

  return deps.runInTenantTransaction(message.orgId, async (exec) => {
    // Claiming the batch is the idempotency guard for the progress counters.
    // A redelivered batch clashes on (import_id, batch_index), inserts nothing,
    // and is acknowledged without being counted a second time.
    const claim = await exec(
      `INSERT INTO public.import_batches (org_id, import_id, batch_index, rows_in_batch)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (import_id, batch_index) DO NOTHING
       RETURNING batch_index`,
      [message.orgId, message.importId, message.batchIndex, message.rows.length],
    );
    if (claim.length === 0) {
      return "duplicate";
    }

    await exec(
      `UPDATE public.imports SET status = 'processing', updated_at = NOW() WHERE id = $1`,
      [message.importId],
    );

    const result = await processImportBatch(
      exec,
      message.orgId,
      message.userId,
      message.importId,
      message.rows,
    );

    await applyBatchProgress(exec, message.importId, result);
    await finishImportIfComplete(exec, message.importId);

    return "processed";
  });
}
