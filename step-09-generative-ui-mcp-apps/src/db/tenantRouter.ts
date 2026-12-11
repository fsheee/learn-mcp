import type { TenantTier } from "../tenant";
import type { TenantBinding } from "./connection";

/**
 * The one place that turns a company's isolation tier into a database binding.
 * Tools never call this directly; they call `forTenant(ctx, ...)`.
 */
export function bindingForTier(tier: TenantTier): TenantBinding {
  switch (tier) {
    case "shared":
      return "HYPERDRIVE";
    case "enterprise":
      return "HYPERDRIVE_ENTERPRISE";
    default:
      // A tier the server does not understand must fail closed, not fall back
      // to the shared database.
      throw new Error("Unknown tenant isolation tier");
  }
}
