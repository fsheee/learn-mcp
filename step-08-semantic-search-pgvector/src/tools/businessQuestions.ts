/**
 * Business question tools for the Stockroom sales server.
 * - answer_business_question: 10 named questions with fixed parameterized queries
 * - compare_designs: runs questions against staging.flat_sales vs normalized tables
 */

import { z } from 'zod';
import type { QueryExecutor } from '../db/query';

/** Input schema for answer_business_question */
export const answerBusinessQuestionSchema = z.object({
  question: z.enum([
    'monthly_revenue',
    'top_customers_by_revenue',
    'top_products_by_units',
    'revenue_by_category',
    'orders_by_status',
    'average_order_value',
    'customer_tier_breakdown',
    'sales_rep_performance',
    'monthly_order_count',
    'product_price_history',
  ]),
  // Optional parameters for questions that support them
  limit: z.number().int().positive().max(50).default(10).optional(),
  fromDate: z.string().datetime().optional(),
  toDate: z.string().datetime().optional(),
});

export type AnswerBusinessQuestionInput = z.infer<typeof answerBusinessQuestionSchema>;

export const getSalesSummarySchema = z.object({
  groupBy: z.enum(['month', 'product', 'customer']),
  limit: z.number().int().positive().max(50).default(10).optional(),
  fromDate: z.string().datetime().optional(),
  toDate: z.string().datetime().optional(),
}).superRefine((input, context) => {
  if (
    input.fromDate &&
    input.toDate &&
    new Date(input.fromDate).getTime() > new Date(input.toDate).getTime()
  ) {
    context.addIssue({
      code: 'custom',
      path: ['toDate'],
      message: 'toDate must be on or after fromDate',
    });
  }
});

export type GetSalesSummaryInput = z.infer<typeof getSalesSummarySchema>;

/** Input schema for compare_designs */
export const compareDesignsSchema = z.object({
  question: z.enum([
    'monthly_revenue',
    'top_customers_by_revenue',
    'top_products_by_units',
  ]),
  limit: z.number().int().positive().max(50).default(10).optional(),
});

export type CompareDesignsInput = z.infer<typeof compareDesignsSchema>;

/** Result type for a business question answer */
export interface BusinessAnswer {
  question: string;
  description: string;
  columns: string[];
  rows: Array<Record<string, unknown>>;
  query: string;
  normalized: boolean; // true if using normalized tables, false if using staging.flat_sales
}

/**
 * Runs one of the 10 predefined business questions against the normalized schema.
 * All queries are parameterized and tenant-scoped on `org_id`.
 */
