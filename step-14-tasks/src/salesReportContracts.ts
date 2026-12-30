import { z } from "zod";
import type { TenantEnvelope } from "./tenant";

export const salesReportStatusSchema = z.enum([
  "queued",
  "processing",
  "awaiting_approval",
  "approval_received",
  "published",
  "refused",
  "failed",
  "expired",
  "cancelled",
]);

export const startSalesReportInputSchema = z
  .object({
    year: z.union([z.number().int(), z.string().regex(/^\d{4}$/).transform(Number)])
      .pipe(z.number().int().min(2000).max(2100)),
  })
  .strict();

// Task output schema - returns task handle (Workflow instance ID) immediately
export const startSalesReportTaskOutputSchema = z
  .object({
    taskId: z.string().uuid(),
    runId: z.string().uuid(),
    year: z.number().int(),
    status: z.enum(["queued", "working", "input_required", "completed", "failed", "cancelled"]),
    message: z.string(),
    // For input_required tasks, includes elicitation info
    needsConfirmation: z.boolean().default(false),
    estimatedYears: z.union([z.number(), z.string()]).transform(val => Math.floor(Number(val))).pipe(z.number().int().nonnegative()).default(0),
  })
  .strict();

// Backward-compatible alias for single-call pattern
export const startSalesReportOutputSchema = startSalesReportTaskOutputSchema;

export const getSalesReportStatusInputSchema = z
  .object({
    runId: z.string().uuid(),
  })
  .strict();

export const reportSummarySchema = z
  .object({
    orderCount: z.number().int().nonnegative(),
    totalSales: z.string().regex(/^\d+(?:\.\d{2})$/),
    monthsWithSales: z.number().int().min(0).max(12),
  })
  .strict();

export const getSalesReportStatusOutputSchema = z
  .object({
    runId: z.string().uuid(),
    year: z.number().int(),
    status: salesReportStatusSchema,
    currentStep: z.string(),
    currentPage: z.number().int().nonnegative(),
    failedStep: z.string().nullable(),
    errorReason: z.string().nullable(),
    nextAction: z.string().nullable(),
    summary: reportSummarySchema.nullable(),
    needsConfirmation: z.boolean().default(false),
    estimatedYears: z.number().int().nonnegative().default(0),
  })
  .strict();

export const approveSalesReportInputSchema = getSalesReportStatusInputSchema;

export const approveSalesReportOutputSchema = z
  .object({
    runId: z.string().uuid(),
    status: z.literal("approval_sent"),
    message: z.string(),
  })
  .strict();

export const salesReportParamsSchema = z
  .object({
    orgId: z.string().min(1),
    userId: z.string().min(1),
    requestId: z.string().min(1),
    runId: z.string().uuid(),
    year: z.number().int().min(2000).max(2100),
    sourceMaxOrderId: z.string().regex(/^\d+$/),
  })
  .strict();

export const reportApprovalEventSchema = z
  .object({
    approverUserId: z.string().min(1),
  })
  .strict();

export type SalesReportParams = z.infer<typeof salesReportParamsSchema> &
  TenantEnvelope;
export type ReportSummary = z.infer<typeof reportSummarySchema>;
export type SalesReportStatus = z.infer<typeof salesReportStatusSchema>;
