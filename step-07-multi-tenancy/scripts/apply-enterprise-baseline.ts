#!/usr/bin/env tsx
/**
 * Applies the Step 06 baseline migration (0001_z_reconcile_step06_baseline.sql)
 * to the enterprise database.
 *
 * This is needed because the enterprise database was created fresh in Step 07
 * and only has the staging.flat_sales table and the 0000_staging_flat_sales
 * migration record. It lacks the business tables (company, app_user, customer,
 * product, order, order_item) that Step 06 created.
 *
 * Usage:
 *   npx tsx scripts/apply-enterprise-baseline.ts
 *
 * Reads ENTERPRISE_DATABASE_URL from .dev.vars
 */

import dotenv from "dotenv";
dotenv.config({ path: ".dev.vars" });

import { Pool } from "pg";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const MIGRATIONS_DIR = join(__dirname, "../migrations");

const enterpriseUrl = process.env.ENTERPRISE_DATABASE_URL;
if (!enterpriseUrl) {
  console.error("ERROR: ENTERPRISE_DATABASE_URL not set in .dev.vars");
  process.exit(1);
}

const pool = new Pool({ connectionString: enterpriseUrl });

async function main() {
  console.log("🔄 Applying Step 06 baseline to enterprise database...");

  try {
    // First check current tables
    const tables = await pool.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name",
    );
    console.log("Current public tables:", tables.rows.map((r) => r.table_name));

    // Check _migrations state
    const migrations = await pool.query("SELECT id FROM _migrations ORDER BY id");
    console.log("Current migrations:", migrations.rows.map((r) => r.id));

    // Read the baseline migration file
    const baselineFile = "0001_z_reconcile_step06_baseline.sql";
    const content = readFileSync(join(MIGRATIONS_DIR, baselineFile), "utf-8");
    console.log(`📝 Applying ${baselineFile}...`);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", ["org_demo"]);

      // Execute the entire migration file as a single transaction
      // Since it's already properly structured with its own DO blocks, we can run it directly
      await client.query(content);

      await client.query(`INSERT INTO _migrations (id) VALUES ($1)`, [
        baselineFile.replace(".sql", ""),
      ]);
      await client.query("COMMIT");
      console.log(`✅ Applied ${baselineFile}`);
    } catch (error) {
      await client.query("ROLLBACK");
      console.error(`❌ Failed to apply ${baselineFile}:`, error);
      throw error;
    } finally {
      client.release();
    }

    // Verify the result
    const newTables = await pool.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name",
    );
    console.log("Tables after migration:", newTables.rows.map((r) => r.table_name));

    const newMigrations = await pool.query("SELECT id FROM _migrations ORDER BY id");
    console.log("Migrations after:", newMigrations.rows.map((r) => r.id));

    console.log("🎉 Enterprise baseline applied successfully!");
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});