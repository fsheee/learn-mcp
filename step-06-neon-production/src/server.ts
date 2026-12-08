import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  listCompanyMembers,
  ForbiddenError,
  assertAdmin,
} from "./notes";
import {
  describeSchema,
  listTables,
} from "./tools/schema";
import {
  listCustomers,
  getCustomer,
  listProducts,
  listOrders,
  listOrdersSchema,
  createOrder,
  createOrderSchema,
  OrderValidationError,
  getOrder,
} from "./tools/sales";
import {
  answerBusinessQuestion,
  getSalesSummary,
  getSalesSummarySchema,
  compareDesigns,
} from "./tools/businessQuestions";
import { initDb, query as queryDatabase } from "./db/client";
import { forTenant } from "./db/forTenant";
import type { QueryExecutor } from "./db/query";
import type { UserContext } from "./tenant";

const SERVER_NAME = "learn-mcp-step-06";

/** Turns a company/user context into the AuthInfo `extra` the factory reads. */
export function contextFromAuthInfo(
  authInfo: { extra?: Record<string, unknown> } | undefined,
): UserContext {
  const ctx = authInfo?.extra?.userContext;
  if (!ctx || typeof ctx !== "object") {
    throw new Error("Missing user context on the request");
  }
  return ctx as UserContext;
}

/**
 * Builds one MCP server for one request. `createMcpHandler` calls this for
 * every HTTP exchange, so nothing here may be kept between calls.
 *
 * The caller's company, user and role arrive as the verified token context,
 * not as tool arguments: a model cannot ask for someone else's tenant.
 */
