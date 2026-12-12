#!/usr/bin/env tsx
/**
 * Applies this step's Neon migrations to the shared database.
 *
 * Run from the step folder with `npm run migrate`.
 */

import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import {
  applyMigrations,
  safeMigrationErrorMessage,
} from "./migrateLib";

dotenv.config({
  path: fileURLToPath(new URL("../.dev.vars", import.meta.url)),
  override: true,
});

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("ERROR: DATABASE_URL is not set in this step's .dev.vars");
  process.exitCode = 1;
} else {
  const args = process.argv.slice(2);
  const only = args[0] === "--only" ? args[1] : undefined;
  if (args.length > (only ? 2 : 0) || (args.length > 0 && !only)) {
    console.error("Usage: npm run migrate -- [--only <migration-file>]");
    process.exitCode = 1;
  } else {
    try {
      await applyMigrations(databaseUrl, {
        only,
        label: "the shared database",
      });
    } catch (error) {
      console.error(
        "Migration failed:",
        safeMigrationErrorMessage(error, [databaseUrl]),
      );
      process.exitCode = 1;
    }
  }
}
