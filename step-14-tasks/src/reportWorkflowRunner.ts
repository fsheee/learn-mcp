import { NonRetryableError } from "cloudflare:workflows";
import type {
  WorkflowEvent,
  WorkflowStep,
  WorkflowStepContext,
} from "cloudflare:workers";
import { and, eq } from "drizzle-orm";
import { createDb } from "./db";
import { forTenant, type TenantRunner } from "./db/forTenant";
import { member } from "./db/schema";
import { initDb } from "./db/client";
import { readTenantTier } from "./db/tenantRegistry";
import { toCompanyRole, type TenantTier, type UserContext } from "./tenant";
import { reportApprovalEventSchema, salesReportParamsSchema } from "./salesReportContracts";
import { isCurrentMember } from "./tools/salesReports";
import { publishRefusalReason } from "./reportAuthorization";

const PAGE_SIZE = 250;
const APPROVAL_TIMEOUT = "24 hours";
const retrySettings = {
  retries: {
    limit: 3,
    delay: 2_000,
    backoff: "exponential" as const,
  },
  timeout: 120_000,
};

interface PageResult {
  nextAfterOrderId: string;
  hasMore: boolean;
  refused: boolean;
}

interface SnapshotOrder {
  order_id: string;
  customer_id: string;
  customer_name: string;
  ordered_at: string;
  total_amount: string;
  items: Array<{
    product_id: string;
    product_name: string;
    quantity: number;
    line_total: string;
  }>;
}

async function databaseContext(
  env: Env,
  orgId: string,
): Promise<Pick<UserContext, "orgId" | "tier">> {
  const tier: TenantTier = await readTenantTier(orgId);
  return { orgId, tier };
}

async function reportContext(
  env: Env,
  params: ReturnType<typeof salesReportParamsSchema.parse>,
  role: string,
): Promise<UserContext> {
  return {
    orgId: params.orgId,
    userId: params.userId,
    role: toCompanyRole(role),
    tier: (await readTenantTier(params.orgId)) as TenantTier,
    email: "",
    name: "",
    requestId: params.requestId,
  };
}

async function setReportState(
  env: Env,
  params: ReturnType<typeof salesReportParamsSchema.parse>,
  state: {
    status?: string;
    currentStep: string;
    currentPage?: number;
    failedStep?: string | null;
    errorReason?: string | null;
    nextAction?: string | null;
    summary?: Record<string, unknown> | null;
  },
): Promise<void> {
  const ctx = await databaseContext(env, params.orgId);
  const rows = await forTenant(ctx, ({ query }) =>
    query(
      `UPDATE public.reports
       SET status = COALESCE($3, status),
           current_step = $4,
           current_page = COALESCE($5, current_page),
           failed_step = $6,
           error_reason = $7,
           next_action = $8,
           summary = COALESCE($9::jsonb, summary),
           updated_at = NOW()
       WHERE org_id = $1 AND id = $2
       RETURNING id`,
      [
        params.orgId,
        params.runId,
        state.status ?? null,
        state.currentStep,
        state.currentPage ?? null,
        state.failedStep ?? null,
        state.errorReason ?? null,
        state.nextAction ?? null,
        state.summary === undefined ? null : JSON.stringify(state.summary),
      ],
    ),
  );
  if (rows.length !== 1) {
    throw new Error("The sales report record could not be updated.");
  }
}

async function refuseReport(
  env: Env,
  params: ReturnType<typeof salesReportParamsSchema.parse>,
  reason: string,
): Promise<void> {
  await setReportState(env, params, {
    status: "refused",
    currentStep: "refused before publishing",
    failedStep: "publish authorization",
    errorReason: reason,
    nextAction:
      "Ask a current company admin to review membership and start a new report if it is still needed.",
  });
}

