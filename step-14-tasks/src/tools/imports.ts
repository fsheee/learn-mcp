import { z } from "zod";
import type { QueryExecutor } from "../db/query";
import { getCsvField, parseCsv } from "../csv";
import { formatCents, priceToCents } from "./sales";

/**
 * The largest upload this tool accepts. 5,000 rows is 100 batches of 50 — the
 * size the step's story uses — and stays far below the queue's per-batch limit
 * and the Worker's request limit.
 */
export const MAX_IMPORT_ROWS = 5_000;
export const IMPORT_BATCH_SIZE = 50;
/** Cloudflare Queues accepts at most 100 messages in one sendBatch call. */
export const MAX_MESSAGES_PER_SEND = 100;
/**
 * …and at most 256 KB in total. Stay under it with room for the metadata
 * Cloudflare adds to each message (about 100 bytes).
 */
const MAX_SEND_BATCH_BYTES = 240_000;

const REQUIRED_COLUMNS = ["customerId", "productId", "quantity"] as const;

/**
 * Input schema for bulk_import_orders.
 * Accepts CSV text: a header row plus up to MAX_IMPORT_ROWS data rows.
 */
export const bulkImportOrdersInputSchema = z.object({
  csvText: z.string().min(1).max(2_000_000, "CSV too large (max 2 MB)"),
  /** Optional filename for tracking; default "upload.csv" */
  filename: z.string().max(255).default("upload.csv").optional(),
});

/**
 * Output schema for bulk_import_orders.
 */
export const bulkImportOrdersOutputSchema = z.object({
  importId: z.string().uuid(),
  totalRows: z.number().int().nonnegative(),
  batchesQueued: z.number().int().positive(),
  message: z.string(),
});

export type BulkImportOrdersInput = z.infer<typeof bulkImportOrdersInputSchema>;
export type BulkImportOrdersOutput = z.infer<typeof bulkImportOrdersOutputSchema>;

/**
 * Input schema for get_import_status.
 */
export const getImportStatusInputSchema = z.object({
  importId: z.string().uuid(),
});

/**
 * Output schema for get_import_status.
 */
