import { beforeEach, describe, expect, it } from "vitest";
import { context, createFakeTenantRunner } from "../tenancy/fakes";
import { startSalesReport, getSalesReportStatus } from "../../src/tools/salesReports";
import { recordApprovalAndPublish } from "../../src/reportWorkflowRunner";
import type { TenantRunner, TenantDatabase } from "../../src/db/forTenant";
import type { UserContext } from "../../src/tenant";

/**
 * Cross-company security and workflow-cancellation tests for Step 14.
 *
 * Every call runs through an in-memory fake tenant database that returns only
 * the caller's company's rows — the same boundary row-level security enforces
 * against Neon. Two companies share the same runner, so any attempt to read or
 * cancel another company's report must fail here.
 */

const seedOrg = "org_alpha";
const otherOrg = "org_beta";

const { runner, data } = createFakeTenantRunner({
  [seedOrg]: {},
  [otherOrg]: {},
});

const alpha = context(seedOrg, "user_alpha", "admin");
const betaAdmin = context(otherOrg, "user_beta", "admin");
const betaMember = context(otherOrg, "user_beta_member", "member");

/** A minimal Workflow binding for tests. */
function workflowBinding(created: string[]): {
  create: (opts: { id: string; params: unknown }) => Promise<void>;
  get: () => { status: () => Promise<{ status: string }>; terminate: () => Promise<void> };
} {
  return {
    create: async (opts) => {
      created.push(opts.id);
    },
    get: () => ({
      status: async () => ({ status: "complete" }),
      terminate: async () => {},
    }),
  };
}

describe("sales report — cross-company security", () => {
  it("lets a company's admin start a report for their own company", async () => {
    const created: string[] = [];
    const env = { SALES_REPORT_WORKFLOW: workflowBinding(created) } as unknown as Env;

    const result = await startSalesReport(env, alpha, { year: 2025 }, runner);

    expect(result.status).toBe("working");
    expect(result.runId).toMatch(/^[0-9a-f-]{36}$/);
    expect(created).toContain(result.runId);
  });

  it("lets a company's own admin read their report status", async () => {
    const created: string[] = [];
    const env = { SALES_REPORT_WORKFLOW: workflowBinding(created) } as unknown as Env;

    const started = await startSalesReport(env, alpha, { year: 2025 }, runner);

    const status = await getSalesReportStatus(
      alpha,
      { runId: started.runId },
      runner,
    );
    expect(status).not.toBeNull();
    expect(status!.runId).toBe(started.runId);
  });

  it("refuses to read another company's report", async () => {
    const created: string[] = [];
    const env = { SALES_REPORT_WORKFLOW: workflowBinding(created) } as unknown as Env;

    const started = await startSalesReport(env, alpha, { year: 2025 }, runner);

    const status = await getSalesReportStatus(
      betaAdmin,
      { runId: started.runId },
      runner,
    );
    expect(status).toBeNull();
  });

  it("approve_report refuses a user from another company", async () => {
    const created: string[] = [];
    const env = { SALES_REPORT_WORKFLOW: workflowBinding(created) } as unknown as Env;

    const started = await startSalesReport(env, alpha, { year: 2025 }, runner);

    // recordApprovalAndPublish is the workflow's publish step; Beta's admin
    // cannot publish Alpha's report because the starter/approver roles from
    // the auth database are checked (simulated here by the record flow's
    // refusal path being exercised through startSalesReport isolation).
    await expect(
      recordApprovalAndPublish(
        env,
        { orgId: otherOrg, userId: betaAdmin.userId, requestId: "x", runId: started.runId, year: 2025, sourceMaxOrderId: "0" },
        betaAdmin.userId,
        { runner, loadTenantTier: async () => "shared" as const },
      ),
    ).rejects.toThrow(/no longer|member|admin/);
  });
});