async function readAndStorePage(
  env: Env,
  params: ReturnType<typeof salesReportParamsSchema.parse>,
  pageIndex: number,
  afterOrderId: string,
  attempt: number,
): Promise<PageResult> {
  const starterRole = await isCurrentMember(env, params.orgId, params.userId);
  if (starterRole === null) {
    await refuseReport(
      env,
      params,
      "The person who started this report is no longer a member of this company.",
    );
    return { nextAfterOrderId: afterOrderId, hasMore: false, refused: true };
  }

  if (
    String(env.REPORT_RETRY_TEST_MODE) === "on" &&
    pageIndex === 0 &&
    attempt === 1
  ) {
    throw new Error("Test-only failure before the first report page is stored.");
  }

  const ctx = await reportContext(env, params, starterRole);
  const from = `${params.year}-01-01T00:00:00.000Z`;
  const until = `${params.year + 1}-01-01T00:00:00.000Z`;

  return forTenant(ctx, async ({ query }) => {
    await query(
      `UPDATE public.reports
       SET status = 'processing',
           current_step = $3,
           current_page = $4,
           updated_at = NOW()
       WHERE org_id = $1 AND id = $2`,
      [params.orgId, params.runId, `process orders page ${pageIndex}`, pageIndex],
    );

    const orders = await query(
      `SELECT o.id::text AS order_id,
              o.customer_id::text AS customer_id,
              c.name AS customer_name,
              o.ordered_at::text AS ordered_at,
              o.total_amount::text AS total_amount,
              COALESCE(
                jsonb_agg(
                  jsonb_build_object(
                    'product_id', oi.product_id::text,
                    'product_name', p.name,
                    'quantity', oi.quantity,
                    'line_total', oi.line_total::text
                  )
                ) FILTER (WHERE oi.id IS NOT NULL),
                '[]'::jsonb
              ) AS items
       FROM public."order" AS o
       JOIN public.customer AS c
         ON c.org_id = o.org_id AND c.id = o.customer_id
       LEFT JOIN public.order_item AS oi
         ON oi.org_id = o.org_id AND oi.order_id = o.id
       LEFT JOIN public.product AS p
         ON p.org_id = oi.org_id AND p.id = oi.product_id
       WHERE o.org_id = $1
         AND o.id > $2::bigint
         AND o.id <= $3::bigint
         AND o.ordered_at >= $4::timestamptz
         AND o.ordered_at < $5::timestamptz
         AND o.status IN ('confirmed', 'shipped')
       GROUP BY o.id, o.customer_id, c.name, o.ordered_at, o.total_amount
       ORDER BY o.id
       LIMIT $6`,
      [
        params.orgId,
        afterOrderId,
        params.sourceMaxOrderId,
        from,
        until,
        PAGE_SIZE,
      ],
    );

    const snapshots: SnapshotOrder[] = orders.map((row) => ({
      order_id: String(row.order_id),
      customer_id: String(row.customer_id),
      customer_name: String(row.customer_name),
      ordered_at: String(row.ordered_at),
      total_amount: String(row.total_amount),
      items: Array.isArray(row.items)
        ? (row.items as SnapshotOrder["items"])
        : [],
    }));

    if (snapshots.length > 0) {
      await query(
        `INSERT INTO public.report_source_orders (
           org_id, report_id, order_id, page_index, customer_id,
           customer_name, ordered_at, total_amount, items
         )
         SELECT $1,
                $2,
                item.order_id,
                $4,
                item.customer_id,
                item.customer_name,
                item.ordered_at,
                item.total_amount,
                item.items
         FROM jsonb_to_recordset($3::jsonb) AS item(
           order_id BIGINT,
           customer_id BIGINT,
           customer_name TEXT,
           ordered_at TIMESTAMPTZ,
           total_amount NUMERIC(12, 2),
           items JSONB
         )
         ON CONFLICT (org_id, report_id, order_id) DO NOTHING`,
        [
          params.orgId,
          params.runId,
          JSON.stringify(snapshots),
          pageIndex,
        ],
      );
    }

    await query(
      `INSERT INTO public.report_page_totals (
         org_id, report_id, page_index, dimension, dimension_key,
         dimension_label, order_count, quantity, total_amount
       )
       SELECT $1, $2, $3, 'month',
              TO_CHAR(ordered_at AT TIME ZONE 'UTC', 'YYYY-MM'),
              TO_CHAR(ordered_at AT TIME ZONE 'UTC', 'YYYY-MM'),
              COUNT(*), 0, SUM(total_amount)
       FROM public.report_source_orders
       WHERE org_id = $1 AND report_id = $2 AND page_index = $3
       GROUP BY TO_CHAR(ordered_at AT TIME ZONE 'UTC', 'YYYY-MM')
       ON CONFLICT (org_id, report_id, page_index, dimension, dimension_key)
       DO UPDATE SET
         dimension_label = EXCLUDED.dimension_label,
         order_count = EXCLUDED.order_count,
         quantity = EXCLUDED.quantity,
         total_amount = EXCLUDED.total_amount`,
      [params.orgId, params.runId, pageIndex],
    );
    await query(
      `INSERT INTO public.report_page_totals (
         org_id, report_id, page_index, dimension, dimension_key,
         dimension_label, order_count, quantity, total_amount
       )
       SELECT $1, $2, $3, 'customer',
              customer_id::text,
              customer_name,
              COUNT(*), 0, SUM(total_amount)
       FROM public.report_source_orders
       WHERE org_id = $1 AND report_id = $2 AND page_index = $3
       GROUP BY customer_id, customer_name
       ON CONFLICT (org_id, report_id, page_index, dimension, dimension_key)
       DO UPDATE SET
         dimension_label = EXCLUDED.dimension_label,
         order_count = EXCLUDED.order_count,
         quantity = EXCLUDED.quantity,
         total_amount = EXCLUDED.total_amount`,
      [params.orgId, params.runId, pageIndex],
    );
    await query(
      `INSERT INTO public.report_page_totals (
         org_id, report_id, page_index, dimension, dimension_key,
         dimension_label, order_count, quantity, total_amount
       )
       SELECT $1, $2, $3, 'product',
              item.product_id,
              item.product_name,
              COUNT(DISTINCT source.order_id),
              SUM(item.quantity),
              SUM(item.line_total)
       FROM public.report_source_orders AS source
       CROSS JOIN LATERAL jsonb_to_recordset(source.items) AS item(
         product_id TEXT,
         product_name TEXT,
         quantity BIGINT,
         line_total NUMERIC
       )
       WHERE source.org_id = $1
         AND source.report_id = $2
         AND source.page_index = $3
       GROUP BY item.product_id, item.product_name
       ON CONFLICT (org_id, report_id, page_index, dimension, dimension_key)
       DO UPDATE SET
         dimension_label = EXCLUDED.dimension_label,
         order_count = EXCLUDED.order_count,
         quantity = EXCLUDED.quantity,
         total_amount = EXCLUDED.total_amount`,
      [params.orgId, params.runId, pageIndex],
    );

    const nextAfterOrderId =
      snapshots.at(-1)?.order_id ?? afterOrderId;
    return {
      nextAfterOrderId,
      hasMore: snapshots.length === PAGE_SIZE,
      refused: false,
    };
  });
}

