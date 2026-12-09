#!/usr/bin/env tsx
/**
 * Applies the same migrations to both tenant databases.
 *
 * Shared-tier companies live in the shared database, behind row-level
 * security. An enterprise company lives in its own database with the same
 * schema, so every migration must reach both or the two tiers drift apart.
 *
 * Usage (from the step folder):
 *   npx tsx scripts/migrate-all.ts
 *
 * Reads DATABASE_URL and ENTERPRISE_DATABASE_URL from .dev.vars. Both must be
 * owner connection strings, because migrations create roles and policies.
 */

import dotenv from "dotenv";
import { applyMigrations } from "./migrateLib";

dotenv.config({ path: ".dev.vars" });

const sharedUrl = process.env.DATABASE_URL;
const enterpriseUrl = process.env.ENTERPRISE_DATABASE_URL;

if (!sharedUrl) {
  console.error("ERROR: DATABASE_URL is not set in .dev.vars");
  process.exit(1);
}
if (!enterpriseUrl) {
  console.error(
    "ERROR: ENTERPRISE_DATABASE_URL is not set in .dev.vars.\n" +
      "Create the enterprise database in the step's Neon branch and copy its\n" +
      "connection string there. See TENANCY.md for the setup.",
  );
  process.exit(1);
}

// Run one after the other, not in parallel: the log stays readable and a
// failure in the shared database stops before the enterprise one changes.
try {
  await applyMigrations(sharedUrl, { label: "the shared database" });
  await applyMigrations(enterpriseUrl, { label: "the enterprise database" });
} catch (error) {
  console.error("Migration failed:", error);
  process.exit(1);
}
