/**
 * Sales data tools for the Stockroom sales server.
 * All tools are tenant-scoped: they only return data for the caller's company.
 * The applied schema names the tenant column `org_id` and uses BIGINT ids,
 * so every query filters and joins on `org_id` and validates numeric ids.
 */

import { z } from 'zod';
import type { QueryExecutor, TransactionClient, TransactionRunner } from '../db/query';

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
  limit: z.number().int().positive().max(100).default(20).optional(),
  status: z.enum(['confirmed', 'shipped', 'cancelled']).optional(),
  customerId: z.string().regex(/^\d+$/, 'Use the numeric customer ID returned by list_customers').optional(),
  productId: z.string().regex(/^\d+$/, 'Use the numeric product ID returned by list_products').optional(),
  fromDate: z.string().datetime().optional(),
  toDate: z.string().datetime().optional(),
  cursor: z.string().max(256).optional(),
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

export type ListOrdersInput = z.infer<typeof listOrdersSchema>;

export const createOrderSchema = z.object({
  customerId: z.string().regex(/^\d+$/, 'Use the numeric customer ID returned by list_customers'),
  items: z.array(z.object({
    productId: z.string().regex(/^\d+$/, 'Use the numeric product ID returned by list_products'),
    quantity: z.number().int().positive().max(10_000),
  }).strict()).min(1).max(50),
}).strict().superRefine((input, context) => {
  const productIds = new Set<string>();
  input.items.forEach((item, index) => {
    if (productIds.has(item.productId)) {
      context.addIssue({
        code: 'custom',
        path: ['items', index, 'productId'],
        message: 'Each product may appear only once; combine its quantity.',
      });
    }
    productIds.add(item.productId);
  });
});

export type CreateOrderInput = z.infer<typeof createOrderSchema>;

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

const orderCursorSchema = z.object({
  orderedAt: z.string().min(1).max(64).refine((value) => Number.isFinite(Date.parse(value))),
  id: z.string().regex(/^\d+$/),
});

type OrderCursor = z.infer<typeof orderCursorSchema>;

export class OrderValidationError extends Error {
  constructor(
    readonly code:
      | 'customer_unavailable'
      | 'user_unavailable'
      | 'products_unavailable'
      | 'order_total_exceeds_limit',
    message: string,
  ) {
    super(message);
    this.name = 'OrderValidationError';
  }
}

export type CreatedOrder = {
  id: string;
  customerId: string;
  totalAmount: string;
  currency: 'USD';
  orderedAt: string;
  itemCount: number;
  /** True when an idempotent retry returned an order created earlier. */
  duplicate?: boolean;
};

export interface CreateOrderOptions {
  /**
   * A stable key from the draft being submitted. When present, a retry of the
   * same submission returns the first order instead of creating a second.
   */
  idempotencyKey?: string;
}

const maximumOrderTotalCents = 999_999_999_999n;

/**
 * Money is calculated in integer cents, never in floating point, so a price
 * such as 19.99 cannot drift when it is multiplied by a quantity. The bulk
 * import reuses these two helpers so both order paths total an order the same
 * way.
 */
export function priceToCents(value: unknown): bigint {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!match) {
    throw new Error('Database returned an invalid product price.');
  }
  return BigInt(match[1]) * 100n + BigInt((match[2] ?? '').padEnd(2, '0'));
}

export function formatCents(value: bigint): string {
  return `${value / 100n}.${(value % 100n).toString().padStart(2, '0')}`;
}

export function encodeOrderCursor(cursor: OrderCursor): string {
  return btoa(JSON.stringify(cursor))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function decodeOrderCursor(cursor: string): OrderCursor {
  let value: unknown;
  try {
    const base64 = cursor.replace(/-/g, '+').replace(/_/g, '/');
    value = JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')));
  } catch {
    throw new Error('Invalid order cursor.');
  }

  const parsed = orderCursorSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error('Invalid order cursor.');
  }
  return parsed.data;
}

/**
 * Lists customers for the current company with optional filtering.
 */
