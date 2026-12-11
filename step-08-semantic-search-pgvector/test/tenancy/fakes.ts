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
  policyPassages: Array<Record<string, unknown>>;
}

const emptyCompany = (): FakeCompanyData => ({
  settings: null,
  orders: [],
  orderItems: [],
  customers: [],
  products: [],
  policyPassages: [],
});

/** Reads the `[0.1,0.2,…]` form the tools send for a pgvector parameter. */
function parseVectorParameter(value: unknown): number[] | null {
  if (typeof value !== "string" || !value.startsWith("[") || !value.endsWith("]")) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) &&
      parsed.every((component) => typeof component === "number")
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function cosineDistance(left: number[], right: number[]): number {
  let dot = 0;
  let leftSquared = 0;
  let rightSquared = 0;
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const leftValue = left[index] ?? 0;
    const rightValue = right[index] ?? 0;
    dot += leftValue * rightValue;
    leftSquared += leftValue * leftValue;
    rightSquared += rightValue * rightValue;
  }
  if (leftSquared === 0 || rightSquared === 0) return 1;
  return 1 - dot / (Math.sqrt(leftSquared) * Math.sqrt(rightSquared));
}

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
        const row = {
          org_id: params[0],
          currency: params[1],
          fiscal_year_start_month: params[2],
          sales_threshold: params[3],
          updated_at: new Date(),
          updated_by: params[4],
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

      if (text.includes("FROM public.policy_passages")) {
        const queryVector = parseVectorParameter(params[0]);
        const requestedOrg = String(params[1] ?? "");
        if (!queryVector) {
          throw new Error(
            "The fake policy search expected a serialized query vector.",
          );
        }
        // RLS stand-in: a search sees rows only when it names the company the
        // transaction was opened for, so a query cannot widen its own scope.
        if (requestedOrg !== orgId) return [];
        return company.policyPassages
          .filter((passage) => passage.org_id === orgId)
          .map((passage) => {
            const embedding = passage.embedding;
            if (
              !Array.isArray(embedding) ||
              !embedding.every((component) => typeof component === "number")
            ) {
              throw new Error("A fake policy passage is missing its embedding.");
            }
            return {
              document: passage.document,
              path: passage.path,
              line: passage.line,
              content: passage.content,
              distance: String(cosineDistance(queryVector, embedding)),
            };
          })
          .sort((left, right) => Number(left.distance) - Number(right.distance))
          .slice(0, 3);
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