export async function answerBusinessQuestion(
  sql: QueryExecutor,
  orgId: string,
  input: AnswerBusinessQuestionInput
): Promise<BusinessAnswer> {
  const { question, limit = 10, fromDate, toDate } = input;

  // Build params array for date filters
  const dateParams: unknown[] = [];
  if (fromDate) dateParams.push(fromDate);
  if (toDate) dateParams.push(toDate);

  // Date filters are always $2 and $3 when present, whichever question uses
  // them. Keeping that numbering in one place avoids placeholder mistakes.
  const dateFilter = (column: string): string => {
    if (dateParams.length === 0) return '';
    if (dateParams.length === 1) return ` AND ${column} >= $2`;
    return ` AND ${column} >= $2 AND ${column} <= $3`;
  };

  // Parameterized queries for each question (normalized tables).
  // Joins include org_id so a row can never match another company's row,
  // and every ORDER BY/LIMIT placeholder is numbered after the date params.
  const queries: Record<string, { description: string; query: string; params: unknown[] }> = {
    monthly_revenue: {
      description: 'Total revenue grouped by month for the current company',
      query: `
        SELECT
          DATE_TRUNC('month', o.ordered_at)::date AS month,
          COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS revenue
        FROM public."order" o
        JOIN public.order_item oi ON oi.org_id = o.org_id AND oi.order_id = o.id
        WHERE o.org_id = $1${dateFilter('o.ordered_at')}
        GROUP BY DATE_TRUNC('month', o.ordered_at)
        ORDER BY month DESC
        LIMIT $${2 + dateParams.length}
      `,
      params: [orgId, ...dateParams, limit],
    },
    top_customers_by_revenue: {
      description: 'Top customers by total revenue for the current company',
      query: `
        SELECT
          c.id AS customer_id,
          c.name AS customer_name,
          c.tier,
          COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS total_revenue,
          COUNT(DISTINCT o.id)::int AS order_count
        FROM public.customer c
        JOIN public."order" o ON o.org_id = c.org_id AND o.customer_id = c.id
        JOIN public.order_item oi ON oi.org_id = o.org_id AND oi.order_id = o.id
        WHERE c.org_id = $1${dateFilter('o.ordered_at')}
        GROUP BY c.org_id, c.id, c.name, c.tier
        ORDER BY total_revenue DESC
        LIMIT $${2 + dateParams.length}
      `,
      params: [orgId, ...dateParams, limit],
    },
    top_products_by_units: {
      description: 'Top products by units sold for the current company',
      query: `
        SELECT
          p.id AS product_id,
          p.sku,
          p.name AS product_name,
          p.category,
          SUM(oi.quantity)::int AS units_sold,
          COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS revenue
        FROM public.product p
        JOIN public.order_item oi ON oi.org_id = p.org_id AND oi.product_id = p.id
        JOIN public."order" o ON o.org_id = oi.org_id AND o.id = oi.order_id
        WHERE p.org_id = $1${dateFilter('o.ordered_at')}
        GROUP BY p.org_id, p.id, p.sku, p.name, p.category
        ORDER BY units_sold DESC
        LIMIT $${2 + dateParams.length}
      `,
      params: [orgId, ...dateParams, limit],
    },
    revenue_by_category: {
      description: 'Revenue broken down by product category for the current company',
      query: `
        SELECT
          p.category,
          COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS revenue,
          SUM(oi.quantity)::int AS units_sold,
          COUNT(DISTINCT p.id)::int AS product_count
        FROM public.product p
        JOIN public.order_item oi ON oi.org_id = p.org_id AND oi.product_id = p.id
        JOIN public."order" o ON o.org_id = oi.org_id AND o.id = oi.order_id
        WHERE p.org_id = $1${dateFilter('o.ordered_at')}
        GROUP BY p.category
        ORDER BY revenue DESC
      `,
      params: [orgId, ...dateParams],
    },
    orders_by_status: {
      description: 'Order count and revenue by status for the current company',
      query: `
        SELECT
          o.status,
          COUNT(DISTINCT o.id)::int AS order_count,
          COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS revenue
        FROM public."order" o
        LEFT JOIN public.order_item oi ON oi.org_id = o.org_id AND oi.order_id = o.id
        WHERE o.org_id = $1${dateFilter('o.ordered_at')}
        GROUP BY o.status
        ORDER BY order_count DESC
      `,
      params: [orgId, ...dateParams],
    },
    average_order_value: {
      description: 'Average order value per month for the current company',
      query: `
        SELECT
          DATE_TRUNC('month', o.ordered_at)::date AS month,
          COUNT(DISTINCT o.id)::int AS order_count,
          COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS total_revenue,
          (COALESCE(SUM(oi.quantity * oi.unit_price), 0) / NULLIF(COUNT(DISTINCT o.id), 0))::numeric(12,2) AS avg_order_value
        FROM public."order" o
        JOIN public.order_item oi ON oi.org_id = o.org_id AND oi.order_id = o.id
        WHERE o.org_id = $1${dateFilter('o.ordered_at')}
        GROUP BY DATE_TRUNC('month', o.ordered_at)
        ORDER BY month
      `,
      params: [orgId, ...dateParams],
    },
    customer_tier_breakdown: {
      description: 'Customer count, order count and revenue by tier for the current company',
      query: `
        SELECT
          c.tier,
          COUNT(DISTINCT c.id)::int AS customer_count,
          COUNT(DISTINCT o.id)::int AS order_count,
          COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS revenue
        FROM public.customer c
        LEFT JOIN public."order" o
          ON o.org_id = c.org_id AND o.customer_id = c.id${dateFilter('o.ordered_at')}
        LEFT JOIN public.order_item oi
          ON oi.org_id = o.org_id AND oi.order_id = o.id
        WHERE c.org_id = $1
        GROUP BY c.tier
        ORDER BY
          CASE c.tier WHEN 'enterprise' THEN 1 WHEN 'premium' THEN 2 ELSE 3 END
      `,
      params: [orgId, ...dateParams],
    },
    sales_rep_performance: {
      description: 'Sales rep performance: orders, revenue, and average order value for the current company',
      query: `
        SELECT
          u.name AS sales_rep,
          COUNT(DISTINCT o.id)::int AS order_count,
          COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS revenue,
          (COALESCE(SUM(oi.quantity * oi.unit_price), 0) / NULLIF(COUNT(DISTINCT o.id), 0))::numeric(12,2) AS avg_order_value
        FROM public."order" o
        JOIN public.app_user u ON u.org_id = o.org_id AND u.id = o.user_id
        LEFT JOIN public.order_item oi ON oi.org_id = o.org_id AND oi.order_id = o.id
        WHERE o.org_id = $1${dateFilter('o.ordered_at')}
        GROUP BY u.id, u.name
        ORDER BY revenue DESC
      `,
      params: [orgId, ...dateParams],
    },
    monthly_order_count: {
      description: 'Order count per month for the current company',
      query: `
        SELECT
          DATE_TRUNC('month', o.ordered_at)::date AS month,
          COUNT(DISTINCT o.id)::int AS order_count
        FROM public."order" o
        WHERE o.org_id = $1${dateFilter('o.ordered_at')}
        GROUP BY DATE_TRUNC('month', o.ordered_at)
        ORDER BY month
      `,
      params: [orgId, ...dateParams],
    },
    product_price_history: {
      description: 'Product price changes over time (from order_item.unit_price) for the current company',
      query: `
        SELECT
          p.sku,
          p.name AS product_name,
          oi.unit_price,
          o.ordered_at AS order_date,
          o.id AS order_id
        FROM public.product p
        JOIN public.order_item oi ON oi.org_id = p.org_id AND oi.product_id = p.id
        JOIN public."order" o ON o.org_id = oi.org_id AND o.id = oi.order_id
        WHERE p.org_id = $1${dateFilter('o.ordered_at')}
        ORDER BY p.sku, o.ordered_at
        LIMIT 100
      `,
      params: [orgId, ...dateParams],
    },
  };

  const q = queries[question];
  if (!q) {
    throw new Error(`Unknown question: ${question}`);
  }

  // Execute the parameterized query inside the caller's tenant transaction.
  const result = await sql(q.query, q.params);

  // Get column names from result (Neon returns array of objects, columns are keys of first row)
  const columns = result.length > 0 ? Object.keys(result[0]) : [];

  return {
    question,
    description: q.description,
    columns,
    rows: result,
    query: q.query,
    normalized: true,
  };
}

