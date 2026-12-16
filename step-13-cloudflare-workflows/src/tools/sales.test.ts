import { describe, expect, it } from "vitest";
import type {
  QueryExecutor,
  TransactionClient,
  TransactionRunner,
} from "../db/query";
import {
  createOrder,
  createOrderSchema,
  decodeOrderCursor,
  encodeOrderCursor,
  listOrders,
  listOrdersSchema,
  OrderValidationError,
} from "./sales";
import { getSalesSummary, getSalesSummarySchema } from "./businessQuestions";

const fromDate = "2026-11-01T00:00:00.000Z";
const toDate = "2026-11-30T23:59:59.999Z";
const orderDate = "2026-11-15 12:00:00+00";

function orderRow(id: string): Record<string, unknown> {
  return {
    id,
    customer_id: "31",
    customer_name: "Acme Supply",
    status: "confirmed",
    order_date: orderDate,
    cursor_ordered_at: orderDate,
    sales_rep: "Sam Lee",
    total_amount: "25.00",
    item_count: 1,
  };
}

describe("listOrders", () => {
  it("filters by customer, product and date, and returns a stable next cursor", async () => {
    const calls: Array<{ query: string; params: unknown[] }> = [];
    const sql: QueryExecutor = async (query, params = []) => {
      calls.push({ query, params });
      if (query.includes("COUNT(*)")) return [{ total: "2" }];
      return [orderRow("42"), orderRow("41")];
    };

    const input = listOrdersSchema.parse({
      limit: 1,
      customerId: "31",
      productId: "88",
      fromDate,
      toDate,
    });
    const page = await listOrders(sql, "org-1", input);

    expect(page.orders).toHaveLength(1);
    expect(page.total).toBe(2);
    expect(decodeOrderCursor(page.nextCursor ?? "")).toEqual({
      orderedAt: orderDate,
      id: "42",
    });
    expect(calls[0].query).toContain("o.customer_id = $2::bigint");
    expect(calls[0].query).toContain("filter_item.product_id = $3::bigint");
    expect(calls[0].params).toEqual(["org-1", "31", "88", fromDate, toDate]);

    await listOrders(sql, "org-1", { ...input, cursor: page.nextCursor ?? undefined });

    expect(calls[3].query).toContain("(o.ordered_at, o.id) < ($6::timestamptz, $7::bigint)");
    expect(calls[3].query).toContain("ORDER BY o.ordered_at DESC, o.id DESC");
    expect(calls[3].params).toEqual([
      "org-1",
      "31",
      "88",
      fromDate,
      toDate,
      orderDate,
      "42",
      2,
    ]);
  });

  it("rejects malformed cursors before querying the database", async () => {
    let queryCount = 0;
    const sql: QueryExecutor = async () => {
      queryCount++;
      return [];
    };

    await expect(
      listOrders(sql, "org-1", { cursor: "not-a-cursor" }),
    ).rejects.toThrow("Invalid order cursor");
    expect(queryCount).toBe(0);
  });

  it("rejects a date range whose start is after its end", () => {
    expect(
      listOrdersSchema.safeParse({ fromDate: toDate, toDate: fromDate }).success,
    ).toBe(false);
  });

  it("round-trips an opaque cursor", () => {
    const cursor = { orderedAt: orderDate, id: "42" };
    expect(decodeOrderCursor(encodeOrderCursor(cursor))).toEqual(cursor);
  });
});

