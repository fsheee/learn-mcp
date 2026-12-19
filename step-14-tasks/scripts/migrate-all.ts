#!/usr/bin/env tsx
/**
 * Applies this step's Neon migrations to the shared and enterprise databases.
 *
 * Run from the step folder with `npm run migrate:all`.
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

const sharedUrl = process.env.DATABASE_URL;
const enterpriseUrl = process.env.ENTERPRISE_DATABASE_URL;

if (!sharedUrl) {
  console.error("ERROR: DATABASE_URL is not set in this step's .dev.vars");
  process.exitCode = 1;
} else if (!enterpriseUrl) {
  console.error(
    "ERROR: ENTERPRISE_DATABASE_URL is not set in this step's .dev.vars",
  );
  process.exitCode = 1;
} else {
  try {
    await applyMigrations(sharedUrl, { label: "the shared database" });
    await applyMigrations(enterpriseUrl, {
      label: "the enterprise database",
    });
  } catch (error) {
    console.error(
      "Migration failed:",
      safeMigrationErrorMessage(error, [sharedUrl, enterpriseUrl]),
    );
    process.exitCode = 1;
  }
}
