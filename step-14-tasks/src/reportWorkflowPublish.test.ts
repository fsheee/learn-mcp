import { describe, expect, it } from "vitest";
import type { TenantRunner } from "./db/forTenant";
import type { QueryExecutor } from "./db/query";
import { recordApprovalAndPublish } from "./reportWorkflowRunner";

const RUN_ID = "33333333-3333-4333-8333-333333333333";

interface FakeReportRow {
  org_id: string;
  id: string;
  status: string;
  approver_user_id: string | null;
  current_step: string;
  failed_step: string | null;
  error_reason: string | null;
  next_action: string | null;
  published_at: string | null;
}

function params() {
  return {
    orgId: "org_alpha",
    userId: "starter_alpha",
    requestId: "req-1",
    runId: RUN_ID,
    year: 2026,
    sourceMaxOrderId: "0",
  };
}

function createFakePublisher(row: FakeReportRow) {
  const runner: TenantRunner = async (ctx, callback) => {
    const query: QueryExecutor = async (sql, values = []) => {
      const text = sql.replace(/\s+/g, " ").trim();
      if (ctx.orgId !== row.org_id) return [];

      if (text.startsWith("SELECT status, approver_user_id")) {
        return [
          { status: row.status, approver_user_id: row.approver_user_id },
        ];
      }

      if (text.startsWith("UPDATE public.reports SET status = 'refused'")) {
        if (
          row.id !== values[1] ||
          row.status !== "approval_received"
        ) {
          return [];
        }
        row.status = "refused";
        row.current_step = "refused before publishing";
        row.failed_step = "publish authorization";
        row.error_reason = String(values[2]);
        row.next_action =
          "Ask a current company admin to review membership and start a new report if it is still needed.";
        return [];
      }

      if (text.startsWith("UPDATE public.reports SET status = 'published'")) {
        if (
          row.id !== values[1] ||
          row.status !== "approval_received" ||
          row.approver_user_id !== values[2]
        ) {
          return [];
        }
        row.status = "published";
        row.current_step = "published";
        row.failed_step = null;
        row.error_reason = null;
        row.next_action = null;
        row.published_at = "2026-12-17T00:00:00.000Z";
        return [{ id: row.id }];
      }

      if (text.startsWith("SELECT status FROM public.reports")) {
        return [{ status: row.status }];
      }

      throw new Error(`Unexpected fake query: ${text}`);
    };

    return callback({
      query,
      runInTransaction: async (run) =>
        run({
          query: async (text, values) => {
            const result = await query(text, values);
            return { rows: result, rowCount: result.length };
          },
        }),
    });
  };

  return runner;
}

function approvalReceivedRow(): FakeReportRow {
  return {
    org_id: "org_alpha",
    id: RUN_ID,
    status: "approval_received",
    approver_user_id: "manager_alpha",
    current_step: "approval received",
    failed_step: null,
    error_reason: null,
    next_action: null,
    published_at: null,
  };
}

function roleMap(roles: Record<string, string | null>) {
  return async (orgId: string, userId: string): Promise<string | null> => {
    const key = `${orgId}:${userId}`;
    return key in roles ? roles[key] : null;
  };
}

describe("publish step authorization", () => {
  it("refuses to publish when the approver was demoted after approving", async () => {
    const row = approvalReceivedRow();
    const runner = createFakePublisher(row);

    await recordApprovalAndPublish({} as never, params(), "manager_alpha", {
      runner,
      loadTenantTier: async () => "shared",
      loadMemberRole: roleMap({
        "org_alpha:starter_alpha": "member",
        // The role was admin when the approval was sent; it is a member now.
        "org_alpha:manager_alpha": "member",
      }),
    });

    expect(row.status).toBe("refused");
    expect(row.failed_step).toBe("publish authorization");
    expect(row.error_reason).toBe(
      "The approver is no longer an admin of this company.",
    );
    expect(row.published_at).toBeNull();
  });

  it("refuses to publish when the person who started the run was removed", async () => {
    const row = approvalReceivedRow();
    const runner = createFakePublisher(row);

    await recordApprovalAndPublish({} as never, params(), "manager_alpha", {
      runner,
      loadTenantTier: async () => "shared",
      loadMemberRole: roleMap({
        "org_alpha:starter_alpha": null,
        "org_alpha:manager_alpha": "admin",
      }),
    });

    expect(row.status).toBe("refused");
    expect(row.error_reason).toBe(
      "The person who started this report is no longer a member of this company.",
    );
    expect(row.published_at).toBeNull();
  });

  it("publishes when the starter is still a member and the approver is still an admin", async () => {
    const row = approvalReceivedRow();
    const runner = createFakePublisher(row);

    await recordApprovalAndPublish({} as never, params(), "manager_alpha", {
      runner,
      loadTenantTier: async () => "shared",
      loadMemberRole: roleMap({
        "org_alpha:starter_alpha": "member",
        "org_alpha:manager_alpha": "admin",
      }),
    });

    expect(row.status).toBe("published");
    expect(row.published_at).not.toBeNull();
  });

  it("leaves an already published report alone on a retry", async () => {
    const row = { ...approvalReceivedRow(), status: "published" };
    const runner = createFakePublisher(row);

    await recordApprovalAndPublish({} as never, params(), "manager_alpha", {
      runner,
      loadTenantTier: async () => "shared",
      loadMemberRole: roleMap({
        "org_alpha:starter_alpha": null,
        "org_alpha:manager_alpha": null,
      }),
    });

    expect(row.status).toBe("published");
    expect(row.published_at).toBeNull();
  });
});
