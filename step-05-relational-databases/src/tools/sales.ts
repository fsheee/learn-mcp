/**
 * Sales data tools for the Stockroom sales server.
 * All tools are tenant-scoped: they only return data for the caller's company.
 * The applied schema names the tenant column `company_id` and uses BIGINT ids,
 * so every query filters and joins on `company_id` and validates numeric ids.
 */

import { z } from 'zod';
import type { NeonQueryFunction } from '@neondatabase/serverless';

/** Reusable pagination schema */
const paginationSchema = z.object({
  limit: z.number().int().positive().max(100).default(20).optional(),
  offset: z.number().int().min(0).default(0).optional(),
});

/** Input schemas for sales tools */
export const listCustomersSchema = z.object({
  ...paginationSchema.shape,
  tier: z.enum(['standard', 'premium', 'enterprise']).optional(),
  search: z.string().max(100).optional(),
});

export type ListCustomersInput = z.infer<typeof listCustomersSchema>;

export const getCustomerSchema = z.object({
  // customer.id is BIGSERIAL, so the tool accepts the numeric ID it returned.
  customerId: z.string().regex(/^\d+$/, 'Use the numeric customer ID returned by list_customers'),
});

export type GetCustomerInput = z.infer<typeof getCustomerSchema>;

export const listProductsSchema = z.object({
  ...paginationSchema.shape,
  category: z.string().max(50).optional(),
  search: z.string().max(100).optional(),
});

export type ListProductsInput = z.infer<typeof listProductsSchema>;

export const listOrdersSchema = z.object({
  ...paginationSchema.shape,
  status: z.enum(['confirmed', 'shipped', 'cancelled']).optional(),
  customerId: z.string().regex(/^\d+$/, 'Use the numeric customer ID returned by list_customers').optional(),
  fromDate: z.string().datetime().optional(),
  toDate: z.string().datetime().optional(),
});

export type ListOrdersInput = z.infer<typeof listOrdersSchema>;

export const getOrderSchema = z.object({
  // order.id is BIGSERIAL, so the tool accepts the numeric ID it returned.
  orderId: z.string().regex(/^\d+$/, 'Use the numeric order ID returned by list_orders'),
});

export type GetOrderInput = z.infer<typeof getOrderSchema>;

/** Output types */
export type Customer = {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  city: string | null;
  tier: string;
  createdAt: string;
};

export type Product = {
  id: string;
  sku: string;
  name: string;
  category: string | null;
  price: number;
  createdAt: string;
};

export type Order = {
  id: string;
  customerId: string;
  customerName: string;
  status: string;
  orderDate: string;
  salesRep: string;
  totalAmount: number;
  itemCount: number;
};

export type OrderDetail = Order & {
  items: Array<{
    productId: string;
    productName: string;
    sku: string;
    category: string | null;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
  }>;
};

/** Type for a Neon query result row (object mode, not array mode) */
type NeonRow = Record<string, unknown>;

/**
 * Lists customers for the current company with optional filtering.
 */
export async function listCustomers(
  sql: NeonQueryFunction<false, false>,
  orgId: string,
  input: ListCustomersInput
): Promise<{ customers: Customer[]; total: number }> {
  const { limit = 20, offset = 0, tier, search } = input;

  // Build WHERE clause dynamically
  const conditions: string[] = ['company_id = $1'];
  const params: unknown[] = [orgId];
  let paramIndex = 2;

  if (tier) {
    conditions.push(`tier = $${paramIndex}`);
    params.push(tier);
    paramIndex++;
  }

  if (search) {
    conditions.push(`(name ILIKE $${paramIndex} OR email ILIKE $${paramIndex})`);
    params.push(`%${search}%`);
    paramIndex++;
  }

  const whereClause = conditions.join(' AND ');

  // Count total
  const countQuery = `
    SELECT COUNT(*)::int AS total
    FROM public.customer
    WHERE ${whereClause}
  `;
  const countResult = await sql(countQuery, params);
  const total = Number((countResult[0] as NeonRow)?.total ?? 0);

  // Fetch customers
  const selectQuery = `
    SELECT id, name, email, phone, address->>'city' AS city, tier, created_at
    FROM public.customer
    WHERE ${whereClause}
    ORDER BY name
    LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
  `;
  const customersResult = await sql(selectQuery, [...params, limit, offset]);

  const customers = (customersResult as NeonRow[]).map((row) => ({
    id: row.id as string,
    name: row.name as string,
    email: row.email as string | null,
    phone: row.phone as string | null,
    city: row.city as string | null,
    tier: row.tier as string,
    createdAt: row.created_at as string,
  }));

  return { customers, total };
}