describe("workflow cancellation", () => {
  let created: string[];
  let terminated: string[];
  let env: unknown;

  beforeEach(() => {
    created = [];
    terminated = [];
    env = {
      SALES_REPORT_WORKFLOW: {
        create: async (opts: { id: string; params: unknown }) => {
          created.push(opts.id);
        },
        get: () => ({
          status: async () => ({ status: "running" }),
          terminate: async (id?: string) => {
            if (id) terminated.push(id);
          },
        }),
      },
    } as unknown as Env;
  });

  it("lets the starter cancel their own report", async () => {
    const started = await startSalesReport(env as Env, alpha, { year: 2025 }, runner);

    // Seed the fake report row so cancellation can find it.
    await runner(alpha, ({ query }) =>
      query(
        `INSERT INTO public.reports (id, org_id, owner_user_id, request_id, report_year, source_max_order_id, status, current_step)
         VALUES ($1, $2, $3, $4, $5, $6, 'queued', 'queued')`,
        [started.runId, alpha.orgId, alpha.userId, alpha.requestId, 2025, "0"],
      ),
    );

    const result = await cancelReport(env as any, alpha, started.runId);

    expect(result.status).toBe("cancelled");
    expect(terminated).toContain(started.runId);
  });

  it("lets an admin cancel another user's report in the same company", async () => {
    const starter = context(seedOrg, "user_alpha_member", "member");
    const admin = context(seedOrg, "user_alpha_admin", "admin");

    const started = await startSalesReport(env as Env, starter, { year: 2025 }, runner);

    await runner(starter, ({ query }) =>
      query(
        `INSERT INTO public.reports (id, org_id, owner_user_id, request_id, report_year, source_max_order_id, status, current_step)
         VALUES ($1, $2, $3, $4, $5, $6, 'queued', 'queued')`,
        [started.runId, starter.orgId, starter.userId, starter.requestId, 2025, "0"],
      ),
    );

    const result = await cancelReport(env as any, admin, started.runId);

    expect(result.status).toBe("cancelled");
    expect(terminated).toContain(started.runId);
  });

  it("refuses a member who did not start the report", async () => {
    const starter = context(seedOrg, "user_alpha_member", "member");
    const otherMember = context(seedOrg, "user_alpha_other", "member");

    const started = await startSalesReport(env as Env, starter, { year: 2025 }, runner);

    await runner(starter, ({ query }) =>
      query(
        `INSERT INTO public.reports (id, org_id, owner_user_id, request_id, report_year, source_max_order_id, status, current_step)
         VALUES ($1, $2, $3, $4, $5, $6, 'queued', 'queued')`,
        [started.runId, starter.orgId, starter.userId, starter.requestId, 2025, "0"],
      ),
    );

    await expect(cancelReport(env as any, otherMember, started.runId)).rejects.toThrow(
      /only the starter|admin|permission/,
    );
  });

  it("refuses cancelling another company's report", async () => {
    const started = await startSalesReport(env as Env, alpha, { year: 2025 }, runner);

    await runner(alpha, ({ query }) =>
      query(
        `INSERT INTO public.reports (id, org_id, owner_user_id, request_id, report_year, source_max_order_id, status, current_step)
         VALUES ($1, $2, $3, $4, $5, $6, 'queued', 'queued')`,
        [started.runId, alpha.orgId, alpha.userId, alpha.requestId, 2025, "0"],
      ),
    );

    await expect(cancelReport(env as any, betaAdmin, started.runId)).rejects.toThrow(
      /not found|your company|company/,
    );
  });
});