describe("getSalesSummary", () => {
  it("reuses monthly revenue queries with a bound on returned rows", async () => {
    const calls: Array<{ query: string; params: unknown[] }> = [];
    const sql: QueryExecutor = async (query, params = []) => {
      calls.push({ query, params });
      return [{ month: "2026-11-01", revenue: "25.00" }];
    };

    const input = getSalesSummarySchema.parse({
      groupBy: "month",
      limit: 2,
      fromDate,
    });
    const summary = await getSalesSummary(sql, "org-1", input);

    expect(summary.groupBy).toBe("month");
    expect(summary.question).toBe("monthly_revenue");
    expect(summary.rows).toEqual([{ month: "2026-11-01", revenue: "25.00" }]);
    expect(calls[0].query).toContain("DATE_TRUNC('month'");
    expect(calls[0].query).toContain("LIMIT $3");
    expect(calls[0].params).toEqual(["org-1", fromDate, 2]);
  });

  it("maps product and customer summaries to their existing grouped queries", async () => {
    const queries: string[] = [];
    const sql: QueryExecutor = async (query) => {
      queries.push(query);
      return [];
    };

    await getSalesSummary(sql, "org-1", { groupBy: "product" });
    await getSalesSummary(sql, "org-1", { groupBy: "customer" });

    expect(queries[0]).toContain("GROUP BY p.org_id");
    expect(queries[1]).toContain("GROUP BY c.org_id");
  });

  it("rejects a summary date range whose start is after its end", () => {
    expect(
      getSalesSummarySchema.safeParse({
        groupBy: "customer",
        fromDate: toDate,
        toDate: fromDate,
      }).success,
    ).toBe(false);
  });
});