/**
 * Gets a single customer by ID (must belong to caller's company).
 */
export async function getCustomer(
  sql: NeonQueryFunction<false, false>,
  orgId: string,
  input: GetCustomerInput
): Promise<Customer | null> {
  const result = await sql`
    SELECT id, name, email, phone, address->>'city' AS city, tier, created_at
    FROM public.customer
    WHERE company_id = ${orgId} AND id = ${input.customerId}::bigint
  `;

  const row = (result as NeonRow[])[0];
  if (!row) return null;

  return {
    id: row.id as string,
    name: row.name as string,
    email: row.email as string | null,
    phone: row.phone as string | null,
    city: row.city as string | null,
    tier: row.tier as string,
    createdAt: row.created_at as string,
  };
}

/**
 * Lists products for the current company with optional filtering.
 */
export async function listProducts(
  sql: NeonQueryFunction<false, false>,
  orgId: string,
  input: ListProductsInput
): Promise<{ products: Product[]; total: number }> {
  const { limit = 20, offset = 0, category, search } = input;

  const conditions: string[] = ['company_id = $1'];
  const params: unknown[] = [orgId];
  let paramIndex = 2;

  if (category) {
    conditions.push(`category = $${paramIndex}`);
    params.push(category);
    paramIndex++;
  }

  if (search) {
    conditions.push(`(name ILIKE $${paramIndex} OR sku ILIKE $${paramIndex})`);
    params.push(`%${search}%`);
    paramIndex++;
  }

  const whereClause = conditions.join(' AND ');

  const countQuery = `
    SELECT COUNT(*)::int AS total
    FROM public.product
    WHERE ${whereClause}
  `;
  const countResult = await sql(countQuery, params);
  const total = Number((countResult[0] as NeonRow)?.total ?? 0);

  const selectQuery = `
    SELECT id, sku, name, category, unit_price AS price, created_at
    FROM public.product
    WHERE ${whereClause}
    ORDER BY name
    LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
  `;
  const productsResult = await sql(selectQuery, [...params, limit, offset]);

  const products = (productsResult as NeonRow[]).map((row) => ({
    id: row.id as string,
    sku: row.sku as string,
    name: row.name as string,
    category: row.category as string | null,
    price: Number(row.price),
    createdAt: row.created_at as string,
  }));

  return { products, total };
}

/**
 * Lists orders for the current company with optional filtering.
 */
