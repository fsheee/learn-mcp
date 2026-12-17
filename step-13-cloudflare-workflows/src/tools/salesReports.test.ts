import { describe, expect, it } from "vitest";
import type { TenantRunner } from "../db/forTenant";
import type { QueryExecutor } from "../db/query";
import type { UserContext } from "../tenant";
import {
  approveSalesReport,
  getSalesReportStatus,
  publishedReportSummary,
  SalesReportPermissionError,
} from "./salesReports";

const RUN_ALPHA = "22222222-2222-4222-8222-222222222222";
const RUN_BETA = "11111111-1111-4111-8111-111111111111";

interface FakeReportRow {
  org_id: string;
  id: string;
  report_year: number;
  status: string;
  current_step: string;
  current_page: number;
  failed_step: string | null;
  error_reason: string | null;
  next_action: string | null;
  summary: Record<string, unknown> | null;
  approver_user_id: string | null;
}

function context(
  orgId: string,
  userId: string,
  role: "member" | "admin",
): UserContext {
  return {
    orgId,
    userId,
    role,
    tier: "shared",
    email: `${userId}@example.com`,
    name: userId,
    requestId: `test-${userId}`,
  };
}

/**
 * An in-memory reports table with the same tenant boundary as RLS: every query
 * only sees the rows of the company passed in through the tenant runner.
 */
function createFakeReports(rows: FakeReportRow[]) {
  const sentEvents: Array<{ runId: string; type: string; payload: unknown }> =
    [];

  const runner: TenantRunner = async (ctx, callback) => {
    const query: QueryExecutor = async (sql, params = []) => {
      const text = sql.replace(/\s+/g, " ").trim();
      const own = rows.filter((row) => row.org_id === ctx.orgId);

      if (text.startsWith("SELECT id::text AS run_id")) {
        return own
          .filter((row) => row.id === params[1])
          .map((row) => ({
            run_id: row.id,
            report_year: row.report_year,
            status: row.status,
            current_step: row.current_step,
            current_page: row.current_page,
            failed_step: row.failed_step,
            error_reason: row.error_reason,
            next_action: row.next_action,
            summary: row.summary,
          }));
      }

      if (text.startsWith("SELECT status, approver_user_id")) {
        return own
          .filter((row) => row.id === params[1])
          .map((row) => ({
            status: row.status,
            approver_user_id: row.approver_user_id,
          }));
      }

      if (
        text.startsWith("UPDATE public.reports SET status = 'approval_received'")
      ) {
        const row = own.find(
          (candidate) =>
            candidate.id === params[1] &&
            candidate.status === "awaiting_approval",
        );
        if (!row) return [];
        row.status = "approval_received";
        row.approver_user_id = String(params[2]);
        row.current_step = "approval received";
        return [{ id: row.id }];
      }

      if (text.startsWith("UPDATE public.reports SET error_reason")) {
        const row = own.find(
          (candidate) =>
            candidate.id === params[1] &&
            candidate.status === "approval_received" &&
            candidate.approver_user_id === params[2],
        );
        if (!row) return [];
        row.error_reason = "Approval event delivery did not confirm.";
        return [];
      }

      throw new Error(`Unexpected fake query: ${text}`);
    };

    return callback({
      query,
      runInTransaction: async (run) =>
        run({
          query: async (text, params) => {
            const result = await query(text, params);
            return { rows: result, rowCount: result.length };
          },
        }),
    });
  };

  const workflow = {
    async get(runId: string) {
      return {
        async sendEvent(event: { type: string; payload: unknown }) {
          if (!rows.some((row) => row.id === runId)) {
            throw new Error("Workflow instance not found");
          }
          sentEvents.push({ runId, type: event.type, payload: event.payload });
        },
      };
    },
  };

  const env = {
    SALES_REPORT_WORKFLOW: workflow,
  } as unknown as Parameters<typeof approveSalesReport>[0];

  return { runner, env, rows, sentEvents };
}

function reportRow(overrides: Partial<FakeReportRow> = {}): FakeReportRow {
  return {
    org_id: "org_alpha",
    id: RUN_ALPHA,
    report_year: 2026,
    status: "awaiting_approval",
    current_step: "awaiting manager approval",
    current_page: 0,
    failed_step: null,
    error_reason: null,
    next_action: null,
    summary: { orderCount: 12, totalSales: "150.00", monthsWithSales: 3 },
    approver_user_id: null,
    ...overrides,
  };
}

