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
        const row = {
          id: params[0],
          org_id: params[1],
          owner_user_id: params[2],
          request_id: params[3],
          report_year: params[4],
          source_max_order_id: params[5],
          status: params[6],
          current_step: params[7],
          current_page: 0,
          failed_step: null,
          error_reason: null,
          next_action: null,
          summary: null,
          updated_at: new Date(),
          published_at: null,
          approver_user_id: null,
        };
        company.reports.push(row);
        return [row];
      }

      if (text.includes("UPDATE public.reports")) {
        // SET clause updates pass params[0]=org_id, params[1]=id.
        const targetId = params[1];
        const targetOrg = params[0];
        const report = company.reports.find(
          (row) => row.org_id === targetOrg && String(row.id) === String(targetId),
        );
        if (!report) return [];
        // setReportState passes: org_id=$1, id=$2, status=$3, current_step=$4,
        // current_page=$5, failed_step=$6, error_reason=$7, next_action=$8,
        // summary=$9. Other report updates keep params[0]=org_id, params[1]=id
        // and only touch status/error_reason, which we mirror when present.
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
