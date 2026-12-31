import type { TenantDatabase, TenantRunner } from "../../src/db/forTenant";
import type { QueryExecutor } from "../../src/db/query";
import type { UserContext } from "../../src/tenant";

/**
 * A tiny in-memory stand-in for a tenant database.
 *
 * It is deliberately strict: a query it does not understand throws, so the
 * suite notices when a tool starts using SQL the fake has not modelled. The
 * WHERE-less branch emulates row-level security by returning only the current
 * company's rows, which lets the suite show that a query missing its tenant
 * filter is still blocked. The real database policies are proved separately by
 * `npm run test:tenant-isolation`.
 */

export interface FakeCompanyData {
  settings: Record<string, unknown> | null;
  orders: Array<Record<string, unknown>>;
  orderItems: Array<Record<string, unknown>>;
  customers: Array<Record<string, unknown>>;
  products: Array<Record<string, unknown>>;
  reports: Array<Record<string, unknown>>;
}

const emptyCompany = (): FakeCompanyData => ({
  settings: null,
  orders: [],
  orderItems: [],
  customers: [],
  products: [],
  reports: [],
});

export function createFakeTenantRunner(
  seed: Record<string, Partial<FakeCompanyData>> = {},
) {
  const data: Record<string, FakeCompanyData> = {};
  for (const [orgId, partial] of Object.entries(seed)) {
    data[orgId] = { ...emptyCompany(), ...partial };
  }

  const runner: TenantRunner = async (ctx, callback) => {
    const company = data[ctx.orgId];
    if (!company) {
      throw new Error(`No fake data for company ${ctx.orgId}`);
    }

    const query: QueryExecutor = async (sql, params = []) => {
      const text = sql.replace(/\s+/g, " ").trim();
      const orgId = ctx.orgId;

      if (text.includes("FROM public.company_settings")) {
        return company.settings ? [company.settings] : [];
      }

      if (text.includes("INSERT INTO public.company_settings")) {
        // Column order comes from the INSERT in companySettings.ts:
        // org, currency, fiscal month, threshold, monthly target, quarterly
        // target, product terms, sign-off steps, and the updating user.
        const row = {
          org_id: params[0],
          currency: params[1],
          fiscal_year_start_month: params[2],
          sales_threshold: params[3],
          sales_target_monthly: params[4],
          sales_target_quarterly: params[5],
          product_terms: params[6],
          sign_off_steps: params[7],
          updated_at: new Date(),
          updated_by: params[8],
        };
        company.settings = row;
        return [row];
      }

      if (
        text.includes('FROM public."order" o') &&
        text.includes("o.org_id = $1 AND o.id = $2")
      ) {
        return company.orders.filter(
          (order) =>
            order.org_id === params[0] && String(order.id) === String(params[1]),
        );
      }

      if (
        text.includes("FROM public.order_item oi") &&
        text.includes("oi.org_id = $1 AND oi.order_id = $2")
      ) {
        return company.orderItems.filter(
          (item) =>
            item.org_id === params[0] &&
            String(item.order_id) === String(params[1]),
        );
      }

      if (
        text.includes("FROM public.customer") &&
        text.includes("org_id = $1 AND id = $2")
      ) {
        return company.customers.filter(
          (customer) =>
            customer.org_id === params[0] &&
            String(customer.id) === String(params[1]),
        );
      }

      if (
        text.includes("FROM public.product") &&
        text.includes("org_id = $1") &&
        text.includes("= ANY")
      ) {
        const ids = (params[1] as unknown[]).map(String);
        return company.products.filter(
          (product) =>
            product.org_id === params[0] && ids.includes(String(product.id)),
        );
      }

      // RLS stand-in: even with no tenant filter, only this company's rows
      // come back. A real leak would need a policy bug, which the live matrix
      // checks against PostgreSQL itself.
      if (text.includes('FROM public."order"') && !text.includes("org_id")) {
        return company.orders;
      }

      if (
        text.includes('FROM public."order"') &&
        text.includes("MAX(id)") &&
        text.includes("org_id = $1")
      ) {
        const maxId =
          company.orders
            .map((order) => Number(order.id))
            .filter((n) => Number.isFinite(n))
            .reduce((a, b) => Math.max(a, b), 0) ?? 0;
        return [{ source_max_order_id: String(maxId) }];
      }

      if (
        text.includes("FROM public.reports") &&
        text.includes("org_id = $1 AND id = $2")
      ) {
        return company.reports
          .filter(
            (row) => row.org_id === params[0] && String(row.id) === String(params[1]),
          )
          // The real SQL selects `id::text AS run_id`; mirror that alias here.
          .map((row) => ({ ...row, run_id: String(row.id) }));
      }

      if (
        text.includes("FROM public.reports") &&
        text.includes("org_id = $1") &&
        text.includes("LIMIT 1")
      ) {
        return company.reports.filter((row) => row.org_id === params[0]);
      }

      if (text.includes("INSERT INTO public.reports")) {
        // Map INSERT columns to values, mixing $N params and SQL literals
        // (startSalesReport uses literals for status/current_step; test
        // seeds may add approver_user_id). ON CONFLICT (org_id, id) DO
        // NOTHING means a duplicate insert returns the existing row.
        const colsMatch = text.match(/INSERT INTO public.reports\s*\(([^)]+)\)/i);
        const valuesMatch = text.match(/VALUES\s*\(([^)]+)\)/i);
        if (!colsMatch || !valuesMatch) {
          throw new Error(`Cannot parse INSERT public.reports: ${text}`);
        }
        const cols = colsMatch[1].split(",").map((c) => c.trim());
        const rawValues = valuesMatch[1].split(",").map((v) => v.trim());
        if (cols.length !== rawValues.length) {
          throw new Error(`INSERT public.reports column/value mismatch: ${text}`);
        }
        const inserted: Record<string, unknown> = {};
        rawValues.forEach((raw, i) => {
          if (/^\$\d+$/.test(raw)) {
            inserted[cols[i]] = params[Number(raw.slice(1)) - 1];
          } else if (raw.toUpperCase() === "NULL") {
            inserted[cols[i]] = null;
          } else {
            inserted[cols[i]] = raw.replace(/^'|'$/g, "");
          }
        });
        const existing = company.reports.find(
          (row) =>
            row.org_id === inserted.org_id &&
            String(row.id) === String(inserted.id),
        );
        if (existing) return [existing];
        const full = {
          current_page: 0,
          failed_step: null,
          error_reason: null,
          next_action: null,
          summary: null,
          updated_at: new Date(),
          published_at: null,
          approver_user_id: null,
          ...inserted,
        };
        company.reports.push(full);
        return [full];
      }

      if (text.includes("UPDATE public.reports")) {
        const targetId = params[1];
        const targetOrg = params[0];
        const report = company.reports.find(
          (row) => row.org_id === targetOrg && String(row.id) === String(targetId),
        );
        if (!report) return [];

        // Extract the full SET clause (text between SET and WHERE, or SET and end)
        const setMatch = text.match(/SET\s+(.*?)(?:\s+WHERE|\s*$)/i);
        const setClause = setMatch ? setMatch[1].toLowerCase() : "";

        // Helper to test if a column is set to a specific literal
        const setsStatusTo = (val: string) =>
          new RegExp(`status\\s*=\\s*${val.replace("'", "\\'")}`, "i").test(setClause);
        const setsCurrentStepTo = (val: string) =>
          new RegExp(`current_step\\s*=\\s*${val.replace("'", "\\'")}`, "i").test(setClause);

        // 1. Reservation in approveSalesReport:
        //    SET status = 'approval_received', approver_user_id = $3,
        //        current_step = 'approval received', updated_at = NOW()
        //    WHERE status = 'awaiting_approval'
        if (setsStatusTo("'approval_received'") && setsCurrentStepTo("'approval received'")) {
          report.status = "approval_received";
          report.current_step = "approval received";
          report.approver_user_id = params[2] ?? report.approver_user_id;
          report.updated_at = new Date();
          return [report];
        }

        // 2. Publish in recordApprovalAndPublish:
        //    SET status = 'published', current_step = 'published',
        //        failed_step = NULL, error_reason = NULL, next_action = NULL,
        //        published_at = COALESCE(published_at, NOW()), updated_at = NOW()
        if (setsStatusTo("'published'") && setsCurrentStepTo("'published'")) {
          report.status = "published";
          report.current_step = "published";
          report.failed_step = null;
          report.error_reason = null;
          report.next_action = null;
          report.published_at = new Date();
          report.updated_at = new Date();
          return [report];
        }

        // 3. Refuse in recordApprovalAndPublish:
        //    SET status = 'refused', current_step = 'refused before publishing',
        //        failed_step = 'publish authorization', error_reason = $3,
        //        next_action = $4, updated_at = NOW()
        if (setsStatusTo("'refused'") && setsCurrentStepTo("'refused before publishing'")) {
          report.status = "refused";
          report.current_step = "refused before publishing";
          report.failed_step = "publish authorization";
          // error_reason and next_action are params[2] and params[3] in that query
          if (params[2] !== undefined) report.error_reason = params[2];
          if (params[3] !== undefined) report.next_action = params[3];
          report.updated_at = new Date();
          return [report];
        }

        // 4. Failure in startSalesReport (catch block):
        //    SET status = 'failed', current_step = 'start workflow',
        //        failed_step = 'start workflow', error_reason = ..., next_action = ..., updated_at = NOW()
        if (setsStatusTo("'failed'") && setsCurrentStepTo("'start workflow'")) {
          report.status = "failed";
          report.current_step = "start workflow";
          report.failed_step = "start workflow";
          if (params[2] !== undefined) report.error_reason = params[2];
          if (params[3] !== undefined) report.next_action = params[3];
          report.updated_at = new Date();
          return [report];
        }

        // 5. Expiry in runSalesReportWorkflow catch block:
        //    SET status = 'expired', current_step = 'wait for manager approval',
        //        failed_step = 'wait for manager approval', error_reason = ..., next_action = ..., updated_at = NOW()
        if (setsStatusTo("'expired'")) {
          report.status = "expired";
          if (params[2] !== undefined) report.current_step = params[2];
          if (params[3] !== undefined) report.failed_step = params[3];
          if (params[4] !== undefined) report.error_reason = params[4];
          if (params[5] !== undefined) report.next_action = params[5];
          report.updated_at = new Date();
          return [report];
        }

        // 6. setReportState generic:
        //    SET status = COALESCE($3, status), current_step = $4,
        //        current_page = COALESCE($5, current_page), failed_step = $6,
        //        error_reason = $7, next_action = $8, summary = COALESCE($9::jsonb, summary)
        if (/status\s*=\s*coalesce\(/i.test(setClause)) {
          if (params[2] !== undefined) report.status = params[2];
          if (params[3] !== undefined) report.current_step = params[3];
          if (params[4] !== undefined) report.current_page = params[4];
          if (params[5] !== undefined) report.failed_step = params[5];
          if (params[6] !== undefined) report.error_reason = params[6];
          if (params[7] !== undefined) report.next_action = params[7];
          if (params[8] !== undefined) report.summary = params[8];
          report.updated_at = new Date();
          return [report];
        }

        // 7. Approval delivery failure in approveSalesReport catch block:
        //    SET error_reason = '...', next_action = '...', updated_at = NOW()
        //    WHERE status = 'approval_received' AND approver_user_id = $3
        if (/error_reason\s*=\s*\$/.test(setClause) &&
            /next_action\s*=\s*\$/.test(setClause)) {
          // Only sets error_reason and next_action; status stays 'approval_received'
          if (params[2] !== undefined) report.error_reason = params[2];
          if (params[3] !== undefined) report.next_action = params[3];
          report.updated_at = new Date();
          return [report];
        }

        // 8. Cancellation in cancelReport:
        //    SET status = 'cancelled', current_step = 'cancelled', updated_at = NOW()
        if (setsStatusTo("'cancelled'") && setsCurrentStepTo("'cancelled'")) {
          report.status = "cancelled";
          report.current_step = "cancelled";
          report.updated_at = new Date();
          return [report];
        }

        // Unknown UPDATE pattern; fail so we notice in tests
        throw new Error(`Unhandled UPDATE public.reports: ${text}`);
      }

      throw new Error(`Unexpected fake query: ${text}`);
    };

    const db: TenantDatabase = {
      query,
      runInTransaction: async (run) =>
        run({
          query: async (text, params) => {
            const rows = await query(text, params);
            return { rows, rowCount: rows.length };
          },
        }),
    };

    return callback(db);
  };

  return { runner, data };
}

export interface FakeKv {
  store: Map<string, string>;
  kv: KVNamespace;
}

/** A KV namespace that keeps values in memory and honours the "json" type. */
export function createFakeKv(): FakeKv {
  const store = new Map<string, string>();

  const kv = {
    async get(key: string, type?: string) {
      const value = store.get(key);
      if (value === undefined) return null;
      return type === "json" ? JSON.parse(value) : value;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
  } as unknown as KVNamespace;

  return { store, kv };
}

/** A caller context for one company. */
export function context(
  orgId: string,
  userId: string,
  role: "member" | "admin" = "member",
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