export async function listCustomers(
  sql: QueryExecutor,
  orgId: string,
  input: ListCustomersInput
): Promise<{ customers: Customer[]; total: number }> {
  const { limit = 20, offset = 0, tier, search } = input;

  // Build WHERE clause dynamically
  const conditions: string[] = ['org_id = $1'];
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
  const total = Number(countResult[0]?.total ?? 0);

  // Fetch customers
  const selectQuery = `
    SELECT id, name, email, phone, address->>'city' AS city, tier, created_at
    FROM public.customer
    WHERE ${whereClause}
    ORDER BY name
    LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
  `;
  const customersResult = await sql(selectQuery, [...params, limit, offset]);

  const customers = customersResult.map((row) => ({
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
  sql: QueryExecutor,
  orgId: string,
  input: GetCustomerInput
): Promise<Customer | null> {
  const result = await sql(
    `SELECT id, name, email, phone, address->>'city' AS city, tier, created_at
     FROM public.customer
     WHERE org_id = $1 AND id = $2::bigint`,
    [orgId, input.customerId],
  );

  const row = result[0];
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
  sql: QueryExecutor,
  orgId: string,
  input: ListProductsInput
): Promise<{ products: Product[]; total: number }> {
  const { limit = 20, offset = 0, category, search } = input;

  const conditions: string[] = ['org_id = $1'];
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
  const total = Number(countResult[0]?.total ?? 0);

  const selectQuery = `
    SELECT id, sku, name, category, unit_price AS price, created_at
    FROM public.product
    WHERE ${whereClause}
    ORDER BY name
    LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
  `;
  const productsResult = await sql(selectQuery, [...params, limit, offset]);

  const products = productsResult.map((row) => ({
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
  sql: QueryExecutor,
  orgId: string,
  input: ListOrdersInput
): Promise<{ orders: Order[]; total: number; nextCursor: string | null }> {
  const { limit = 20, status, customerId, productId, fromDate, toDate } = input;
  const cursor = input.cursor ? decodeOrderCursor(input.cursor) : undefined;

  const conditions: string[] = ['o.org_id = $1'];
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

  if (productId) {
    conditions.push(
      `EXISTS (
        SELECT 1
        FROM public.order_item filter_item
        WHERE filter_item.org_id = o.org_id
          AND filter_item.order_id = o.id
          AND filter_item.product_id = $${paramIndex}::bigint
      )`,
    );
    params.push(productId);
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
  const total = Number(countResult[0]?.total ?? 0);

  const pageConditions = [...conditions];
  const pageParams = [...params];
  if (cursor) {
    pageConditions.push(
      `(o.ordered_at, o.id) < ($${paramIndex}::timestamptz, $${paramIndex + 1}::bigint)`,
    );
    pageParams.push(cursor.orderedAt, cursor.id);
    paramIndex += 2;
  }

  const selectQuery = `
    SELECT
      o.id,
      o.customer_id,
      c.name AS customer_name,
      o.status,
      o.ordered_at AS order_date,
      o.ordered_at::text AS cursor_ordered_at,
      u.name AS sales_rep,
      COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS total_amount,
      COUNT(oi.id)::int AS item_count
    FROM public."order" o
    JOIN public.customer c ON c.org_id = o.org_id AND c.id = o.customer_id
    JOIN public.app_user u ON u.org_id = o.org_id AND u.id = o.user_id
    LEFT JOIN public.order_item oi ON oi.org_id = o.org_id AND oi.order_id = o.id
    WHERE ${pageConditions.join(' AND ')}
    GROUP BY o.org_id, o.id, o.customer_id, c.name, o.status, o.ordered_at, u.name
    ORDER BY o.ordered_at DESC, o.id DESC
    LIMIT $${paramIndex}
  `;
  const ordersResult = await sql(selectQuery, [...pageParams, limit + 1]);
  const pageRows = ordersResult.slice(0, limit);

  const orders = pageRows.map((row) => ({
    id: row.id as string,
    customerId: row.customer_id as string,
    customerName: row.customer_name as string,
    status: row.status as string,
    orderDate: row.order_date as string,
    salesRep: row.sales_rep as string,
    totalAmount: Number(row.total_amount ?? 0),
    itemCount: Number(row.item_count),
  }));

  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor =
    ordersResult.length > limit && lastRow
      ? encodeOrderCursor({
          orderedAt: String(lastRow.cursor_ordered_at),
          id: String(lastRow.id),
        })
      : null;

  return { orders, total, nextCursor };
}

/**
 * Finds an order created by an earlier attempt with the same idempotency key.
 * The query runs inside the tenant transaction, so row-level security applies
 * as well as the explicit company filter.
 */
async function findOrderByIdempotencyKey(
  client: TransactionClient,
  orgId: string,
  idempotencyKey: string,
): Promise<CreatedOrder | null> {
  const result = await client.query(
    `SELECT
       o.id,
       o.customer_id,
       o.total_amount,
       o.currency,
       o.ordered_at,
       (SELECT COUNT(*)::int
        FROM public.order_item oi
        WHERE oi.org_id = o.org_id AND oi.order_id = o.id) AS item_count
     FROM public."order" o
     WHERE o.org_id = $1 AND o.idempotency_key = $2
     LIMIT 1`,
    [orgId, idempotencyKey],
  );

  const row = result.rows[0];
  if (!row) return null;
  return {
    id: String(row.id),
    customerId: String(row.customer_id),
    totalAmount: String(row.total_amount),
    currency: 'USD',
    orderedAt: String(row.ordered_at),
    itemCount: Number(row.item_count),
    duplicate: true,
  };
}

export async function createOrder(
  runInTransaction: TransactionRunner,
  orgId: string,
  userId: string,
  input: CreateOrderInput,
  options: CreateOrderOptions = {},
): Promise<CreatedOrder> {
  const idempotencyKey = options.idempotencyKey ?? null;

  return runInTransaction(async (client) => {
    // A retried submission returns the first order before products are checked
    // again: a product may have been deactivated after that order was saved.
    if (idempotencyKey) {
      const existing = await findOrderByIdempotencyKey(
        client,
        orgId,
        idempotencyKey,
      );
      if (existing) return existing;
    }

    const customer = await client.query(
      `SELECT id
       FROM public.customer
       WHERE org_id = $1 AND id = $2::bigint
       FOR KEY SHARE`,
      [orgId, input.customerId],
    );
    if (customer.rows.length === 0) {
      throw new OrderValidationError('customer_unavailable', 'Customer is unavailable for this company.');
    }

    const user = await client.query(
      `SELECT id
       FROM public.app_user
       WHERE org_id = $1 AND id = $2
       FOR KEY SHARE`,
      [orgId, userId],
    );
    if (user.rows.length === 0) {
      throw new OrderValidationError('user_unavailable', 'Your sales profile is unavailable for this company.');
    }

    const productIds = input.items.map((item) => item.productId);
    const products = await client.query(
      `SELECT id, unit_price, is_active
       FROM public.product
       WHERE org_id = $1 AND id = ANY($2::bigint[])
       FOR SHARE`,
      [orgId, productIds],
    );
    const productsById = new Map(products.rows.map((row) => [String(row.id), row]));
    const pricedItems = input.items.map((item) => {
      const product = productsById.get(item.productId);
      if (!product || product.is_active !== true) {
        throw new OrderValidationError(
          'products_unavailable',
          'One or more products are unavailable for this company.',
        );
      }
      return {
        ...item,
        unitPrice: String(product.unit_price),
        unitPriceCents: priceToCents(product.unit_price),
      };
    });

    const totalCents = pricedItems.reduce(
      (total, item) => total + item.unitPriceCents * BigInt(item.quantity),
      0n,
    );
    if (totalCents > maximumOrderTotalCents) {
      throw new OrderValidationError(
        'order_total_exceeds_limit',
        'The order total exceeds the supported limit.',
      );
    }

    const orderResult = await client.query(
      `INSERT INTO public."order"
         (org_id, customer_id, user_id, status, total_amount, currency, ordered_at, idempotency_key)
       VALUES ($1, $2::bigint, $3, 'confirmed', $4::numeric, 'USD', NOW(), $5)
       ON CONFLICT (org_id, idempotency_key) WHERE idempotency_key IS NOT NULL
       DO NOTHING
       RETURNING id, ordered_at`,
      [orgId, input.customerId, userId, formatCents(totalCents), idempotencyKey],
    );
    const order = orderResult.rows[0];
    if (!order) {
      if (!idempotencyKey) {
        throw new Error('The database did not return the created order.');
      }
      // A simultaneous retry committed first. Its order is the one to return.
      const existing = await findOrderByIdempotencyKey(
        client,
        orgId,
        idempotencyKey,
      );
      if (!existing) {
        throw new Error('The database did not return the created order.');
      }
      return existing;
    }

    for (const item of pricedItems) {
      await client.query(
        `INSERT INTO public.order_item
           (org_id, order_id, product_id, quantity, unit_price)
         VALUES ($1, $2::bigint, $3::bigint, $4, $5::numeric)`,
        [orgId, String(order.id), item.productId, item.quantity, item.unitPrice],
      );
    }

    return {
      id: String(order.id),
      customerId: input.customerId,
      totalAmount: formatCents(totalCents),
      currency: 'USD',
      orderedAt: String(order.ordered_at),
      itemCount: pricedItems.length,
    };
  });
}

/**
 * Gets a single order with its line items (must belong to caller's company).
 */
export async function getOrder(
  sql: QueryExecutor,
  orgId: string,
  input: GetOrderInput
): Promise<OrderDetail | null> {
  // Get order header
  const orderResult = await sql(
    `SELECT
      o.id,
      o.customer_id,
      c.name AS customer_name,
      o.status,
      o.ordered_at AS order_date,
      u.name AS sales_rep,
      COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS total_amount,
      COUNT(oi.id)::int AS item_count
    FROM public."order" o
    JOIN public.customer c ON c.org_id = o.org_id AND c.id = o.customer_id
    JOIN public.app_user u ON u.org_id = o.org_id AND u.id = o.user_id
    LEFT JOIN public.order_item oi ON oi.org_id = o.org_id AND oi.order_id = o.id
    WHERE o.org_id = $1 AND o.id = $2::bigint
    GROUP BY o.org_id, o.id, o.customer_id, c.name, o.status, o.ordered_at, u.name`,
    [orgId, input.orderId],
  );

  const orderRow = orderResult[0];
  if (!orderRow) return null;

  // Get order items
  const itemsResult = await sql(
    `SELECT
      oi.product_id,
      p.name AS product_name,
      p.sku,
      p.category,
      oi.quantity,
      oi.unit_price,
      (oi.quantity * oi.unit_price)::numeric(12,2) AS line_total
    FROM public.order_item oi
    JOIN public.product p ON p.org_id = oi.org_id AND p.id = oi.product_id
    WHERE oi.org_id = $1 AND oi.order_id = $2::bigint
    ORDER BY oi.id`,
    [orgId, input.orderId],
  );

  const items = itemsResult.map((row) => ({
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