export function createServer(env: Env, ctx: UserContext): McpServer {
  initDb(env);
  const schemaQuery: QueryExecutor = async (text, params) =>
    (await queryDatabase(text, params)).rows;

  const server = new McpServer(
    { name: SERVER_NAME, version: "0.1.0" },
    {
      instructions:
        "This is a Stockroom sales server. Business data lives in Neon Postgres. Use describe_schema to see tables, list_tables for table names, and sales tools to query customers, products and orders. All tools are scoped to your company.",
    },
  );

  function forbidden(error: unknown): CallToolResult {
    if (error instanceof ForbiddenError) {
      return {
        content: [{ type: "text", text: `403 Forbidden: ${error.message}` }],
        structuredContent: { error: "forbidden", message: error.message },
        isError: true,
      };
    }
    throw error;
  }

  function logSafeFailure(toolName: string, error: unknown): void {
    // Logs the reason, not the data: no rows, parameters or connection strings.
    // Without the message a failure is just `{ name: 'Error' }`, which is
    // impossible to diagnose from `wrangler tail`.
    const details: Record<string, unknown> = {
      name: error instanceof Error ? error.name : "UnknownError",
      message: error instanceof Error ? error.message : String(error),
    };

    const sqlState = getSqlState(error);
    if (sqlState) {
      details.sqlState = sqlState;
    }

    const cause = error instanceof Error ? error.cause : undefined;
    if (cause instanceof Error) {
      details.cause = cause.message;
    }

    console.error(`${toolName} failed`, details);
  }

  function getSqlState(error: unknown): string | undefined {
    if (!error || typeof error !== "object" || !("code" in error)) {
      return undefined;
    }

    const code = error.code;
    return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)
      ? code
      : undefined;
  }

  // --- Tool 1: describe_schema — read-only system catalog ---
  server.registerTool(
    "describe_schema",
    {
      description:
        "List all tables in the business database with their columns, foreign keys and indexes. Read-only: returns system catalog info, never business data.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async (): Promise<CallToolResult> => {
      try {
        const result = await describeSchema(schemaQuery);
        const text =
          result.tables.length === 0
            ? "No tables found in the business database."
            : result.tables
                .map(
                  (t) =>
                    `Table: ${t.schema}.${t.name}\n` +
                    `  Type: ${t.type}\n` +
                    `  Columns: ${t.columns.length}\n` +
                    `  Foreign keys: ${t.foreignKeys.length}\n` +
                    `  Indexes: ${t.indexes.length}`
                )
                .join("\n\n");
        return {
          content: [{ type: "text", text }],
          structuredContent: { tables: result.tables, tablesList: result.tablesList },
        };
      } catch (error) {
        logSafeFailure("describe_schema", error);
        return {
          content: [{ type: "text", text: "The schema could not be described. Please try again." }],
          structuredContent: { error: "describe_schema_failed" },
          isError: true,
        };
      }
    },
  );

  // --- Tool 2: list_tables — read-only table names ---
  server.registerTool(
    "list_tables",
    {
      description:
        "Return a list of all table names in the business database. Read-only: system catalog info only.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async (): Promise<CallToolResult> => {
      try {
        const result = await listTables(schemaQuery);
        const text = result.tables.length === 0 ? "No tables found." : result.tables.join(', ');
        return {
          content: [{ type: "text", text }],
          structuredContent: { tables: result.tables, success: result.success },
        };
      } catch (error) {
        logSafeFailure("list_tables", error);
        return {
          content: [{ type: "text", text: "The table list could not be loaded. Please try again." }],
          structuredContent: { error: "list_tables_failed" },
          isError: true,
        };
      }
    },
  );

  // --- Tool 3: list_company_members — admin only ---
  server.registerTool(
    "list_company_members",
    {
      description:
        "List the people in your company and their roles. Admins only: a member gets a 403-style error.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async (): Promise<CallToolResult> => {
      try {
        const members = await listCompanyMembers(env, ctx);
        const text =
          members.length === 0
            ? "No members found."
            : members.map((m) => `${m.name} <${m.email}> — ${m.role}`).join("\n");
        return {
          content: [{ type: "text", text }],
          structuredContent: { members },
        };
      } catch (error) {
        return forbidden(error);
      }
    },
  );

  // --- Tool 4: get_my_identity — read-only, shows authenticated identity ---
  server.registerTool(
    "get_my_identity",
    {
      description:
        "Return the authenticated caller's identity: user ID, email, name, company ID and role. No arguments — all fields come from the verified access token.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async (): Promise<CallToolResult> => {
      const identity = {
        userId: ctx.userId,
        email: ctx.email,
        name: ctx.name,
        orgId: ctx.orgId,
        role: ctx.role,
      };
      return {
        content: [
          {
            type: "text",
            text:
              `User: ${identity.name} <${identity.email}>\n` +
              `User ID: ${identity.userId}\n` +
              `Company ID: ${identity.orgId}\n` +
              `Role: ${identity.role}`,
          },
        ],
        structuredContent: { identity },
      };
    },
  );

  // --- Tool 5: list_customers — tenant-scoped customer list ---
  server.registerTool(
    "list_customers",
    {
      description:
        "List customers for your company with optional filtering by tier and search. Returns paginated results with total count.",
      inputSchema: z.object({
        limit: z.number().int().positive().max(100).default(20).optional(),
        offset: z.number().int().min(0).default(0).optional(),
        tier: z.enum(['standard', 'premium', 'enterprise']).optional(),
        search: z.string().max(100).optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async (input): Promise<CallToolResult> => {
      try {
        const result = await forTenant(ctx, ({ query }) =>
          listCustomers(query, ctx.orgId, input),
        );
        const text =
          result.customers.length === 0
            ? "No customers found."
            : result.customers
                .map(
                  (c) =>
                    `${c.name} (${c.tier}) — ${c.email ?? 'no email'} — ${c.city ?? 'no city'}`
                )
                .join("\n");
        return {
          content: [{ type: "text", text: `${text}\n\nTotal: ${result.total}` }],
          structuredContent: { customers: result.customers, total: result.total },
        };
      } catch (error) {
        console.error("list_customers failed", {
          name: error instanceof Error ? error.name : "UnknownError",
          sqlstate: getSqlState(error),
        });
        return {
          content: [{ type: "text", text: "Customers could not be loaded. Please try again." }],
          structuredContent: { error: "list_customers_failed" },
          isError: true,
        };
      }
    },
  );

  // --- Tool 6: get_customer — single customer by ID ---
  server.registerTool(
    "get_customer",
    {
      description:
        "Get a single customer by its numeric ID (must belong to your company). Returns full customer details.",
      inputSchema: z.object({
        customerId: z.string().regex(/^\d+$/, 'Use the numeric customer ID returned by list_customers'),
      }),
      annotations: { readOnlyHint: true },
    },
    async (input): Promise<CallToolResult> => {
      try {
        const customer = await forTenant(ctx, ({ query }) =>
          getCustomer(query, ctx.orgId, input),
        );
        if (!customer) {
          return {
            content: [{ type: "text", text: "Customer not found." }],
            structuredContent: { customer: null },
            isError: true,
          };
        }
        return {
          content: [
            {
              type: "text",
              text:
                `Customer: ${customer.name}\n` +
                `ID: ${customer.id}\n` +
                `Email: ${customer.email ?? 'none'}\n` +
                `Phone: ${customer.phone ?? 'none'}\n` +
                `City: ${customer.city ?? 'none'}\n` +
                `Tier: ${customer.tier}\n` +
                `Created: ${customer.createdAt}`,
            },
          ],
          structuredContent: { customer },
        };
      } catch (error) {
        logSafeFailure("get_customer", error);
        return {
          content: [{ type: "text", text: "The customer could not be loaded. Please try again." }],
          structuredContent: { error: "get_customer_failed" },
          isError: true,
        };
      }
    },
  );

  // --- Tool 7: list_products — tenant-scoped product list ---
  server.registerTool(
    "list_products",
    {
      description:
        "List products for your company with optional filtering by category and search. Returns paginated results with total count.",
      inputSchema: z.object({
        limit: z.number().int().positive().max(100).default(20).optional(),
        offset: z.number().int().min(0).default(0).optional(),
        category: z.string().max(50).optional(),
        search: z.string().max(100).optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async (input): Promise<CallToolResult> => {
      try {
        const result = await forTenant(ctx, ({ query }) =>
          listProducts(query, ctx.orgId, input),
        );
        const text =
          result.products.length === 0
            ? "No products found."
            : result.products
                .map(
                  (p) =>
                    `${p.name} (${p.sku}) — ${p.category ?? 'no category'} — $${p.price.toFixed(2)}`
                )
                .join("\n");
        return {
          content: [{ type: "text", text: `${text}\n\nTotal: ${result.total}` }],
          structuredContent: { products: result.products, total: result.total },
        };
      } catch (error) {
        logSafeFailure("list_products", error);
        return {
          content: [{ type: "text", text: "Products could not be loaded. Please try again." }],
          structuredContent: { error: "list_products_failed" },
          isError: true,
        };
      }
    },
  );

  // --- Tool 8: list_orders — tenant-scoped order list ---
  server.registerTool(
    "list_orders",
    {
      description:
        "List your company's orders with optional status, customer, product and date filters. Continue through results with the returned cursor.",
      inputSchema: listOrdersSchema,
      annotations: { readOnlyHint: true },
    },
    async (input): Promise<CallToolResult> => {
      try {
        const result = await forTenant(ctx, ({ query }) =>
          listOrders(query, ctx.orgId, input),
        );
        const text =
          result.orders.length === 0
            ? "No orders found."
            : result.orders
                .map(
                  (o) =>
                    `${o.id} — ${o.customerName} — ${o.status} — $${o.totalAmount.toFixed(2)} — ${o.itemCount} items — ${o.orderDate}`
                )
                .join("\n");
        const pageStatus = result.nextCursor
          ? "More orders are available; pass nextCursor to continue."
          : "No more orders are available.";
        return {
          content: [{ type: "text", text: `${text}\n\nTotal matching: ${result.total}\n${pageStatus}` }],
          structuredContent: {
            orders: result.orders,
            total: result.total,
            nextCursor: result.nextCursor,
          },
        };
      } catch (error) {
        logSafeFailure("list_orders", error);
        return {
          content: [{ type: "text", text: "Orders could not be loaded. Please try again." }],
          structuredContent: { error: "list_orders_failed" },
          isError: true,
        };
      }
    },
  );

  // --- Tool 9: get_order — single order with line items ---
  server.registerTool(
    "get_order",
    {
      description:
        "Get a single order by its numeric ID with all line items (must belong to your company). Returns order header and items.",
      inputSchema: z.object({
        orderId: z.string().regex(/^\d+$/, 'Use the numeric order ID returned by list_orders'),
      }),
      annotations: { readOnlyHint: true },
    },
    async (input): Promise<CallToolResult> => {
      try {
        const order = await forTenant(ctx, ({ query }) =>
          getOrder(query, ctx.orgId, input),
        );
        if (!order) {
          return {
            content: [{ type: "text", text: "Order not found." }],
            structuredContent: { order: null },
            isError: true,
          };
        }
        const itemsText = order.items
          .map(
            (i) =>
              `  - ${i.productName} (${i.sku}) x${i.quantity} @ $${i.unitPrice.toFixed(2)} = $${i.lineTotal.toFixed(2)}`
          )
          .join("\n");
        return {
          content: [
            {
              type: "text",
              text:
                `Order: ${order.id}\n` +
                `Customer: ${order.customerName} (${order.customerId})\n` +
                `Status: ${order.status}\n` +
                `Date: ${order.orderDate}\n` +
                `Sales Rep: ${order.salesRep}\n` +
                `Total: $${order.totalAmount.toFixed(2)} (${order.itemCount} items)\n` +
                `Items:\n${itemsText}`,
            },
          ],
          structuredContent: { order },
        };
      } catch (error) {
        logSafeFailure("get_order", error);
        return {
          content: [{ type: "text", text: "The order could not be loaded. Please try again." }],
          structuredContent: { error: "get_order_failed" },
          isError: true,
        };
      }
    },
  );

  // --- Tool 10: answer_business_question — 10 predefined business questions ---
  server.registerTool(
    "answer_business_question",
    {
      description:
        "Answer one of 10 predefined business questions using normalized tables. Questions: monthly_revenue, top_customers_by_revenue, top_products_by_units, revenue_by_category, orders_by_status, average_order_value, customer_tier_breakdown, sales_rep_performance, monthly_order_count, product_price_history. Optional date filters: fromDate, toDate (ISO 8601).",
      inputSchema: z.object({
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
        limit: z.number().int().positive().max(50).default(10).optional(),
        fromDate: z.string().datetime().optional(),
        toDate: z.string().datetime().optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async (input): Promise<CallToolResult> => {
      try {
        const result = await forTenant(ctx, ({ query }) =>
          answerBusinessQuestion(query, ctx.orgId, input),
        );
        const text =
          result.rows.length === 0
            ? `No data for ${result.question}.`
            : result.rows
                .map((r) => Object.entries(r).map(([k, v]) => `${k}: ${v}`).join(' | '))
                .join('\n');
        return {
          content: [
            {
              type: "text",
              text:
                `${result.description}\n` +
                `Question: ${result.question}\n` +
                `Columns: ${result.columns.join(', ')}\n\n` +
                `${text}\n\n` +
                `(Query used normalized tables: ${result.normalized ? 'yes' : 'no'})`,
            },
          ],
          structuredContent: result,
        };
      } catch (error) {
        logSafeFailure("answer_business_question", error);
        return {
          content: [{ type: "text", text: "The business question could not be answered. Please try again." }],
          structuredContent: { error: "answer_business_question_failed" },
          isError: true,
        };
      }
    },
  );

  // --- Tool 11: get_sales_summary — bounded sales totals ---
  server.registerTool(
    "get_sales_summary",
    {
      description:
        "Summarize your company's sales totals by month, product or customer. Optional date filters apply to the order date; results are limited to keep them concise.",
      inputSchema: getSalesSummarySchema,
      annotations: { readOnlyHint: true },
    },
    async (input): Promise<CallToolResult> => {
      try {
        const result = await forTenant(ctx, ({ query }) =>
          getSalesSummary(query, ctx.orgId, input),
        );
        const text =
          result.rows.length === 0
            ? `No sales data found grouped by ${result.groupBy}.`
            : result.rows
                .map((row) => Object.entries(row).map(([key, value]) => `${key}: ${value}`).join(" | "))
                .join("\n");
        return {
          content: [
            {
              type: "text",
              text: `${result.description}\nGroup by: ${result.groupBy}\n\n${text}`,
            },
          ],
          structuredContent: result,
        };
      } catch (error) {
        logSafeFailure("get_sales_summary", error);
        return {
          content: [{ type: "text", text: "The sales summary could not be loaded. Please try again." }],
          structuredContent: { error: "get_sales_summary_failed" },
          isError: true,
        };
      }
    },
  );

  // --- Tool 12: create_order — transactional order creation ---
  server.registerTool(
    "create_order",
    {
      description:
        "Create a confirmed order for one of your company's customers. Provide customer and product IDs from the sales tools and a positive quantity for each product; prices are taken from the current product records.",
      inputSchema: createOrderSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input): Promise<CallToolResult> => {
      try {
        const order = await forTenant(ctx, ({ runInTransaction }) =>
          createOrder(
            runInTransaction,
            ctx.orgId,
            ctx.userId,
            input,
          ),
        );
        return {
          content: [
            {
              type: "text",
              text: `Created order ${order.id} for customer ${order.customerId}: ${order.itemCount} line items, total ${order.currency} ${order.totalAmount}.`,
            },
          ],
          structuredContent: order,
        };
      } catch (error) {
        if (error instanceof OrderValidationError) {
          return {
            content: [{ type: "text", text: error.message }],
            structuredContent: { error: error.code, message: error.message },
            isError: true,
          };
        }
        logSafeFailure("create_order", error);
        return {
          content: [{ type: "text", text: "The order could not be created. Please try again." }],
          structuredContent: { error: "create_order_failed" },
          isError: true,
        };
      }
    },
  );

  // --- Tool 13: compare_designs — normalized vs denormalized comparison ---
  server.registerTool(
    "compare_designs",
    {
      description:
        "Run a business question against both staging.flat_sales (denormalized) and normalized tables. Returns both results side-by-side with detected anomalies. Supported questions: monthly_revenue, top_customers_by_revenue, top_products_by_units. Demonstrates 1NF/2NF/3NF violations in the flat table.",
      inputSchema: z.object({
        question: z.enum([
          'monthly_revenue',
          'top_customers_by_revenue',
          'top_products_by_units',
        ]),
        limit: z.number().int().positive().max(50).default(10).optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async (input): Promise<CallToolResult> => {
      try {
        const result = await forTenant(ctx, ({ query }) =>
          compareDesigns(query, ctx.orgId, input),
        );
        const text =
          `Question: ${result.question}\n\n` +
          `=== NORMALIZED RESULT ===\n` +
          result.normalized.rows
            .map((r) => Object.entries(r).map(([k, v]) => `${k}: ${v}`).join(' | '))
            .join('\n') +
          `\n\n=== DENORMALIZED RESULT (staging.flat_sales) ===\n` +
          result.denormalized.rows
            .map((r) => Object.entries(r).map(([k, v]) => `${k}: ${v}`).join(' | '))
            .join('\n') +
          `\n\n=== ANOMALIES DETECTED ===\n` +
          (result.anomalies.length === 0
            ? 'None'
            : result.anomalies.map((a, i) => `${i + 1}. ${a}`).join('\n'));
        return {
          content: [{ type: "text", text }],
          structuredContent: result,
        };
      } catch (error) {
        logSafeFailure("compare_designs", error);
        return {
          content: [{ type: "text", text: "The designs could not be compared. Please try again." }],
          structuredContent: { error: "compare_designs_failed" },
          isError: true,
        };
      }
    },
  );

  // --- Resource: schema://tables — system catalog snapshot ---
  server.registerResource(
    "schema",
    new ResourceTemplate("schema://tables", { list: undefined }),
    {
      title: "Database Schema",
      description:
        "System catalog: table names, columns, foreign keys, indexes",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      try {
        const result = await describeSchema(schemaQuery);
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify({
                tables: result.tables,
                tablesList: result.tablesList,
              }),
            },
          ],
        };
      } catch (error) {
        logSafeFailure("schema resource", error);
        throw new Error("Schema not available", { cause: error });
      }
    },
  );

  return server;
}