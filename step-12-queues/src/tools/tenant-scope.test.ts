import { describe, expect, it } from "vitest";
import type { QueryExecutor } from "../db/query";
import {
  answerBusinessQuestion,
  answerBusinessQuestionSchema,
  compareDesigns,
} from "./businessQuestions";
import {
  getCustomer,
  getCustomerSchema,
  getOrder,
  getOrderSchema,
  listCustomers,
  listCustomersSchema,
  listOrders,
  listOrdersSchema,
  listProducts,
  listProductsSchema,
} from "./sales";

const tenantId = "company-alpha";
const hasExplicitTenantFilter = (query: string) =>
  /\bWHERE\b[\s\S]*\borg_id\s*=\s*\$1\b/i.test(query);

describe("business query tenant filters", () => {
  it("keeps every read-tool query explicitly scoped, even though RLS also applies", async () => {
    const calls: Array<{ query: string; params: unknown[] }> = [];
    const sql: QueryExecutor = async (query, params = []) => {
      calls.push({ query, params });
      return [];
    };

    await listCustomers(sql, tenantId, listCustomersSchema.parse({}));
    await getCustomer(sql, tenantId, getCustomerSchema.parse({ customerId: "1" }));
    await listProducts(sql, tenantId, listProductsSchema.parse({}));
    await listOrders(sql, tenantId, listOrdersSchema.parse({}));
    await getOrder(sql, tenantId, getOrderSchema.parse({ orderId: "1" }));

    const questions = [
      "monthly_revenue",
      "top_customers_by_revenue",
      "top_products_by_units",
      "revenue_by_category",
      "orders_by_status",
      "average_order_value",
      "customer_tier_breakdown",
      "sales_rep_performance",
      "monthly_order_count",
      "product_price_history",
    ] as const;
    for (const question of questions) {
      await answerBusinessQuestion(
        sql,
        tenantId,
        answerBusinessQuestionSchema.parse({ question }),
      );
    }

    for (const question of [
      "monthly_revenue",
      "top_customers_by_revenue",
      "top_products_by_units",
    ] as const) {
      await compareDesigns(sql, tenantId, { question });
    }

    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(({ query, params }) =>
      hasExplicitTenantFilter(query) && params[0] === tenantId,
    )).toBe(true);
  });

  it("detects an unscoped query that RLS alone would not flag", () => {
    expect(hasExplicitTenantFilter(
      "SELECT id FROM public.customer WHERE org_id = $1",
    )).toBe(true);
    expect(hasExplicitTenantFilter(
      "SELECT id FROM public.customer WHERE tier = $1",
    )).toBe(false);
  });
});
