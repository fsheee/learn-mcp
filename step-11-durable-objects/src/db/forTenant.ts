import type { UserContext } from "../tenant";
import { transaction } from "./client";
import { asQueryExecutor } from "./query";
import type { TransactionRunner } from "./query";
import { bindingForTier } from "./tenantRouter";

export interface TenantDatabase {
  query: ReturnType<typeof asQueryExecutor>;
  runInTransaction: TransactionRunner;
}

/**
 * The shape of `forTenant`. Company modules accept a runner so their tests can
 * supply a fake that enforces the tenant boundary without a live database.
 */
export type TenantRunner = <T>(
  ctx: Pick<UserContext, "orgId" | "tier">,
  callback: (db: TenantDatabase) => Promise<T>,
) => Promise<T>;

/**
 * Runs a tool's database work as one company.
 *
 * The tier selects the shared or enterprise pool, and the company is set for
 * one transaction only, so a pooled connection never carries the previous
 * request's tenant. Tool code receives the same interface either way and never
 * learns which database it reached.
 */
export async function forTenant<T>(
  ctx: Pick<UserContext, "orgId" | "tier">,
  callback: (db: TenantDatabase) => Promise<T>,
): Promise<T> {
  if (!ctx.orgId) {
    throw new Error("Missing verified company context");
  }

  const binding = bindingForTier(ctx.tier);

  return transaction(async (client) => {
    await client.query(
      "SELECT set_config('app.tenant_id', $1, true)",
      [ctx.orgId],
    );

    return callback({
      query: asQueryExecutor(client),
      runInTransaction: async (run) => run(client),
    });
  }, binding);
}
