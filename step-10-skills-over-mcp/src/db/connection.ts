/**
 * Resolves the connection string for one tenant database.
 *
 * In production the Worker reaches Neon only through Hyperdrive bindings. In
 * local development and scripts, the `DATABASE_URL` fallbacks are used instead.
 * The enterprise tier has its own pair so the two databases can never be
 * confused.
 */

export type TenantBinding = "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE";

export interface DatabaseBindings {
  HYPERDRIVE?: { connectionString: string };
  HYPERDRIVE_ENTERPRISE?: { connectionString: string };
  DATABASE_URL?: string;
  ENTERPRISE_DATABASE_URL?: string;
}

export function resolveConnectionString(
  env: DatabaseBindings,
  binding: TenantBinding,
): string {
  const connectionString = resolveOptionalConnectionString(env, binding);
  if (!connectionString) {
    throw new Error(
      binding === "HYPERDRIVE_ENTERPRISE"
        ? "HYPERDRIVE_ENTERPRISE binding or ENTERPRISE_DATABASE_URL not set"
        : "HYPERDRIVE binding or DATABASE_URL not set",
    );
  }
  return connectionString;
}

export function resolveOptionalConnectionString(
  env: DatabaseBindings,
  binding: TenantBinding,
): string | null {
  if (binding === "HYPERDRIVE_ENTERPRISE") {
    return env.HYPERDRIVE_ENTERPRISE?.connectionString || env.ENTERPRISE_DATABASE_URL || null;
  }
  return env.HYPERDRIVE?.connectionString || env.DATABASE_URL || null;
}

/** Kept for the Step 06 tests and callers that only need the shared database. */
export function resolveDatabaseConnectionString(env: DatabaseBindings): string {
  return resolveConnectionString(env, "HYPERDRIVE");
}
