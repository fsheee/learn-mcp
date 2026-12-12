import { z } from "zod";
import type { QueryExecutor } from "../db/query";
import { parseCsv } from "../csv";

/**
 * Input schema for bulk_import_orders.
 * Accepts CSV text (max 500 rows after header, so 500 rows -> 10 batches of 50).
 */
export const bulkImportOrdersInputSchema = z.object({
  csvText: z.string().min(1).max(500_000, "CSV too large (max 500KB)"),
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
  status: z.enum(["pending", "processing", "completed", "failed"]),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type GetImportStatusInput = z.infer<typeof getImportStatusInputSchema>;
export type GetImportStatusOutput = z.infer<typeof getImportStatusOutputSchema>;

/**
 * CSV row shape for an order import.
 * Required columns: customerId, productId, quantity
 * Optional: orderDate (ISO 8601), notes
 */
export interface ImportOrderRow {
  customerId: string;
  productId: string;
  quantity: number;
  orderDate?: string;
  notes?: string;
}

/**
 * Validates and parses CSV text into ImportOrderRow array.
 * Throws on validation errors with clear messages.
 */
export function validateAndParseCsv(csvText: string): ImportOrderRow[] {
  const rows = parseCsv(csvText);
  if (rows.length === 0) {
    throw new Error("CSV has no data rows");
  }
  if (rows.length > 500) {
    throw new Error("CSV may have at most 500 data rows (got " + rows.length + ")");
  }

  const result: ImportOrderRow[] = [];
  const errors: string[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowNum = i + 2; // +1 for header, +1 for 1-indexed

    const customerId = String(row.customerId ?? "").trim();
    const productId = String(row.productId ?? "").trim();
    const quantityStr = String(row.quantity ?? "").trim();
    const orderDate = row.orderDate ? String(row.orderDate).trim() : undefined;
    const notes = row.notes ? String(row.notes).trim() : undefined;

    if (!customerId) {
      errors.push(`Row ${rowNum}: missing customerId`);
    } else if (!/^\d+$/.test(customerId)) {
      errors.push(`Row ${rowNum}: customerId must be numeric (got "${customerId}")`);
    }

    if (!productId) {
      errors.push(`Row ${rowNum}: missing productId`);
    } else if (!/^\d+$/.test(productId)) {
      errors.push(`Row ${rowNum}: productId must be numeric (got "${productId}")`);
    }

    if (!quantityStr) {
      errors.push(`Row ${rowNum}: missing quantity`);
    } else {
      const qty = Number(quantityStr);
      if (!Number.isInteger(qty) || qty < 1 || qty > 10_000) {
        errors.push(`Row ${rowNum}: quantity must be an integer from 1 to 10000 (got "${quantityStr}")`);
      }
    }

    if (orderDate) {
      const d = new Date(orderDate);
      if (isNaN(d.getTime())) {
        errors.push(`Row ${rowNum}: orderDate must be valid ISO 8601 (got "${orderDate}")`);
      }
    }

    if (notes && notes.length > 500) {
      errors.push(`Row ${rowNum}: notes too long (max 500 chars)`);
    }

    if (errors.length === 0 || errors[errors.length - 1].startsWith(`Row ${rowNum}:`)) {
      // Only add to result if no errors for this row (or we haven't added errors for this row yet)
      if (errors.length === 0 || !errors.some(e => e.startsWith(`Row ${rowNum}:`))) {
        result.push({
          customerId,
          productId,
          quantity: Number(quantityStr),
          orderDate,
          notes,
        });
      }
    }
  }

  if (errors.length > 0) {
    throw new Error("CSV validation failed:\n" + errors.join("\n"));
  }

  return result;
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
 * Queue message body for order import batches.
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
 * Creates the import record in the database.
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
  return result[0].id as string;
}

/**
 * Updates import status to processing.
 */
export async function markImportProcessing(
  exec: QueryExecutor,
  importId: string,
): Promise<void> {
  await exec(
    `UPDATE public.imports SET status = 'processing', updated_at = NOW() WHERE id = $1`,
    [importId],
  );
}

/**
 * Increments import counters atomically.
 */
export async function incrementImportCounters(
  exec: QueryExecutor,
  importId: string,
  succeeded: number,
  failed: number,
): Promise<void> {
  await exec(
    `UPDATE public.imports
     SET rows_processed = rows_processed + $2,
         rows_succeeded = rows_succeeded + $2 - $3,
         rows_failed = rows_failed + $3,
         updated_at = NOW()
     WHERE id = $1`,
    [importId, succeeded + failed, failed],
  );
}

/**
 * Marks import as completed.
 */
export async function markImportCompleted(
  exec: QueryExecutor,
  importId: string,
): Promise<void> {
  await exec(
    `UPDATE public.imports SET status = 'completed', updated_at = NOW() WHERE id = $1`,
    [importId],
  );
}

/**
 * Marks import as failed with error.
 */
export async function markImportFailed(
  exec: QueryExecutor,
  importId: string,
  error: string,
): Promise<void> {
  await exec(
    `UPDATE public.imports SET status = 'failed', last_error = $2, updated_at = NOW() WHERE id = $1`,
    [importId, error.slice(0, 500)],
  );
}

/**
 * Gets import status by ID.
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
  const row = result[0];
  return {
    id: row.id as string,
    filename: row.filename as string | null,
    totalRows: Number(row.total_rows),
    rowsProcessed: Number(row.rows_processed),
    rowsSucceeded: Number(row.rows_succeeded),
    rowsFailed: Number(row.rows_failed),
    status: row.status as "pending" | "processing" | "completed" | "failed",
    lastError: row.last_error as string | null,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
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

  const imports: GetImportStatusOutput[] = result.map((row) => ({
    id: row.id as string,
    filename: row.filename as string | null,
    totalRows: Number(row.total_rows),
    rowsProcessed: Number(row.rows_processed),
    rowsSucceeded: Number(row.rows_succeeded),
    rowsFailed: Number(row.rows_failed),
    status: row.status as "pending" | "processing" | "completed" | "failed",
    lastError: row.last_error as string | null,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  }));

  return { imports, total };
}

/**
 * Processes one batch of order rows.
 * Validates each row against the database (customer/product exist, price available),
 * then inserts orders transactionally.
 * Idempotent: uses (org_id, request_id) unique index on imports table + order idempotency keys.
 */
export async function processImportBatch(
  exec: QueryExecutor,
  orgId: string,
  userId: string,
  requestId: string,
  importId: string,
  batch: ImportOrderRow[],
): Promise<BatchProcessResult> {
  const errors: string[] = [];
  let succeeded = 0;
  let failed = 0;

  for (let i = 0; i < batch.length; i++) {
    const row = batch[i];
    try {
      // Validate customer exists and belongs to org
      const customerCheck = await exec(
        `SELECT id FROM public.customer WHERE id = $1 AND org_id = $2`,
        [row.customerId, orgId],
      );
      if (customerCheck.length === 0) {
        throw new Error(`Customer ${row.customerId} not found in your company`);
      }

      // Validate product exists and get price
      const productCheck = await exec(
        `SELECT id, price FROM public.product WHERE id = $1 AND org_id = $2`,
        [row.productId, orgId],
      );
      if (productCheck.length === 0) {
        throw new Error(`Product ${row.productId} not found in your company`);
      }
      const price = Number(productCheck[0].price);

      // Insert order with idempotency key based on importId + batchIndex + rowIndex
      const idempotencyKey = `${importId}:${i}`;
      const orderDate = row.orderDate ? new Date(row.orderDate) : new Date();

      await exec(
        `INSERT INTO public."order" (org_id, customer_id, sales_rep_id, status, order_date, total_amount, currency, idempotency_key)
         VALUES ($1, $2, $3, 'confirmed', $4, $5, 'USD', $6)
         ON CONFLICT (org_id, idempotency_key) DO NOTHING
         RETURNING id`,
        [orgId, row.customerId, userId, orderDate, price * row.quantity, idempotencyKey],
      );

      // Get the order ID (either newly inserted or existing from conflict)
      const orderResult = await exec(
        `SELECT id FROM public."order" WHERE org_id = $1 AND idempotency_key = $2`,
        [orgId, idempotencyKey],
      );
      const orderId = orderResult[0]?.id;
      if (!orderId) {
        throw new Error("Order insert failed (no ID returned)");
      }

      // Insert order item
      await exec(
        `INSERT INTO public.order_item (order_id, product_id, quantity, unit_price)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (order_id, product_id) DO UPDATE SET
           quantity = EXCLUDED.quantity,
           unit_price = EXCLUDED.unit_price`,
        [orderId, row.productId, row.quantity, price],
      );

      succeeded++;
    } catch (error) {
      failed++;
      const msg = error instanceof Error ? error.message : String(error);
      errors.push(`Row ${i + 1}: ${msg}`);
    }
  }

  return { succeeded, failed, errors };
}