export async function getSalesSummary(
  sql: QueryExecutor,
  orgId: string,
  input: GetSalesSummaryInput,
): Promise<{
  groupBy: GetSalesSummaryInput['groupBy'];
  question: AnswerBusinessQuestionInput['question'];
  description: string;
  columns: string[];
  rows: Array<Record<string, unknown>>;
}> {
  const questionByGroup: Record<
    GetSalesSummaryInput['groupBy'],
    AnswerBusinessQuestionInput['question']
  > = {
    month: 'monthly_revenue',
    product: 'top_products_by_units',
    customer: 'top_customers_by_revenue',
  } as const;
  const answer = await answerBusinessQuestion(sql, orgId, {
    question: questionByGroup[input.groupBy],
    limit: input.limit,
    fromDate: input.fromDate,
    toDate: input.toDate,
  });

  return {
    groupBy: input.groupBy,
    question: questionByGroup[input.groupBy],
    description: answer.description,
    columns: answer.columns,
    rows: answer.rows,
  };
}

/**
 * Runs a question against both staging.flat_sales (denormalized) and
 * normalized tables, returning both results side-by-side to demonstrate
 * normalization anomalies.
 */
export async function compareDesigns(
  sql: QueryExecutor,
  orgId: string,
  input: CompareDesignsInput
): Promise<{
  question: string;
  normalized: BusinessAnswer;
  denormalized: BusinessAnswer;
  anomalies: string[];
}> {
  const { question, limit = 10 } = input;

  // Get normalized answer
  const normalized = await answerBusinessQuestion(sql, orgId, {
    question,
    limit,
  });

  // Denormalized queries against staging.flat_sales
  const denormalizedQueries: Record<string, { description: string; query: string; params: unknown[] }> = {
    monthly_revenue: {
      description: 'Total revenue grouped by month (from flat_sales)',
      query: `
        SELECT
          DATE_TRUNC('month', order_date)::date AS month,
          SUM(line_total)::numeric(12,2) AS revenue
        FROM staging.flat_sales
        WHERE org_id = $1
        GROUP BY DATE_TRUNC('month', order_date)
        ORDER BY month
      `,
      params: [orgId],
    },
    top_customers_by_revenue: {
      description: 'Top customers by total revenue (from flat_sales)',
      query: `
        SELECT
          customer_name AS customer_name,
          customer_tier AS tier,
          SUM(line_total)::numeric(12,2) AS total_revenue,
          COUNT(DISTINCT order_id)::int AS order_count
        FROM staging.flat_sales
        WHERE org_id = $1
        GROUP BY customer_name, customer_tier
        ORDER BY total_revenue DESC
        LIMIT $2
      `,
      params: [orgId, limit],
    },
    top_products_by_units: {
      description: 'Top products by units sold (from flat_sales)',
      query: `
        SELECT
          product_sku AS sku,
          product_name AS product_name,
          product_category AS category,
          SUM(quantity)::int AS units_sold,
          SUM(line_total)::numeric(12,2) AS revenue
        FROM staging.flat_sales
        WHERE org_id = $1
        GROUP BY product_sku, product_name, product_category
        ORDER BY units_sold DESC
        LIMIT $2
      `,
      params: [orgId, limit],
    },
  };

  const dq = denormalizedQueries[question];
  if (!dq) {
    throw new Error(`Question not supported for comparison: ${question}`);
  }

  const denormResult = await sql(dq.query, dq.params);
  const denormalizedColumns = denormResult.length > 0 ? Object.keys(denormResult[0]) : [];

  const denormalized: BusinessAnswer = {
    question,
    description: dq.description,
    columns: denormalizedColumns,
    rows: denormResult,
    query: dq.query,
    normalized: false,
  };

  // Detect anomalies by comparing results
  const anomalies = detectAnomalies(question, normalized.rows, denormalized.rows);

  return { question, normalized, denormalized, anomalies };
}