export async function listOrders(
  sql: NeonQueryFunction<false, false>,
  orgId: string,
  input: ListOrdersInput
): Promise<{ orders: Order[]; total: number }> {
  const { limit = 20, offset = 0, status, customerId, fromDate, toDate } = input;

  const conditions: string[] = ['o.company_id = $1'];
  const params: unknown[] = [orgId];
  let paramIndex = 2;

  if (status) {
    conditions.push(`o.status = $${paramIndex}`);
    params.push(status);
    paramIndex++;
  }

  if (customerId) {
    conditions.push(`o.customer_id = $${paramIndex}::bigint`);
    params.push(customerId);
    paramIndex++;
  }

  if (fromDate) {
    conditions.push(`o.ordered_at >= $${paramIndex}`);
    params.push(fromDate);
    paramIndex++;
  }

  if (toDate) {
    conditions.push(`o.ordered_at <= $${paramIndex}`);
    params.push(toDate);
    paramIndex++;
  }

  const whereClause = conditions.join(' AND ');

  const countQuery = `
    SELECT COUNT(*)::int AS total
    FROM public."order" o
    WHERE ${whereClause}
  `;
  const countResult = await sql(countQuery, params);
  const total = Number((countResult[0] as NeonRow)?.total ?? 0);

  const selectQuery = `
    SELECT
      o.id,
      o.customer_id,
      c.name AS customer_name,
      o.status,
      o.ordered_at AS order_date,
      u.name AS sales_rep,
      COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS total_amount,
      COUNT(oi.id)::int AS item_count
    FROM public."order" o
    JOIN public.customer c ON c.company_id = o.company_id AND c.id = o.customer_id
    JOIN public.app_user u ON u.company_id = o.company_id AND u.id = o.user_id
    LEFT JOIN public.order_item oi ON oi.company_id = o.company_id AND oi.order_id = o.id
    WHERE ${whereClause}
    GROUP BY o.company_id, o.id, o.customer_id, c.name, o.status, o.ordered_at, u.name
    ORDER BY o.ordered_at DESC
    LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
  `;
  const ordersResult = await sql(selectQuery, [...params, limit, offset]);

  const orders = (ordersResult as NeonRow[]).map((row) => ({
    id: row.id as string,
    customerId: row.customer_id as string,
    customerName: row.customer_name as string,
    status: row.status as string,
    orderDate: row.order_date as string,
    salesRep: row.sales_rep as string,
    totalAmount: Number(row.total_amount ?? 0),
    itemCount: Number(row.item_count),
  }));

  return { orders, total };
}

/**
 * Gets a single order with its line items (must belong to caller's company).
 */
export async function getOrder(
  sql: NeonQueryFunction<false, false>,
  orgId: string,
  input: GetOrderInput
): Promise<OrderDetail | null> {
  // Get order header
  const orderResult = await sql`
    SELECT
      o.id,
      o.customer_id,
      c.name AS customer_name,
      o.status,
      o.ordered_at AS order_date,
      u.name AS sales_rep,
      COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS total_amount,
      COUNT(oi.id)::int AS item_count
    FROM public."order" o
    JOIN public.customer c ON c.company_id = o.company_id AND c.id = o.customer_id
    JOIN public.app_user u ON u.company_id = o.company_id AND u.id = o.user_id
    LEFT JOIN public.order_item oi ON oi.company_id = o.company_id AND oi.order_id = o.id
    WHERE o.company_id = ${orgId} AND o.id = ${input.orderId}::bigint
    GROUP BY o.company_id, o.id, o.customer_id, c.name, o.status, o.ordered_at, u.name
  `;

  const orderRow = (orderResult as NeonRow[])[0];
  if (!orderRow) return null;

  // Get order items
  const itemsResult = await sql`
    SELECT
      oi.product_id,
      p.name AS product_name,
      p.sku,
      p.category,
      oi.quantity,
      oi.unit_price,
      (oi.quantity * oi.unit_price)::numeric(12,2) AS line_total
    FROM public.order_item oi
    JOIN public.product p ON p.company_id = oi.company_id AND p.id = oi.product_id
    WHERE oi.company_id = ${orgId} AND oi.order_id = ${input.orderId}::bigint
    ORDER BY oi.id
  `;

  const items = (itemsResult as NeonRow[]).map((row) => ({
    productId: row.product_id as string,
    productName: row.product_name as string,
    sku: row.sku as string,
    category: row.category as string | null,
    quantity: row.quantity as number,
    unitPrice: Number(row.unit_price),
    lineTotal: Number(row.line_total),
  }));

  return {
    id: orderRow.id as string,
    customerId: orderRow.customer_id as string,
    customerName: orderRow.customer_name as string,
    status: orderRow.status as string,
    orderDate: orderRow.order_date as string,
    salesRep: orderRow.sales_rep as string,
    totalAmount: Number(orderRow.total_amount ?? 0),
    itemCount: orderRow.item_count as number,
    items,
  };
}