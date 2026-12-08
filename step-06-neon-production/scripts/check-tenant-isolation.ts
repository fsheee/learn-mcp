import { readFileSync } from "node:fs";
import dotenv from "dotenv";
import { closePool, initDb } from "../src/db/client";
import { forTenant } from "../src/db/forTenant";
import type { UserContext } from "../src/tenant";
import {
  answerBusinessQuestion,
  getSalesSummary,
  compareDesigns,
} from "../src/tools/businessQuestions";
import {
  createOrder,
  getCustomer,
  getOrder,
  listCustomers,
  listOrders,
  listProducts,
  OrderValidationError,
} from "../src/tools/sales";

dotenv.config({ path: ".dev.vars" });

const [orgA, userA, orgB, userB] = process.argv.slice(2);
if (!orgA || !userA || !orgB || !userB || orgA === orgB) {
  throw new Error(
    "Usage: npm run test:tenant-isolation -- <orgA> <userA> <orgB> <userB>",
  );
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("DATABASE_URL is not set in .dev.vars");
}

const relations = [
  "public.company",
  "public.app_user",
  "public.category",
  "public.customer",
  "public.product",
  'public."order"',
  "public.order_item",
  "staging.flat_sales",
] as const;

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

const businessTools = [
  "list_customers",
  "get_customer",
  "list_products",
  "list_orders",
  "get_order",
  "answer_business_question",
  "get_sales_summary",
  "create_order",
  "compare_designs",
] as const;

function assertBusinessRoutesUseTenantHelper(): void {
  const serverSource = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
  const routes = serverSource.split(/(?=server\.registerTool\()/);

  for (const toolName of businessTools) {
    const route = routes.find((candidate) =>
      new RegExp(`^server\\.registerTool\\(\\s*["']${toolName}["']`).test(candidate),
    );
    if (!route || !/forTenant\s*\(\s*ctx/.test(route)) {
      throw new Error(`${toolName} is not registered through forTenant(ctx, ...)`);
    }
  }
}

function context(orgId: string, userId: string): UserContext {
  return {
    orgId,
    userId,
    email: "tenant-check@example.invalid",
    name: "Tenant check",
    role: "admin",
  };
}

function requireSameTenant(rows: Array<{ org_id: unknown }>, orgId: string, relation: string): void {
  if (rows.some((row) => row.org_id !== orgId)) {
    throw new Error(`RLS exposed another tenant through ${relation}`);
  }
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  return typeof error.code === "string" ? error.code : undefined;
}

async function checkTenant(
  orgId: string,
  userId: string,
  otherOrgId: string,
  otherUserId: string,
) {
  const otherTenant = await forTenant(
    context(otherOrgId, otherUserId),
    async ({ query }) => {
      const customers = await listCustomers(query, otherOrgId, { limit: 100, offset: 0 });
      const products = await listProducts(query, otherOrgId, { limit: 100, offset: 0 });
      const orders = await listOrders(query, otherOrgId, { limit: 100 });
      return {
        customerId: customers.customers[0]?.id,
        productId: products.products[0]?.id,
        orderId: orders.orders[0]?.id,
      };
    },
  );

  return forTenant(context(orgId, userId), async ({ query, runInTransaction }) => {
    const tableRows = new Map<string, Array<{ org_id: unknown }>>();
    for (const relation of relations) {
      const flagsRows = await query(
        `SELECT relrowsecurity, relforcerowsecurity
         FROM pg_class
         WHERE oid = $1::regclass`,
        [relation],
      );
      const flags = flagsRows[0];
      if (flags?.relrowsecurity !== true || flags.relforcerowsecurity !== true) {
        throw new Error(`RLS is not enabled and forced for ${relation}`);
      }

      const scopedRows = await query(`SELECT org_id FROM ${relation}`);
      requireSameTenant(scopedRows, orgId, relation);
      tableRows.set(relation, scopedRows);
    }

    if (!otherTenant.customerId || !otherTenant.productId) {
      throw new Error("The second tenant needs at least one customer and product for the matrix check");
    }

    const customers = await listCustomers(query, orgId, { limit: 100, offset: 0 });
    const products = await listProducts(query, orgId, { limit: 100, offset: 0 });
    const orders = await listOrders(query, orgId, { limit: 100 });
    if (customers.customers.some((row) => row.id === otherTenant.customerId)) {
      throw new Error("list_customers returned another tenant's customer");
    }
    if (products.products.some((row) => row.id === otherTenant.productId)) {
      throw new Error("list_products returned another tenant's product");
    }
    if (otherTenant.orderId) {
      if (orders.orders.some((row) => row.id === otherTenant.orderId)) {
        throw new Error("list_orders returned another tenant's order");
      }
      if (await getOrder(query, orgId, { orderId: otherTenant.orderId })) {
        throw new Error("get_order returned another tenant's order");
      }
    }
    if (await getCustomer(query, orgId, { customerId: otherTenant.customerId })) {
      throw new Error("get_customer returned another tenant's customer");
    }

    for (const question of questions) {
      await answerBusinessQuestion(query, orgId, { question });
    }
    for (const groupBy of ["month", "product", "customer"] as const) {
      await getSalesSummary(query, orgId, { groupBy });
    }
    for (const question of [
      "monthly_revenue",
      "top_customers_by_revenue",
      "top_products_by_units",
    ] as const) {
      await compareDesigns(query, orgId, { question });
    }

    try {
      await createOrder(
        runInTransaction,
        orgId,
        userId,
        {
          customerId: otherTenant.customerId,
          items: [{ productId: otherTenant.productId, quantity: 1 }],
        },
      );
      throw new Error("create_order accepted another tenant's customer");
    } catch (error) {
      if (!(error instanceof OrderValidationError) || error.code !== "customer_unavailable") {
        throw error;
      }
    }

    const insertPrivilege = await query(
      `SELECT has_table_privilege(current_user, 'public."order"', 'INSERT') AS allowed`,
    );
    if (insertPrivilege[0]?.allowed !== true) {
      throw new Error(
        "The connector role needs INSERT on public.order to verify WITH CHECK.",
      );
    }

    await query("SAVEPOINT rls_write_check");
    let writeErrorCode: string | undefined;
    try {
      await query(
        `INSERT INTO public."order" (
           org_id, id, customer_id, user_id, status, total_amount, currency
         ) VALUES ($1, -1, $2, $3, 'draft', 0, 'USD')`,
        [otherOrgId, otherTenant.customerId, otherUserId],
      );
    } catch (error) {
      writeErrorCode = getErrorCode(error);
    }
    await query("ROLLBACK TO SAVEPOINT rls_write_check");
    await query("RELEASE SAVEPOINT rls_write_check");
    if (writeErrorCode !== "42501") {
      throw new Error("RLS did not reject an insert for another tenant");
    }

    if ((tableRows.get("public.company") ?? []).length === 0) {
      throw new Error(`Company ${orgId} has no visible business-company row`);
    }

    return { tenant: orgId, tablesChecked: relations.length };
  });
}

assertBusinessRoutesUseTenantHelper();
initDb({ DATABASE_URL: databaseUrl });

try {
  const results = await Promise.all([
    checkTenant(orgA, userA, orgB, userB),
    checkTenant(orgB, userB, orgA, userA),
  ]);
  console.log("PASS: RLS and tenant-scoped tools isolated both companies.");
  console.log(results);
} finally {
  await closePool();
}