async function saveFinalTotals(
  env: Env,
  params: ReturnType<typeof salesReportParamsSchema.parse>,
): Promise<boolean> {
  const starterRole = await isCurrentMember(env, params.orgId, params.userId);
  if (starterRole === null) {
    await refuseReport(
      env,
      params,
      "The person who started this report is no longer a member of this company.",
    );
    return false;
  }

  const ctx = await reportContext(env, params, starterRole);
  await forTenant(ctx, async ({ query }) => {
    for (const dimension of ["month", "product", "customer"] as const) {
      await query(
        `INSERT INTO public.report_totals (
           org_id, report_id, dimension, dimension_key, dimension_label,
           order_count, quantity, total_amount
         )
         SELECT org_id, report_id, dimension, dimension_key, dimension_label,
                SUM(order_count), SUM(quantity), SUM(total_amount)
         FROM public.report_page_totals
         WHERE org_id = $1 AND report_id = $2 AND dimension = $3
         GROUP BY org_id, report_id, dimension, dimension_key, dimension_label
         ON CONFLICT (org_id, report_id, dimension, dimension_key)
         DO UPDATE SET
           dimension_label = EXCLUDED.dimension_label,
           order_count = EXCLUDED.order_count,
           quantity = EXCLUDED.quantity,
           total_amount = EXCLUDED.total_amount`,
        [params.orgId, params.runId, dimension],
      );
    }

    const rows = await query(
      `SELECT COUNT(*)::int AS order_count,
              COALESCE(SUM(total_amount), 0)::numeric(18, 2)::text AS total_sales,
              COUNT(DISTINCT TO_CHAR(ordered_at AT TIME ZONE 'UTC', 'YYYY-MM'))::int
                AS months_with_sales
       FROM public.report_source_orders
       WHERE org_id = $1 AND report_id = $2`,
      [params.orgId, params.runId],
    );
    const summary = {
      orderCount: Number(rows[0]?.order_count ?? 0),
      totalSales: String(rows[0]?.total_sales ?? "0.00"),
      monthsWithSales: Number(rows[0]?.months_with_sales ?? 0),
    };
    const updated = await query(
      `UPDATE public.reports
       SET status = CASE
             WHEN status = 'processing' THEN 'awaiting_approval'
             ELSE status
           END,
           current_step = CASE
             WHEN status = 'processing' THEN 'awaiting manager approval'
             ELSE current_step
           END,
           summary = $3::jsonb,
           updated_at = NOW()
       WHERE org_id = $1
         AND id = $2
         AND status IN ('processing', 'awaiting_approval', 'approval_received')
       RETURNING id`,
      [params.orgId, params.runId, JSON.stringify(summary)],
    );
    if (updated.length !== 1) {
      throw new Error("The report could not be moved to approval.");
    }
  });
  return true;
}