export const getImportStatusOutputSchema = z.object({
  id: z.string().uuid(),
  filename: z.string().nullable(),
  totalRows: z.number().int().nonnegative(),
  rowsProcessed: z.number().int().nonnegative(),
  rowsSucceeded: z.number().int().nonnegative(),
  rowsFailed: z.number().int().nonnegative(),
  /** Rows processed as a whole percentage, so the model can report progress. */
  progressPercent: z.number().int().min(0).max(100),
  status: z.enum(["pending", "processing", "completed", "failed"]),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type GetImportStatusInput = z.infer<typeof getImportStatusInputSchema>;
export type GetImportStatusOutput = z.infer<typeof getImportStatusOutputSchema>;

/**
 * One validated order row.
 *
 * `rowIndex` is the row's position in the uploaded file (1-based, excluding
 * the header). It travels in the queue message and becomes part of the order's
 * idempotency key, so a row keeps the same key in every batch and every retry.
 */
export interface ImportOrderRow {
  customerId: string;
  productId: string;
  quantity: number;
  orderDate?: string;
  notes?: string;
  rowIndex: number;
}

/**
 * One CSV row, validated with Zod. Extra columns are ignored (the schema is not
 * strict), so a spreadsheet with a `customer_email` column still imports.
 */
const csvOrderRowSchema = z.object({
  customerId: z
    .string()
    .trim()
    .regex(/^\d+$/, "customerId must be the numeric customer ID"),
  productId: z
    .string()
    .trim()
    .regex(/^\d+$/, "productId must be the numeric product ID"),
  quantity: z.coerce
    .number()
    .int("quantity must be a whole number")
    .min(1, "quantity must be at least 1")
    .max(10_000, "quantity must be at most 10000"),
  orderDate: z
    .string()
    .trim()
    .optional()
    .refine(
      (value) => value === undefined || !Number.isNaN(Date.parse(value)),
      "orderDate must be a valid ISO 8601 date",
    ),
  notes: z.string().trim().max(500, "notes must be at most 500 characters").optional(),
});

/** Turns an empty spreadsheet cell into `undefined`, so optional fields are optional. */
function optionalCell(value: string | undefined): string | undefined {
  return value && value.length > 0 ? value : undefined;
}

/**
 * Validates and parses CSV text into ImportOrderRow values.
 *
 * Throws one error that lists the first failing rows with their file row
 * numbers, because the model (and the user) can fix a file from that message.
 */
export function validateAndParseCsv(csvText: string): ImportOrderRow[] {
  const { headers, rows } = parseCsv(csvText);

  if (headers.length === 0) {
    throw new Error(
      "The CSV needs a header row. Use: " + REQUIRED_COLUMNS.join(",") + ",orderDate,notes",
    );
  }

  const missing = REQUIRED_COLUMNS.filter(
    (column) => !headers.some((header) => header.toLowerCase() === column.toLowerCase()),
  );
  if (missing.length > 0) {
    throw new Error(
      `The CSV header is missing ${missing.join(", ")}. ` +
        `Use: ${REQUIRED_COLUMNS.join(",")},orderDate,notes`,
    );
  }

  if (rows.length === 0) {
    throw new Error("The CSV has a header row but no order rows.");
  }
  if (rows.length > MAX_IMPORT_ROWS) {
    throw new Error(
      `The CSV has ${rows.length} rows; the limit is ${MAX_IMPORT_ROWS} per upload. Send it in smaller files.`,
    );
  }

  const parsedRows: ImportOrderRow[] = [];
  const errors: string[] = [];

  rows.forEach((row, index) => {
    // +2 turns a 0-based data index into the 1-based line number in the file:
    // one for the header and one because line numbers start at 1.
    const fileRow = index + 2;
    const candidate = {
      customerId: getCsvField(row, "customerId") ?? "",
      productId: getCsvField(row, "productId") ?? "",
      quantity: getCsvField(row, "quantity") ?? "",
      orderDate: optionalCell(getCsvField(row, "orderDate")),
      notes: optionalCell(getCsvField(row, "notes")),
    };

    const result = csvOrderRowSchema.safeParse(candidate);
    if (!result.success) {
      for (const issue of result.error.issues) {
        const column = issue.path.join(".");
        errors.push(`Row ${fileRow}: ${column ? column + " " : ""}${issue.message}`);
      }
      return;
    }

    parsedRows.push({ ...result.data, rowIndex: index + 1 });
  });

  if (errors.length > 0) {
    const shown = errors.slice(0, 20).join("\n");
    const rest = errors.length > 20 ? `\n…and ${errors.length - 20} more problem(s)` : "";
    throw new Error(`The CSV has invalid rows:\n${shown}${rest}`);
  }

  return parsedRows;
}

/**
 * Splits an array into batches of the given size.
 */
export function chunkArray<T>(array: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < array.length; i += size) {
    chunks.push(array.slice(i, i + size));
  }
  return chunks;
}

/**
 * Groups queue messages so each sendBatch call stays inside Cloudflare's
 * limits: at most 100 messages and roughly 256 KB in total. A 5,000-row import
 * is 100 messages, whose JSON can pass 256 KB, so a count-only split is not
 * enough.
 */
export function chunkQueueMessages<T>(messages: { body: T }[]): { body: T }[][] {
  const groups: { body: T }[][] = [];
  let current: { body: T }[] = [];
  let bytes = 0;

  for (const message of messages) {
    const size = JSON.stringify(message.body).length + 128;
    const full =
      current.length >= MAX_MESSAGES_PER_SEND ||
      (current.length > 0 && bytes + size > MAX_SEND_BATCH_BYTES);
    if (full) {
      groups.push(current);
      current = [];
      bytes = 0;
    }
    current.push(message);
    bytes += size;
  }

  if (current.length > 0) groups.push(current);
  return groups;
}

/**
 * Queue message body for order import batches.
 *
 * The first four fields are the tenant envelope: the consumer trusts the
 * company from the verified token that started the import, never from the CSV.
 */
export interface ImportBatchMessage {
  orgId: string;
  userId: string;
  requestId: string;
  importId: string;
  batchIndex: number;
  totalBatches: number;
  rows: ImportOrderRow[];
}

/**
 * Result of processing one batch.
 */
export interface BatchProcessResult {
  succeeded: number;
  failed: number;
  errors: string[];
}

/**
 * Creates the import record in the database. The company comes from the
 * verified context, and RLS checks it again on insert.
 */
export async function createImportRecord(
  exec: QueryExecutor,
  orgId: string,
  userId: string,
  requestId: string,
  filename: string,
  totalRows: number,
): Promise<string> {
  const result = await exec(
    `INSERT INTO public.imports (org_id, user_id, request_id, filename, total_rows, status)
     VALUES ($1, $2, $3, $4, $5, 'pending')
     RETURNING id`,
    [orgId, userId, requestId, filename, totalRows],
  );
  return String(result[0].id);
}

/**
 * Marks the import as failed with a reason the user and the model can read.
 * `permanent` is false for a failure the queue will retry; the row stays in its
 * current status and only records the error.
 */
export async function markImportFailed(
  exec: QueryExecutor,
  importId: string,
  reason: string,
  permanent = true,
): Promise<void> {
  await exec(
    `UPDATE public.imports
     SET last_error = $2,
         status = CASE WHEN $3 THEN 'failed' ELSE status END,
         updated_at = NOW()
     WHERE id = $1`,
    [importId, reason.slice(0, 500), permanent],
  );
}

/**
 * Adds one batch's counts to the import row.
 *
 * This runs inside the same transaction as the batch's rows and its
 * `import_batches` claim, so a redelivered batch never reaches it twice.
 */
export async function applyBatchProgress(
  exec: QueryExecutor,
  importId: string,
  result: BatchProcessResult,
): Promise<void> {
  const lastError =
    result.errors.length > 0
      ? result.errors.slice(0, 5).join("; ").slice(0, 500)
      : null;

  await exec(
    `UPDATE public.imports
     SET rows_processed = rows_processed + $2,
         rows_succeeded = rows_succeeded + $3,
         rows_failed = rows_failed + $4,
         last_error = COALESCE($5, last_error),
         updated_at = NOW()
     WHERE id = $1`,
    [importId, result.succeeded + result.failed, result.succeeded, result.failed, lastError],
  );
}

/**
 * Completes the import once every row has been counted.
 *
 * Completion is decided by the counters, not by "the highest-numbered batch
 * finished": batches are delivered in any order, so the last one to run is not
 * always the last one in the file.
 */
export async function finishImportIfComplete(
  exec: QueryExecutor,
  importId: string,
): Promise<void> {
  await exec(
    `UPDATE public.imports
     SET status = CASE WHEN rows_failed > 0 THEN 'failed' ELSE 'completed' END,
         last_error = CASE
           WHEN rows_failed > 0
             THEN COALESCE(last_error, rows_failed || ' row(s) failed during the import')
           ELSE last_error
         END,
         updated_at = NOW()
     WHERE id = $1
       AND status NOT IN ('completed', 'failed')
       AND rows_processed >= total_rows`,
    [importId],
  );
}

/** Turns a database timestamp into an ISO string for the tool's JSON output. */
function toIsoString(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

/**
 * Calculates the percentage the model reports. A running import shows at most
 * 99 percent, so it never looks finished before every batch is counted.
 */
export function importProgressPercent(
  status: GetImportStatusOutput["status"],
  totalRows: number,
  rowsProcessed: number,
): number {
  if (status === "completed") return 100;
  if (totalRows <= 0) return 0;
  return Math.min(99, Math.floor((rowsProcessed / totalRows) * 100));
}

function mapImportRow(row: Record<string, unknown>): GetImportStatusOutput {
  const status = row.status as GetImportStatusOutput["status"];
  const totalRows = Number(row.total_rows);
  const rowsProcessed = Number(row.rows_processed);
  return {
    id: String(row.id),
    filename: (row.filename as string | null) ?? null,
    totalRows,
    rowsProcessed,
    rowsSucceeded: Number(row.rows_succeeded),
    rowsFailed: Number(row.rows_failed),
    progressPercent: importProgressPercent(status, totalRows, rowsProcessed),
    status,
    lastError: (row.last_error as string | null) ?? null,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

/**
 * Gets import status by ID. The query runs inside the tenant transaction, and
 * RLS hides another company's row, so a wrong ID looks exactly like a missing
 * one.
 */
export async function getImportStatus(
  exec: QueryExecutor,
  importId: string,
): Promise<GetImportStatusOutput | null> {
  const result = await exec(
    `SELECT id, filename, total_rows, rows_processed, rows_succeeded, rows_failed,
            status, last_error, created_at, updated_at
     FROM public.imports WHERE id = $1`,
    [importId],
  );
  if (result.length === 0) return null;
  return mapImportRow(result[0]);
}

/**
 * Lists imports for a company (newest first).
 */
export async function listImports(
  exec: QueryExecutor,
  orgId: string,
  limit = 20,
  offset = 0,
): Promise<{ imports: GetImportStatusOutput[]; total: number }> {
  const countResult = await exec(
    `SELECT COUNT(*) as total FROM public.imports WHERE org_id = $1`,
    [orgId],
  );
  const total = Number(countResult[0].total);

  const result = await exec(
    `SELECT id, filename, total_rows, rows_processed, rows_succeeded, rows_failed,
            status, last_error, created_at, updated_at
     FROM public.imports WHERE org_id = $1
     ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
    [orgId, limit, offset],
  );

  return { imports: result.map(mapImportRow), total };
}

/**
 * A problem with one CSV row's data (an unknown customer, an inactive product).
 * It fails only that row. Any other error is a batch-level failure and is
 * allowed to abort the transaction so the queue retries the whole batch.
 */
class RowValidationError extends Error {}

/**
 * Processes one batch of order rows.
 *
 * Every row becomes one confirmed order with one line item. The order's
 * `idempotency_key` is `<importId>:<rowIndex>`, backed by the unique index from
 * step 11, so at-least-once delivery cannot create a second order for a row. If
 * an earlier attempt saved the order but stopped before its line item, the
 * retry adds the missing line instead of skipping the row.
 *
 * A bad row fails only that row. An infrastructure error (a lost connection, a
 * constraint failure) is rethrown so the queue retries the batch and, after
 * max_retries, moves it to the dead-letter queue for review.
 */
export async function processImportBatch(
  exec: QueryExecutor,
  orgId: string,
  userId: string,
  importId: string,
  rows: ImportOrderRow[],
): Promise<BatchProcessResult> {
  const errors: string[] = [];
  let succeeded = 0;
  let failed = 0;

  for (const row of rows) {
    try {
      const customer = await exec(
        `SELECT id FROM public.customer WHERE org_id = $1 AND id = $2::bigint`,
        [orgId, row.customerId],
      );
      if (customer.length === 0) {
        throw new RowValidationError(`Customer ${row.customerId} not found in your company`);
      }

      const product = await exec(
        `SELECT unit_price, is_active FROM public.product WHERE org_id = $1 AND id = $2::bigint`,
        [orgId, row.productId],
      );
      if (product.length === 0) {
        throw new RowValidationError(`Product ${row.productId} not found in your company`);
      }
      if (product[0].is_active !== true) {
        throw new RowValidationError(`Product ${row.productId} is not active`);
      }

      const unitPrice = String(product[0].unit_price);
      const total = formatCents(priceToCents(unitPrice) * BigInt(row.quantity));
      const idempotencyKey = `${importId}:${row.rowIndex}`;
      const orderedAt = row.orderDate ? new Date(row.orderDate) : new Date();

      const inserted = await exec(
        `INSERT INTO public."order"
           (org_id, customer_id, user_id, status, total_amount, currency, ordered_at, idempotency_key)
         VALUES ($1, $2::bigint, $3, 'confirmed', $4::numeric, 'USD', $5, $6)
         ON CONFLICT (org_id, idempotency_key) WHERE idempotency_key IS NOT NULL
         DO NOTHING
         RETURNING id`,
        [orgId, row.customerId, userId, total, orderedAt, idempotencyKey],
      );

      let orderId: string;
      if (inserted.length > 0) {
        orderId = String(inserted[0].id);
      } else {
        // The order already exists (a retry, or a simultaneous redelivery).
        const existing = await exec(
          `SELECT id FROM public."order" WHERE org_id = $1 AND idempotency_key = $2`,
          [orgId, idempotencyKey],
        );
        if (existing.length === 0) {
          throw new Error("The order could not be saved");
        }
        orderId = String(existing[0].id);
      }

      const existingLine = await exec(
        `SELECT id FROM public.order_item
         WHERE org_id = $1 AND order_id = $2::bigint AND product_id = $3::bigint
         LIMIT 1`,
        [orgId, orderId, row.productId],
      );
      if (existingLine.length === 0) {
        await exec(
          `INSERT INTO public.order_item (org_id, order_id, product_id, quantity, unit_price)
           VALUES ($1, $2::bigint, $3::bigint, $4, $5::numeric)`,
          [orgId, orderId, row.productId, row.quantity, unitPrice],
        );
      }

      succeeded++;
    } catch (error) {
      // Anything that is not a row-data problem is a batch-level failure: let
      // it leave the transaction so the queue retries, then sends the batch to
      // the dead-letter queue after max_retries.
      if (!(error instanceof RowValidationError)) {
        throw error;
      }
      failed++;
      const message = error instanceof Error ? error.message : String(error);
      errors.push(`Row ${row.rowIndex}: ${message}`);
    }
  }

  return { succeeded, failed, errors };
}
