import type { TenantTier } from "../tenant";
import { transaction } from "./client";

/**
 * Reads the caller's own row from the tenant registry.
 *
 * The registry lives in the shared database because it has to be reachable
 * before the router knows which database the company uses. RLS still applies:
 * the company is set for this one transaction, so a caller can only see its own
 * row. A missing row means a new company on the shared tier. Any other failure
 * is thrown, never turned into a silent fallback to shared.
 */
export async function readTenantTier(orgId: string): Promise<TenantTier> {
  return transaction(async (client) => {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

    const result = await client.query<{ tier: string }>(
      "SELECT tier FROM public.tenants WHERE org_id = $1",
      [orgId],
    );

    if (result.rowCount === 0) return "shared";

    const tier = result.rows[0]?.tier;
    if (tier !== "shared" && tier !== "enterprise") {
      throw new Error("The tenant registry contains an unknown isolation tier");
    }
    return tier;
  });
}