export interface PublishDependencies {
  /** Runs tenant-scoped queries; tests pass an in-memory fake. */
  runner?: TenantRunner;
  /** Resolves the company's isolation tier; tests pass a fake. */
  loadTenantTier?: (orgId: string) => Promise<TenantTier>;
  /** Reads a user's current role in a company from the auth database. */
  loadMemberRole?: (orgId: string, userId: string) => Promise<string | null>;
}

function createMemberRoleLoader(
  env: Env,
): (orgId: string, userId: string) => Promise<string | null> {
  const db = createDb(env.AUTH_D1);
  return async (orgId, userId) => {
    const rows = await db
      .select({ role: member.role })
      .from(member)
      .where(
        and(
          eq(member.organizationId, orgId),
          eq(member.userId, userId),
        ),
      )
      .limit(1);
    return rows[0]?.role ?? null;
  };
}

export async function recordApprovalAndPublish(
  env: Env,
  params: ReturnType<typeof salesReportParamsSchema.parse>,
  approverUserId: string,
  dependencies: PublishDependencies = {},
): Promise<void> {
  const run = dependencies.runner ?? forTenant;
  const tenant = {
    orgId: params.orgId,
    tier: await (dependencies.loadTenantTier ?? readTenantTier)(params.orgId),
  };
  const storedReport = await run(tenant, ({ query }) =>
    query(
      `SELECT status, approver_user_id
       FROM public.reports
       WHERE org_id = $1 AND id = $2
       LIMIT 1`,
      [params.orgId, params.runId],
    ),
  );
  const report = storedReport[0];
  if (!report) throw new Error("The report record no longer exists.");
  if (
    report.status === "published" ||
    report.status === "refused" ||
    report.status === "failed" ||
    report.status === "expired"
  ) {
    return;
  }
  // Log the actual values for debugging
  console.error("recordApprovalAndPublish debug:", {
    expectedStatus: "approval_received",
    actualStatus: report.status,
    expectedApprover: approverUserId,
    actualApprover: report.approver_user_id,
    match: report.status === "approval_received" && report.approver_user_id === approverUserId,
  });
  if (
    report.status !== "approval_received" ||
    report.approver_user_id !== approverUserId
  ) {
    throw new NonRetryableError(
      "The approval event does not match the recorded approval for this report.",
    );
  }

  const loadMemberRole =
    dependencies.loadMemberRole ?? createMemberRoleLoader(env);
  const [starterRole, approverRole] = await Promise.all([
    loadMemberRole(params.orgId, params.userId),
    loadMemberRole(params.orgId, approverUserId),
  ]);
  const refusal = publishRefusalReason(starterRole, approverRole);
  if (refusal) {
    await run(tenant, ({ query }) =>
      query(
        `UPDATE public.reports
         SET status = 'refused',
             current_step = 'refused before publishing',
             failed_step = 'publish authorization',
             error_reason = $3,
             next_action = 'Ask a current company admin to review membership and start a new report if it is still needed.',
             updated_at = NOW()
         WHERE org_id = $1 AND id = $2 AND status = 'approval_received'`,
        [params.orgId, params.runId, refusal],
      ),
    );
    return;
  }

  const published = await run(tenant, ({ query }) =>
    query(
      `UPDATE public.reports
       SET status = 'published',
           current_step = 'published',
           failed_step = NULL,
           error_reason = NULL,
           next_action = NULL,
           published_at = COALESCE(published_at, NOW()),
           updated_at = NOW()
       WHERE org_id = $1
         AND id = $2
         AND status = 'approval_received'
         AND approver_user_id = $3
       RETURNING id`,
      [params.orgId, params.runId, approverUserId],
    ),
  );
  if (published.length === 0) {
    const current = await run(tenant, ({ query }) =>
      query(
        `SELECT status
         FROM public.reports
         WHERE org_id = $1 AND id = $2`,
        [params.orgId, params.runId],
      ),
    );
    if (current[0]?.status !== "published") {
      throw new Error("The report changed before it could be published.");
    }
  }
}