describe("createOrder", () => {
  const input = {
    customerId: "31",
    items: [
      { productId: "88", quantity: 2 },
      { productId: "89", quantity: 1 },
    ],
  };

  it("rejects tenant IDs, duplicate products, and invalid quantities", () => {
    expect(createOrderSchema.safeParse({ ...input, orgId: "other-company" }).success).toBe(false);
    expect(createOrderSchema.safeParse({
      customerId: "31",
      items: [
        { productId: "88", quantity: 1 },
        { productId: "88", quantity: 2 },
      ],
    }).success).toBe(false);
    expect(createOrderSchema.safeParse({
      customerId: "31",
      items: [{ productId: "88", quantity: 0 }],
    }).success).toBe(false);
  });

  it("uses verified tenant context and snapshots database prices in one transaction", async () => {
    const calls: Array<{ query: string; params: unknown[] }> = [];
    let transactionCount = 0;
    const client: TransactionClient = {
      query: async (query, params = []) => {
        calls.push({ query, params });
        if (query.includes("FROM public.customer")) return { rows: [{ id: "31" }], rowCount: 1 };
        if (query.includes("FROM public.app_user")) return { rows: [{ id: "user-7" }], rowCount: 1 };
        if (query.includes("FROM public.product")) {
          return {
            rows: [
              { id: "88", unit_price: "12.50", is_active: true },
              { id: "89", unit_price: "0.99", is_active: true },
            ],
            rowCount: 2,
          };
        }
        if (query.includes('INSERT INTO public."order"')) {
          return {
            rows: [{ id: "700", ordered_at: orderDate }],
            rowCount: 1,
          };
        }
        if (query.includes("INSERT INTO public.order_item")) {
          return { rows: [], rowCount: 1 };
        }
        throw new Error(`Unexpected query: ${query}`);
      },
    };
    const runInTransaction: TransactionRunner = async (callback) => {
      transactionCount++;
      return callback(client);
    };

    const order = await createOrder(runInTransaction, "org-verified", "user-7", input);

    expect(transactionCount).toBe(1);
    expect(order).toEqual({
      id: "700",
      customerId: "31",
      totalAmount: "25.99",
      currency: "USD",
      orderedAt: orderDate,
      itemCount: 2,
    });
    expect(calls[0].params).toEqual(["org-verified", "31"]);
    expect(calls[1].params).toEqual(["org-verified", "user-7"]);
    expect(calls[2].params).toEqual(["org-verified", ["88", "89"]]);
    expect(calls[3].params).toEqual(["org-verified", "31", "user-7", "25.99", null]);
    expect(calls[4].params).toEqual(["org-verified", "700", "88", 2, "12.50"]);
    expect(calls[5].params).toEqual(["org-verified", "700", "89", 1, "0.99"]);
    expect(calls.slice(0, 3).every(({ query }) => query.includes("org_id = $1"))).toBe(true);
  });

  it("rejects missing products before inserting an order", async () => {
    const queries: string[] = [];
    const client: TransactionClient = {
      query: async (query) => {
        queries.push(query);
        if (query.includes("FROM public.customer")) return { rows: [{ id: "31" }], rowCount: 1 };
        if (query.includes("FROM public.app_user")) return { rows: [{ id: "user-7" }], rowCount: 1 };
        if (query.includes("FROM public.product")) {
          return {
            rows: [{ id: "88", unit_price: "12.50", is_active: true }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 1 };
      },
    };
    const runInTransaction: TransactionRunner = (callback) => callback(client);

    await expect(
      createOrder(runInTransaction, "org-verified", "user-7", input),
    ).rejects.toMatchObject({
      name: "OrderValidationError",
      code: "products_unavailable",
    } satisfies Partial<OrderValidationError>);
    expect(queries.some((query) => query.includes('INSERT INTO public."order"'))).toBe(false);
  });

  it("returns the first order when a draft is submitted again", async () => {
    const queries: string[] = [];
    const client: TransactionClient = {
      query: async (query) => {
        queries.push(query);
        if (query.includes("o.idempotency_key = $2")) {
          return {
            rows: [
              {
                id: "700",
                customer_id: "31",
                total_amount: "25.99",
                currency: "USD",
                ordered_at: orderDate,
                item_count: 2,
              },
            ],
            rowCount: 1,
          };
        }
        throw new Error(`Unexpected query: ${query}`);
      },
    };
    const runInTransaction: TransactionRunner = (callback) => callback(client);

    const order = await createOrder(
      runInTransaction,
      "org-verified",
      "user-7",
      input,
      { idempotencyKey: "draft-123" },
    );

    expect(order).toEqual({
      id: "700",
      customerId: "31",
      totalAmount: "25.99",
      currency: "USD",
      orderedAt: orderDate,
      itemCount: 2,
      duplicate: true,
    });
    expect(queries.some((query) => query.includes('INSERT INTO public."order"'))).toBe(false);
    expect(queries[0]).toContain("o.idempotency_key = $2");
  });

  it("returns the winner's order when two submits race on one key", async () => {
    let finds = 0;
    const queries: string[] = [];
    const client: TransactionClient = {
      query: async (query) => {
        queries.push(query);
        if (query.includes("o.idempotency_key = $2")) {
          finds++;
          // The first attempt sees no order; by the time the insert reports no
          // row, the other attempt has committed, so the second read finds it.
          return finds === 1
            ? { rows: [], rowCount: 0 }
            : {
                rows: [
                  {
                    id: "700",
                    customer_id: "31",
                    total_amount: "25.99",
                    currency: "USD",
                    ordered_at: orderDate,
                    item_count: 2,
                  },
                ],
                rowCount: 1,
              };
        }
        if (query.includes("FROM public.customer")) return { rows: [{ id: "31" }], rowCount: 1 };
        if (query.includes("FROM public.app_user")) return { rows: [{ id: "user-7" }], rowCount: 1 };
        if (query.includes("FROM public.product")) {
          return {
            rows: [
              { id: "88", unit_price: "12.50", is_active: true },
              { id: "89", unit_price: "0.99", is_active: true },
            ],
            rowCount: 2,
          };
        }
        if (query.includes('INSERT INTO public."order"')) {
          return { rows: [], rowCount: 0 };
        }
        throw new Error(`Unexpected query: ${query}`);
      },
    };
    const runInTransaction: TransactionRunner = (callback) => callback(client);

    const order = await createOrder(
      runInTransaction,
      "org-verified",
      "user-7",
      input,
      { idempotencyKey: "draft-123" },
    );

    expect(order.duplicate).toBe(true);
    expect(order.id).toBe("700");
    expect(queries.some((query) => query.includes("INSERT INTO public.order_item"))).toBe(false);
  });
});
