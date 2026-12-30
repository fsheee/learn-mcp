import { createDb } from "../db";
import { forTenant, type TenantRunner } from "../db/forTenant";
import { and, eq } from "drizzle-orm";
import { member } from "../db/schema";
import { tenantEnvelope, type UserContext } from "../tenant";
import {
  approveSalesReportInputSchema,
  getSalesReportStatusInputSchema,
  getSalesReportStatusOutputSchema,
  reportSummarySchema,
  startSalesReportInputSchema,
  startSalesReportTaskOutputSchema,
  type ReportSummary,
} from "../salesReportContracts";

type ReportEnvironment = Pick<
  Env,
  "AUTH_D1" | "SALES_REPORT_WORKFLOW" | "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE"
> &
  {
    DATABASE_URL?: string;
    ENTERPRISE_DATABASE_URL?: string;
  };

export class SalesReportPermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SalesReportPermissionError";
  }
}

export function publishedReportSummary(
  status: unknown,
  summaryValue: unknown,
): ReportSummary | null {
  if (status !== "published" || summaryValue === null || summaryValue === undefined) {
    return null;
  }
  const parsed =
    typeof summaryValue === "string" ? JSON.parse(summaryValue) : summaryValue;
  return reportSummarySchema.parse(parsed);
}

export async function startSalesReport(
  env: ReportEnvironment,
  ctx: UserContext,
  input: unknown,
  run: TenantRunner = forTenant,
): Promise<{ runId: string; year: number; taskId: string; status: string; needsConfirmation: boolean; estimatedYears: number }> {
  const { year } = startSalesReportInputSchema.parse(input);
  const maxRows = await run(ctx, ({ query }) =>
    query(
      `SELECT COALESCE(MAX(id), 0)::text AS source_max_order_id
       FROM public."order"
       WHERE org_id = $1 AND ordered_at <= NOW()`,
      [ctx.orgId],
    ),
  );
  const sourceMaxOrderId = String(maxRows[0]?.source_max_order_id ?? "0");
  if (!/^\d+$/.test(sourceMaxOrderId)) {
    throw new Error("The database returned an invalid order ID boundary.");
  }

  const runId = crypto.randomUUID();
  // Whole years of order volume, so the value stays an integer for the task output.
  const estimatedYears = Math.floor(parseInt(sourceMaxOrderId) / 1000);
  const needsConfirmation = estimatedYears > 1;

  await run(ctx, ({ query }) =>
    query(
      `INSERT INTO public.reports (
         id, org_id, owner_user_id, request_id, report_year,
         source_max_order_id, status, current_step
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'queued', 'queued')
       ON CONFLICT (org_id, id) DO NOTHING`,
      [runId, ctx.orgId, ctx.userId, ctx.requestId, year, sourceMaxOrderId],
    ),
  );

  try {
    await env.SALES_REPORT_WORKFLOW.create({
      id: runId,
      params: {
        ...tenantEnvelope(ctx),
        runId,
        year,
        sourceMaxOrderId,
      },
    });
  } catch (error) {
    try {
      await forTenant(ctx, ({ query }) =>
        query(
          `UPDATE public.reports
           SET status = 'failed',
               current_step = 'start workflow',
               failed_step = 'start workflow',
               error_reason = 'The report workflow could not be queued.',
               next_action = 'Check the Cloudflare Workflow binding, then start a new report.',
               updated_at = NOW()
           WHERE org_id = $1 AND id = $2 AND status = 'queued'`,
          [ctx.orgId, runId],
        ),
      );
    } catch (recordError) {
      console.error("Could not report workflow creation failure", {
        name: recordError instanceof Error ? recordError.name : "UnknownError",
      });
    }
    throw error;
  }

  const status = needsConfirmation ? "input_required" : "working";
  return { runId, year, taskId: runId, status, needsConfirmation, estimatedYears };
}