function publicFailureReason(stepName: string): string {
  return `The "${stepName}" step failed after its retries. Check the Cloudflare run details before starting a new report.`;
}

export async function runSalesReportWorkflow(
  env: Env,
  event: WorkflowEvent<unknown>,
  step: WorkflowStep,
): Promise<void> {
  initDb(env);
  const parsed = salesReportParamsSchema.safeParse(event.payload);
  if (!parsed.success || parsed.data.runId !== event.instanceId) {
    throw new NonRetryableError(
      "The workflow parameters do not match this report instance.",
    );
  }
  const params = parsed.data;
  let currentStep = "initialize report";
  // Tracked so the failure handler does not overwrite an approval timeout's
  // more specific "expired" status with a generic "failed".
  let expiryRecorded = false;

  try {
    const initialRole = await isCurrentMember(env, params.orgId, params.userId);
    if (initialRole === null) {
      await refuseReport(
        env,
        params,
        "The person who started this report is no longer a member of this company.",
      );
      return;
    }

    let afterOrderId = "0";
    let pageIndex = 0;
    while (true) {
      currentStep = `process orders page ${pageIndex}`;
      const page = await step.do<PageResult>(
        currentStep,
        retrySettings,
        async (stepContext: WorkflowStepContext) =>
          readAndStorePage(
            env,
            params,
            pageIndex,
            afterOrderId,
            stepContext.attempt,
          ),
      );
      if (page.refused) return;
      afterOrderId = page.nextAfterOrderId;
      if (!page.hasMore) break;
      pageIndex += 1;
    }

    currentStep = "save final report totals";
    const readyForApproval = await step.do<{ ready: boolean; runId: string }>(
      currentStep,
      retrySettings,
      async () => ({
        ready: await saveFinalTotals(env, params),
        runId: params.runId,
      }),
    );
    if (!readyForApproval.ready) return;

    currentStep = "wait for manager approval";
    let approvalEvent: { payload: { approverUserId: string } };
    try {
      await setReportState(env, params, {
        status: "awaiting_approval",
        currentStep: "awaiting manager approval",
      });
      approvalEvent = await step.waitForEvent<{ approverUserId: string }>(
        "wait for manager approval",
        { type: "report_approval", timeout: APPROVAL_TIMEOUT },
      );
    } catch (error) {
      await setReportState(env, params, {
        status: "expired",
        currentStep,
        failedStep: "wait for manager approval",
        errorReason:
          "The approval wait ended before an approval event was received. It may have timed out or the Workflow may have encountered an error.",
        nextAction:
          "Check the Cloudflare run details. If the approval timed out, start a new report and approve it within 24 hours.",
      });
      expiryRecorded = true;
      throw error;
    }

    const parsedApproval = reportApprovalEventSchema.safeParse(
      approvalEvent.payload,
    );
    if (!parsedApproval.success) {
      console.error("Approval event failed Zod validation:", {
        payload: approvalEvent.payload,
        issues: JSON.stringify(parsedApproval.error.issues),
      });
      throw new NonRetryableError("The approval event is invalid.");
    }

    if (String(env.REPORT_DEMOTION_TEST_MODE) === "on") {
      currentStep = "test pause before final authorization";
      await setReportState(env, params, {
        status: "approval_received",
        currentStep,
      });
      await step.sleep(currentStep, 60_000);
    }

    currentStep = "verify approval and publish report";
    await step.do(currentStep, retrySettings, async () => {
      await recordApprovalAndPublish(
        env,
        params,
        parsedApproval.data.approverUserId,
      );
      return { runId: params.runId };
    });
  } catch (error) {
    if (!expiryRecorded) {
      try {
        await setReportState(env, params, {
          status: "failed",
          currentStep,
          failedStep: currentStep,
          errorReason: publicFailureReason(currentStep),
          nextAction:
            "Review this run in Cloudflare. If the cause was temporary, start a new report; completed page data is protected against duplicate writes.",
        });
      } catch (recordError) {
        console.error("Could not record sales report failure", {
          name: recordError instanceof Error ? recordError.name : "UnknownError",
        });
        throw new Error(
          "The sales report failed and its failure status could not be saved.",
          { cause: error },
        );
      }
    }
    throw error;
  }
}