describe("published report summaries", () => {
  it("does not expose a report summary before publication", () => {
    expect(
      publishedReportSummary("awaiting_approval", {
        orderCount: 12,
        totalSales: "150.00",
        monthsWithSales: 3,
      }),
    ).toBeNull();
  });

  it("returns the summary after publication", () => {
    expect(
      publishedReportSummary("published", {
        orderCount: 12,
        totalSales: "150.00",
        monthsWithSales: 3,
      }),
    ).toEqual({
      orderCount: 12,
      totalSales: "150.00",
      monthsWithSales: 3,
    });
  });
});

describe("get_report_status tenant isolation", () => {
  it("does not return another company's run for a guessed run ID", async () => {
    const { runner } = createFakeReports([
      reportRow({ org_id: "org_beta", id: RUN_BETA, status: "published" }),
    ]);
    const alphaAdmin = context("org_alpha", "admin_alpha", "admin");

    const status = await getSalesReportStatus(
      alphaAdmin,
      { runId: RUN_BETA },
      runner,
    );

    expect(status).toBeNull();
  });

  it("returns the caller's own run and hides totals until publication", async () => {
    const row = reportRow();
    const { runner } = createFakeReports([row]);
    const alphaMember = context("org_alpha", "member_alpha", "member");

    const waiting = await getSalesReportStatus(
      alphaMember,
      { runId: RUN_ALPHA },
      runner,
    );
    expect(waiting?.runId).toBe(RUN_ALPHA);
    expect(waiting?.status).toBe("awaiting_approval");
    expect(waiting?.summary).toBeNull();

    row.status = "published";
    const published = await getSalesReportStatus(
      alphaMember,
      { runId: RUN_ALPHA },
      runner,
    );
    expect(published?.summary).toEqual({
      orderCount: 12,
      totalSales: "150.00",
      monthsWithSales: 3,
    });
  });
});

describe("approve_report authorization", () => {
  it("refuses a member who is not a current admin", async () => {
    const { runner, env, rows, sentEvents } = createFakeReports([reportRow()]);
    const alphaMember = context("org_alpha", "member_alpha", "member");

    await expect(
      approveSalesReport(env, alphaMember, { runId: RUN_ALPHA }, runner),
    ).rejects.toBeInstanceOf(SalesReportPermissionError);

    expect(rows[0]?.status).toBe("awaiting_approval");
    expect(sentEvents).toHaveLength(0);
  });

  it("refuses another company's run even for an admin", async () => {
    const { runner, env, sentEvents } = createFakeReports([
      reportRow({ org_id: "org_beta", id: RUN_BETA }),
    ]);
    const alphaAdmin = context("org_alpha", "admin_alpha", "admin");

    await expect(
      approveSalesReport(env, alphaAdmin, { runId: RUN_BETA }, runner),
    ).rejects.toThrow("No report run with that ID exists in your company.");
    expect(sentEvents).toHaveLength(0);
  });

  it("records the approval and sends one event, then treats a published run as already sent", async () => {
    const row = reportRow();
    const { runner, env, sentEvents } = createFakeReports([row]);
    const alphaAdmin = context("org_alpha", "admin_alpha", "admin");

    const first = await approveSalesReport(
      env,
      alphaAdmin,
      { runId: RUN_ALPHA },
      runner,
    );
    expect(first).toEqual({ runId: RUN_ALPHA, alreadySent: false });
    expect(row.status).toBe("approval_received");
    expect(row.approver_user_id).toBe("admin_alpha");
    expect(sentEvents).toEqual([
      {
        runId: RUN_ALPHA,
        type: "report_approval",
        payload: { approverUserId: "admin_alpha" },
      },
    ]);

    row.status = "published";
    const repeated = await approveSalesReport(
      env,
      alphaAdmin,
      { runId: RUN_ALPHA },
      runner,
    );
    expect(repeated).toEqual({ runId: RUN_ALPHA, alreadySent: true });
    expect(sentEvents).toHaveLength(1);
  });
});