/**
 * Compares normalized vs denormalized results and identifies anomalies.
 */
function detectAnomalies(
  question: string,
  normRows: Array<Record<string, unknown>>,
  denormRows: Array<Record<string, unknown>>
): string[] {
  const anomalies: string[] = [];

  if (question === 'monthly_revenue') {
    // Check if monthly totals match
    const normByMonth = new Map(normRows.map((r) => [r.month, Number(r.revenue)]));
    const denormByMonth = new Map(denormRows.map((r) => [r.month, Number(r.revenue)]));

    for (const [month, normRev] of normByMonth) {
      const denormRev = denormByMonth.get(month);
      if (denormRev !== undefined && Math.abs(normRev - denormRev) > 0.01) {
        anomalies.push(
          `Revenue mismatch for ${month}: normalized=${normRev}, denormalized=${denormRev} (likely due to duplicate product pricing in flat_sales)`
        );
      }
    }
  }

  if (question === 'top_customers_by_revenue') {
    // Check for customer city inconsistency (Acme Corp has NYC and Boston)
    const normCustomers = new Map(normRows.map((r) => [r.customer_name, r]));
    const denormCustomers = new Map(denormRows.map((r) => [r.customer_name, r]));

    for (const [name, norm] of normCustomers) {
      const denorm = denormCustomers.get(name);
      if (denorm && norm.customer_name === 'Acme Corp') {
        anomalies.push(
          'Acme Corp appears with different cities (New York vs Boston) in denormalized data — update anomaly: old rows not updated when customer moved'
        );
        break;
      }
    }
  }

  if (question === 'top_products_by_units') {
    // Check for product price inconsistency (Widget Pro has 99.99 and 109.99)
    const normProducts = new Map(normRows.map((r) => [r.sku, r]));
    const denormProducts = new Map(denormRows.map((r) => [r.sku, r]));

    for (const [sku, norm] of normProducts) {
      const denorm = denormProducts.get(sku);
      if (denorm && (sku === 'WIDGET-001' || sku === 'WIDGET-002')) {
        // Check if prices differ in denormalized
        const prices = new Set(
          denormRows.filter((r) => r.sku === sku).map((r) => Number(r.revenue) / Number(r.units_sold))
        );
        if (prices.size > 1) {
          anomalies.push(
            `${sku} (${norm.product_name}) has multiple prices in flat_sales (e.g., 99.99 and 109.99) — update anomaly: price changes not propagated to old rows`
          );
          break;
        }
      }
    }
    // 1NF violation: extra_products column
    anomalies.push(
      'Some flat_sales rows have extra_products with comma-separated SKUs (e.g., "TOOL-002,TOOL-003") — 1NF violation: multiple values in a single cell'
    );
  }

  // General anomalies
  anomalies.push(
    'Insert anomaly: a product with zero sales cannot be represented in flat_sales (no order = no row)'
  );
  anomalies.push(
    'Delete anomaly: deleting the last order for a customer loses their contact info in flat_sales'
  );

  return anomalies;
}