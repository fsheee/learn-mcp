import type { UserContext } from "../tenant";
import { transaction } from "./client";
import { asQueryExecutor } from "./query";
import type { TransactionRunner } from "./query";

export interface TenantDatabase {
  query: ReturnType<typeof asQueryExecutor>;
  runInTransaction: TransactionRunner;
}

export async function forTenant<T>(
  ctx: Pick<UserContext, "orgId">,
  callback: (db: TenantDatabase) => Promise<T>,
): Promise<T> {
  if (!ctx.orgId) {
    throw new Error("Missing verified company context");
  }

  return transaction(async (client) => {
    await client.query(
      "SELECT set_config('app.tenant_id', $1, true)",
      [ctx.orgId],
    );

    return callback({
      query: asQueryExecutor(client),
      runInTransaction: async (run) => run(client),
    });
  });
}
