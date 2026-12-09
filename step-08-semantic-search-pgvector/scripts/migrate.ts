#!/usr/bin/env tsx
/**
 * Applies the Neon migrations to one database.
 *
 * Usage (from the step folder):
 *   npx tsx scripts/migrate.ts [--only <migration-file>]
 *
 * It reads DATABASE_URL from .dev.vars, which must be the owner's connection
 * string: migrations create roles and policies, which the Worker's connector
 * role is not allowed to do. Use `npm run migrate:all` to migrate the shared
 * and enterprise databases in one go.
 */

import dotenv from "dotenv";
import { applyMigrations } from "./migrateLib";

dotenv.config({ path: ".dev.vars" });

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("ERROR: DATABASE_URL environment variable not set");
  process.exit(1);
}

const args = process.argv.slice(2);
const only = args[0] === "--only" ? args[1] : undefined;
if (args.length > (only ? 2 : 0) || (args.length > 0 && !only)) {
  throw new Error("Usage: tsx scripts/migrate.ts [--only <migration-file>]");
}

applyMigrations(databaseUrl, { only, label: "the shared database" }).catch(
  (error) => {
    console.error("Migration failed:", error);
    process.exit(1);
  },
);
