/**
 * The live tenant-isolation matrix.
 *
 * It runs the same checks against the shared database and, when the enterprise
 * database is configured, against the enterprise database. For each pair of
 * companies it proves four things:
 *
 *   1. Row-level security is enabled *and forced* on every business table.
 *   2. A tenant context sees only its own rows, even with no WHERE clause.
 *   3. The tools refuse another company's customer, product and order.
 *   4. A write for another company is rejected by PostgreSQL with 42501.
 *
 * The offline `npm test` suite covers the application guards. This script
 * covers the database policies, which a fake cannot prove.
 *
 * Usage (from the step folder):
 *   npm run test:tenant-isolation:live -- <sharedOrgA> <sharedUserA> <sharedOrgB> <sharedUserB> \
 *     [--enterprise <entOrgA> <entUserA> <entOrgB> <entUserB>]
 *
 * The connection strings must be roles that RLS applies to (no BYPASSRLS) and
 * that may INSERT on public.company, so the write check is meaningful. The
 * enterprise probe companies are seeded and removed by this script; never point
 * it at companies that hold real data.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import dotenv from "dotenv";
import { Pool } from "pg";
import { closePools, initDb } from "../src/db/client";
import { forTenant } from "../src/db/forTenant";
import type { TenantTier, UserContext } from "../src/tenant";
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

// --- Arguments -------------------------------------------------------------

const argv = process.argv.slice(2);
const enterpriseFlag = argv.indexOf("--enterprise");
const positional = enterpriseFlag === -1 ? argv : argv.slice(0, enterpriseFlag);
const enterpriseArgs =
  enterpriseFlag === -1 ? [] : argv.slice(enterpriseFlag + 1);

const [sharedOrgA, sharedUserA, sharedOrgB, sharedUserB] = positional;
if (!sharedOrgA || !sharedUserA || !sharedOrgB || !sharedUserB || sharedOrgA === sharedOrgB) {
  throw new Error(
    "Usage: npm run test:tenant-isolation:live -- <sharedOrgA> <sharedUserA> <sharedOrgB> <sharedUserB> [--enterprise <orgA> <userA> <orgB> <userB>]",
  );
}

let enterprisePair:
  | { orgA: string; userA: string; orgB: string; userB: string }
  | undefined;

if (enterpriseFlag !== -1) {
  const [orgA, userA, orgB, userB] = enterpriseArgs;
  if (!orgA || !userA || !orgB || !userB || orgA === orgB) {
    throw new Error(
      "After --enterprise, give four values: <orgA> <userA> <orgB> <userB>",
    );
  }
  enterprisePair = { orgA, userA, orgB, userB };
}

// --- Configuration ---------------------------------------------------------

const sharedUrl = process.env.DATABASE_URL;
if (!sharedUrl) {
  throw new Error("DATABASE_URL is not set in .dev.vars");
}

const enterpriseUrl = process.env.ENTERPRISE_DATABASE_URL;
if (enterprisePair && !enterpriseUrl) {
  throw new Error(
    "ENTERPRISE_DATABASE_URL is not set in .dev.vars, but --enterprise was given",
  );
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

// --- Helpers ---------------------------------------------------------------

function assertBusinessRoutesUseTenantHelper(): void {
  const serverSource = readFileSync(
    new URL("../src/server.ts", import.meta.url),
    "utf8",
  );
  const routes = serverSource.split(/(?=server\.registerTool\()/);

  for (const toolName of businessTools) {
    const route = routes.find((candidate) =>
      new RegExp(`^server\\.registerTool\\(\\s*["']${toolName}["']`).test(
        candidate,
      ),
    );
    if (!route || !/forTenant\s*\(\s*ctx/.test(route)) {
      throw new Error(
        `${toolName} is not registered through forTenant(ctx, ...)`,
      );
    }
  }
}

function context(orgId: string, userId: string, tier: TenantTier): UserContext {
  return {
    orgId,
    userId,
    email: "tenant-check@example.invalid",
    name: "Tenant check",
    role: "admin",
    tier,
    requestId: `tenant-check-${orgId}`,
  };
}

function requireSameTenant(
  rows: Array<{ org_id: unknown }>,
  orgId: string,
  relation: string,
): void {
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

/**
 * Seeds one probe company with a customer, product and order in the enterprise
 * database. Rows are written under the probe company's own tenant context, so
 * the seeding obeys the same policies as a real request.
 */
