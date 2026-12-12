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
}

const emptyCompany = (): FakeCompanyData => ({
  settings: null,
  orders: [],
  orderItems: [],
  customers: [],
  products: [],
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