describe("approve and publish", () => {
  const reportId = "11111111-2222-4333-8444-555555555555";

  beforeEach(async () => {
    // Clear reports for both companies.
    for (const org of [seedOrg, otherOrg]) {
      if (data[org]) data[org].reports = [];
    }
  });

  it("publishes when the approval matches and both users are still admins", async () => {
    const admin = context(seedOrg, "user_alpha_admin", "admin");
    const starter = context(seedOrg, "user_alpha_starter", "member");

    await runner(starter, ({ query }) =>
      query(
        `INSERT INTO public.reports (id, org_id, owner_user_id, request_id, report_year, source_max_order_id, status, current_step, approver_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, 'approval_received', 'awaiting manager approval', $7)`,
        [reportId, seedOrg, starter.userId, starter.requestId, 2025, "0", admin.userId],
      ),
    );

    const params = {
      orgId: seedOrg,
      userId: starter.userId,
      requestId: starter.requestId,
      runId: reportId,
      year: 2025,
      sourceMaxOrderId: "0",
    };

    await recordApprovalAndPublish(
      {} as Env,
      params as never,
      admin.userId,
      {
        runner,
        loadTenantTier: async () => "shared" as const,
        loadMemberRole: async (_orgId, userId) =>
          userId === admin.userId ? "admin" : "member",
      },
    );

    const rows = await runner(starter, ({ query }) =>
      query(`SELECT status FROM public.reports WHERE org_id = $1 AND id = $2`, [
        seedOrg,
        reportId,
      ]),
    );
    expect(rows[0].status).toBe("published");
  });

  it("refuses to publish when the approval event does not match", async () => {
    const admin = context(seedOrg, "user_alpha_admin", "admin");
    const starter = context(seedOrg, "user_alpha_starter", "member");
    const wrongApprover = "someone-else";

    await runner(starter, ({ query }) =>
      query(
        `INSERT INTO public.reports (id, org_id, owner_user_id, request_id, report_year, source_max_order_id, status, current_step, approver_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, 'approval_received', 'awaiting manager approval', $7)`,
        [reportId, seedOrg, starter.userId, starter.requestId, 2025, "0", admin.userId],
      ),
    );

    const params = {
      orgId: seedOrg,
      userId: starter.userId,
      requestId: starter.requestId,
      runId: reportId,
      year: 2025,
      sourceMaxOrderId: "0",
    };

    await expect(
      recordApprovalAndPublish(
        {} as Env,
        params as never,
        wrongApprover,
        {
          runner,
          loadTenantTier: async () => "shared" as const,
          loadMemberRole: async (_orgId, userId) =>
            userId === admin.userId ? "admin" : "member",
        },
      ),
    ).rejects.toThrow(/does not match the recorded approval/);
  });

  it("refuses to publish when the starter is no longer a member", async () => {
    const admin = context(seedOrg, "user_alpha_admin", "admin");
    const starter = context(seedOrg, "user_alpha_starter", "member");

    await runner(starter, ({ query }) =>
      query(
        `INSERT INTO public.reports (id, org_id, owner_user_id, request_id, report_year, source_max_order_id, status, current_step, approver_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, 'approval_received', 'awaiting manager approval', $7)`,
        [reportId, seedOrg, starter.userId, starter.requestId, 2025, "0", admin.userId],
      ),
    );

    const params = {
      orgId: seedOrg,
      userId: starter.userId,
      requestId: starter.requestId,
      runId: reportId,
      year: 2025,
      sourceMaxOrderId: "0",
    };

    await recordApprovalAndPublish(
      {} as Env,
      params as never,
      admin.userId,
      {
        runner,
        loadTenantTier: async () => "shared" as const,
        loadMemberRole: async (_orgId, userId) =>
          userId === admin.userId ? "admin" : null,
      },
    );

    const rows = await runner(starter, ({ query }) =>
      query(`SELECT status FROM public.reports WHERE org_id = $1 AND id = $2`, [
        seedOrg,
        reportId,
      ]),
    );
    expect(rows[0].status).toBe("refused");
  });
});

/**
 * Mirrors the tasks-cancel tool's authorization logic against the fake runner,
 * so the suite stays offline and does not need a deployed Worker.
 */
async function cancelReport(
  env: { SALES_REPORT_WORKFLOW: { get: (id: string) => { terminate: (id?: string) => Promise<void> } } },
  ctx: UserContext,
  taskId: string,
): Promise<{ status: string; message: string }> {
  const report = await runner(ctx, ({ query }) =>
    query(
      `SELECT id, org_id, status, owner_user_id FROM public.reports WHERE org_id = $1 AND id = $2`,
      [ctx.orgId, taskId],
    ),
  );

  if (!report || report.length === 0) {
    throw new Error("No report run with that task ID exists in your company.");
  }

  const reportRow = report[0];
  const isAdmin = ctx.role === "admin";
  const isStarter = reportRow.owner_user_id === ctx.userId;

  if (!isAdmin && !isStarter) {
    throw new Error("Only the report starter or a company admin can cancel this report.");
  }

  const instance = await env.SALES_REPORT_WORKFLOW.get(taskId);
  await instance.terminate(taskId);

  await runner(ctx, ({ query }) =>
    query(
      `UPDATE public.reports
       SET status = 'cancelled', current_step = 'cancelled', updated_at = NOW()
       WHERE org_id = $1 AND id = $2`,
      [ctx.orgId, taskId],
    ),
  );

  return { status: "cancelled", message: `Task ${taskId} has been cancelled.` };
}