async function seedEnterpriseProbe(
  pool: Pool,
  orgId: string,
  userId: string,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

    await client.query(
      `INSERT INTO public.company (id, name, slug)
       VALUES ($1, $2, $1)
       ON CONFLICT (id) DO NOTHING`,
      [orgId, `Enterprise probe ${orgId}`],
    );

    await client.query(
      `INSERT INTO public.app_user (id, org_id, email, name, role)
       VALUES ($1, $2, $3, 'Probe user', 'admin')
       ON CONFLICT (org_id, id) DO NOTHING`,
      [userId, orgId, `${userId}@probe.invalid`],
    );

    const customer = await client.query<{ id: string }>(
      `INSERT INTO public.customer (org_id, name, email, tier)
       VALUES ($1, $2, $3, 'standard')
       RETURNING id`,
      [orgId, `Probe customer ${orgId}`, `${orgId}@probe.invalid`],
    );
    const product = await client.query<{ id: string }>(
      `INSERT INTO public.product (org_id, sku, name, unit_price, category)
       VALUES ($1, $2, $3, 10, 'probe')
       RETURNING id`,
      [orgId, `PROBE-${orgId}`, `Probe product ${orgId}`],
    );
    const order = await client.query<{ id: string }>(
      `INSERT INTO public."order"
         (org_id, customer_id, user_id, status, total_amount, currency, ordered_at)
       VALUES ($1, $2, $3, 'confirmed', 10, 'USD', NOW())
       RETURNING id`,
      [orgId, customer.rows[0]?.id, userId],
    );
    await client.query(
      `INSERT INTO public.order_item (org_id, order_id, product_id, quantity, unit_price)
       VALUES ($1, $2, $3, 1, 10)`,
      [orgId, order.rows[0]?.id, product.rows[0]?.id],
    );

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Removes every row of a probe company from the enterprise database. Only ever
 * called for the `--enterprise` companies the script itself seeded.
 */
async function cleanupEnterpriseProbe(
  pool: Pool,
  orgId: string,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    for (const statement of [
      `DELETE FROM public.order_item WHERE org_id = $1`,
      `DELETE FROM public."order" WHERE org_id = $1`,
      `DELETE FROM public.product WHERE org_id = $1`,
      `DELETE FROM public.customer WHERE org_id = $1`,
      `DELETE FROM public.app_user WHERE org_id = $1`,
      `DELETE FROM public.company WHERE id = $1`,
    ]) {
      await client.query(statement, [orgId]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// --- The matrix ------------------------------------------------------------

async function checkTenant(
  orgId: string,
  userId: string,
  otherOrgId: string,
  otherUserId: string,
  tier: TenantTier,
) {
  const otherTenant = await forTenant(
    context(otherOrgId, otherUserId, tier),
    async ({ query }) => {
      const customers = await listCustomers(query, otherOrgId, {
        limit: 100,
        offset: 0,
      });
      const products = await listProducts(query, otherOrgId, {
        limit: 100,
        offset: 0,
      });
      const orders = await listOrders(query, otherOrgId, { limit: 100 });
      return {
        customerId: customers.customers[0]?.id,
        productId: products.products[0]?.id,
        orderId: orders.orders[0]?.id,
      };
    },
  );

  return forTenant(
    context(orgId, userId, tier),
    async ({ query, runInTransaction }) => {
      const database = await query("SELECT current_database() AS name");

      const tableRows = new Map<string, Array<{ org_id: unknown }>>();
      for (const relation of relations) {
        const flagsRows = await query(
          `SELECT relrowsecurity, relforcerowsecurity
           FROM pg_class
           WHERE oid = $1::regclass`,
          [relation],
        );
        const flags = flagsRows[0];
        if (
          flags?.relrowsecurity !== true ||
          flags.relforcerowsecurity !== true
        ) {
          throw new Error(`RLS is not enabled and forced for ${relation}`);
        }

        const scopedRows = await query(`SELECT org_id FROM ${relation}`);
        requireSameTenant(scopedRows, orgId, relation);
        tableRows.set(relation, scopedRows);
      }

      if (!otherTenant.customerId || !otherTenant.productId) {
        throw new Error(
          "The second tenant needs at least one customer and product for the matrix check",
        );
      }

      const customers = await listCustomers(query, orgId, {
        limit: 100,
        offset: 0,
      });
      const products = await listProducts(query, orgId, {
        limit: 100,
        offset: 0,
      });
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
      if (
        await getCustomer(query, orgId, { customerId: otherTenant.customerId })
      ) {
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
        await createOrder(runInTransaction, orgId, userId, {
          customerId: otherTenant.customerId,
          items: [{ productId: otherTenant.productId, quantity: 1 }],
        });
        throw new Error("create_order accepted another tenant's customer");
      } catch (error) {
        if (
          !(error instanceof OrderValidationError) ||
          error.code !== "customer_unavailable"
        ) {
          throw error;
        }
      }

      const insertPrivilege = await query(
        "SELECT has_table_privilege(current_user, 'public.company', 'INSERT') AS allowed",
      );
      if (insertPrivilege[0]?.allowed !== true) {
        throw new Error(
          "Use a development database role with INSERT on public.company to verify WITH CHECK.",
        );
      }

      await query("SAVEPOINT rls_write_check");
      let writeErrorCode: string | undefined;
      try {
        const probeId = `rls-probe-${randomUUID()}`;
        await query(
          "INSERT INTO public.company (id, name, slug) VALUES ($1, $2, $3)",
          [probeId, "RLS probe", probeId],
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
        throw new Error(
          `Company ${orgId} has no visible business-company row`,
        );
      }

      return {
        tier,
        tenant: orgId,
        database: String(database[0]?.name ?? "unknown"),
        tablesChecked: relations.length,
      };
    },
  );
}

// --- Run -------------------------------------------------------------------

assertBusinessRoutesUseTenantHelper();
initDb({ DATABASE_URL: sharedUrl, ENTERPRISE_DATABASE_URL: enterpriseUrl });

let enterprisePool: Pool | undefined;

try {
  const sharedResults = await Promise.all([
    checkTenant(sharedOrgA, sharedUserA, sharedOrgB, sharedUserB, "shared"),
    checkTenant(sharedOrgB, sharedUserB, sharedOrgA, sharedUserA, "shared"),
  ]);
  console.log("PASS: shared database isolated both companies.");
  console.log(sharedResults);

  if (enterprisePair && enterpriseUrl) {
    enterprisePool = new Pool({ connectionString: enterpriseUrl });
    const probes = [enterprisePair.orgA, enterprisePair.orgB];

    try {
      // Clear anything a previous failed run left behind, then seed fresh
      // probe companies so the matrix always has two populated tenants.
      for (const orgId of probes) {
        await cleanupEnterpriseProbe(enterprisePool, orgId);
      }
      await seedEnterpriseProbe(
        enterprisePool,
        enterprisePair.orgA,
        enterprisePair.userA,
      );
      await seedEnterpriseProbe(
        enterprisePool,
        enterprisePair.orgB,
        enterprisePair.userB,
      );

      const enterpriseResults = await Promise.all([
        checkTenant(
          enterprisePair.orgA,
          enterprisePair.userA,
          enterprisePair.orgB,
          enterprisePair.userB,
          "enterprise",
        ),
        checkTenant(
          enterprisePair.orgB,
          enterprisePair.userB,
          enterprisePair.orgA,
          enterprisePair.userA,
          "enterprise",
        ),
      ]);
      console.log("PASS: enterprise database isolated both companies.");
      console.log(enterpriseResults);

      if (
        sharedResults[0]?.database === enterpriseResults[0]?.database
      ) {
        throw new Error(
          "The enterprise tier reached the same database as the shared tier; the router is not using HYPERDRIVE_ENTERPRISE",
        );
      }
    } finally {
      for (const orgId of probes) {
        await cleanupEnterpriseProbe(enterprisePool, orgId);
      }
    }
  } else {
    console.log(
      "Skipped the enterprise database. Pass --enterprise <orgA> <userA> <orgB> <userB> to check it.",
    );
  }
} finally {
  await enterprisePool?.end();
  await closePools();
}