export async function getSalesReportStatus(
  ctx: UserContext,
  input: unknown,
  run: TenantRunner = forTenant,
) {
  const { runId } = getSalesReportStatusInputSchema.parse(input);
  const rows = await run(ctx, ({ query }) =>
    query(
      `SELECT id::text AS run_id,
              report_year,
              status,
              current_step,
              current_page,
              failed_step,
              error_reason,
              next_action,
              summary,
              source_max_order_id
       FROM public.reports
       WHERE org_id = $1 AND id = $2
       LIMIT 1`,
      [ctx.orgId, runId],
    ),
  );
  const row = rows[0];
  if (!row) return null;

  const sourceMaxOrderId = String(row.source_max_order_id ?? "0");
  const estimatedYears = parseInt(sourceMaxOrderId) / 1000;
  const needsConfirmation = estimatedYears > 1;

  const summaryValue =
    row.summary === null || row.summary === undefined
      ? null
      : typeof row.summary === "string"
        ? JSON.parse(row.summary)
        : row.summary;
  const summary = publishedReportSummary(row.status, summaryValue);

  return {
    runId: String(row.run_id),
    year: Number(row.report_year),
    status: row.status,
    currentStep: String(row.current_step),
    currentPage: Number(row.current_page),
    failedStep: row.failed_step === null ? null : String(row.failed_step),
    errorReason: row.error_reason === null ? null : String(row.error_reason),
    nextAction: row.next_action === null ? null : String(row.next_action),
    summary,
    needsConfirmation,
    estimatedYears: Math.floor(estimatedYears),
  };
}

export async function approveSalesReport(
  env: ReportEnvironment,
  ctx: UserContext,
  input: unknown,
  run: TenantRunner = forTenant,
): Promise<{ runId: string; alreadySent: boolean }> {
  const { runId } = approveSalesReportInputSchema.parse(input);
  if (ctx.role !== "admin") {
    throw new SalesReportPermissionError(
      "Only a current admin of this company may approve a report.",
    );
  }

  const reservation = await run(ctx, async ({ query }) => {
    const rows = await query(
      `SELECT status, approver_user_id
       FROM public.reports
       WHERE org_id = $1 AND id = $2
       LIMIT 1`,
      [ctx.orgId, runId],
    );
    const report = rows[0];
    if (!report) return "not_found" as const;
    if (report.status === "published") {
      return "already_sent" as const;
    }
    if (
      report.status === "approval_received" &&
      report.approver_user_id === ctx.userId
    ) {
      return "reserved" as const;
    }
    if (report.status !== "awaiting_approval") return "not_waiting" as const;

    const updated = await query(
      `UPDATE public.reports
       SET status = 'approval_received',
           approver_user_id = $3,
           current_step = 'approval received',
           updated_at = NOW()
       WHERE org_id = $1 AND id = $2 AND status = 'awaiting_approval'
       RETURNING id`,
      [ctx.orgId, runId, ctx.userId],
    );
    return updated.length === 1 ? ("reserved" as const) : ("not_waiting" as const);
  });

  if (reservation === "not_found") {
    throw new Error("No report run with that ID exists in your company.");
  }
  if (reservation === "not_waiting") {
    throw new Error("This report is not waiting for approval.");
  }
  if (reservation === "already_sent") {
    return { runId, alreadySent: true };
  }

  try {
    const instance = await env.SALES_REPORT_WORKFLOW.get(runId);
    await instance.sendEvent({
      type: "report_approval",
      payload: { approverUserId: ctx.userId },
    });
  } catch (error) {
    try {
      await run(ctx, ({ query }) =>
        query(
          `UPDATE public.reports
           SET error_reason = 'Approval event delivery did not confirm.',
               next_action = 'Check the run status. If it is still waiting for approval, an admin can retry approve_report.',
               updated_at = NOW()
           WHERE org_id = $1
             AND id = $2
             AND status = 'approval_received'
             AND approver_user_id = $3`,
          [ctx.orgId, runId, ctx.userId],
        ),
      );
    } catch (recordError) {
      console.error("Could not record approval delivery failure", {
        name: recordError instanceof Error ? recordError.name : "UnknownError",
      });
    }
    throw error;
  }

  return { runId, alreadySent: false };
}

export async function isCurrentMember(
  env: Pick<Env, "AUTH_D1">,
  orgId: string,
  userId: string,
): Promise<string | null> {
  const db = createDb(env.AUTH_D1);
  const rows = await db
    .select({ role: member.role })
    .from(member)
    .where(and(eq(member.organizationId, orgId), eq(member.userId, userId)))
    .limit(1);
  return rows[0]?.role ?? null;
}