#!/usr/bin/env tsx
/**
 * Applies all missing migrations to the enterprise database.
 *
 * The enterprise database was created fresh in Step 07 and only has:
 * - staging.flat_sales table (from 0000_staging_flat_sales)
 * - _migrations table with only 0000_staging_flat_sales recorded
 *
 * It needs the 1NF/2NF/3NF migrations (0002, 0003, 0004) which create the
 * business tables with company_id in their composite primary keys, then the
 * Step 07 migrations (0005-0009).
 *
 * The 0001_z_reconcile_step06_baseline.sql is a reconciliation migration that
 * assumes the Step 05 schema (without company_id in PKs) and upgrades it.
 * Since our 1NF/2NF/3NF migrations already have the correct schema, we skip
 * the baseline and just mark it as applied.
 *
 * Usage:
 *   npx tsx scripts/apply-enterprise-full.ts
 */

import dotenv from "dotenv";
dotenv.config({ path: ".dev.vars" });

import { Pool } from "pg";
import { readFileSync, readdirSync } from "node:fs";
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

type ScanState =
  | "normal"
  | "lineComment"
  | "blockComment"
  | "singleQuote"
  | "doubleQuote"
  | "dollarQuote";

function splitStatements(content: string): string[] {
  const normalized = content.replace(/\r\n/g, "\n");
  const statements: string[] = [];

  let current = "";
  let state: ScanState = "normal";
  let blockDepth = 0;
  let dollarTag = "";
  let hasCode = false;

  for (let i = 0; i < normalized.length; i++) {
    const char = normalized[i];
    const next = normalized[i + 1];

    if (state === "lineComment") {
      current += char;
      if (char === "\n") state = "normal";
      continue;
    }

    if (state === "blockComment") {
      current += char;
      if (char === "/" && next === "*") {
        blockDepth++;
        current += next;
        i++;
      } else if (char === "*" && next === "/") {
        blockDepth--;
        current += next;
        i++;
        if (blockDepth === 0) state = "normal";
      }
      continue;
    }

    if (state === "singleQuote") {
      current += char;
      if (char === "'" && next === "'") {
        current += next;
        i++;
      } else if (char === "'") {
        state = "normal";
      }
      continue;
    }

    if (state === "doubleQuote") {
      current += char;
      if (char === '"' && next === '"') {
        current += next;
        i++;
      } else if (char === '"') {
        state = "normal";
      }
      continue;
    }

    if (state === "dollarQuote") {
      if (normalized.startsWith(dollarTag, i)) {
        current += dollarTag;
        i += dollarTag.length - 1;
        state = "normal";
      } else {
        current += char;
      }
      continue;
    }

    if (char === "-" && next === "-") {
      state = "lineComment";
      current += char + next;
      i++;
      continue;
    }
    if (char === "/" && next === "*") {
      state = "blockComment";
      blockDepth = 1;
      current += char + next;
      i++;
      continue;
    }
    if (char === "'") {
      state = "singleQuote";
      current += char;
      hasCode = true;
      continue;
    }
    if (char === '"') {
      state = "doubleQuote";
      current += char;
      hasCode = true;
      continue;
    }
    if (char === "$") {
      if (next === "$") {
        state = "dollarQuote";
        dollarTag = "$$";
        current += "$$";
        i++;
        hasCode = true;
        continue;
      }
      const tag = /^\$[A-Za-z_][A-Za-z0-9_]*\$/.exec(normalized.slice(i));
      if (tag) {
        dollarTag = tag[0];
        state = "dollarQuote";
        current += dollarTag;
        i += dollarTag.length - 1;
        hasCode = true;
        continue;
      }
    }

    current += char;
    if (char === ";") {
      if (hasCode && current.trim().length > 0) statements.push(current.trim());
      current = "";
      hasCode = false;
      continue;
    }
    if (!/\s/.test(char)) hasCode = true;
  }

  if (hasCode && current.trim().length > 0) statements.push(current.trim());
  return statements;
}

async function applyMigrationFile(file: string, client: any, orgId: string) {
  const content = readFileSync(join(MIGRATIONS_DIR, file), "utf-8");
  const statements = splitStatements(content);
  if (statements.length === 0) {
    console.log(`⏭  Skipping ${file} (no executable statements)`);
    return false;
  }

  console.log(`📝 Applying ${file} (${statements.length} statements)...`);
  for (const statement of statements) {
    await client.query(statement);
  }
  return true;
}

async function main() {
  console.log("🔄 Applying full migration sequence to enterprise database...");

  try {
    // Check current state
    const tables = await pool.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name",
    );
    console.log("Current public tables:", tables.rows.map((r) => r.table_name));

    const migrations = await pool.query("SELECT id FROM _migrations ORDER BY id");
    console.log("Current migrations:", migrations.rows.map((r) => r.id));

    // Define the migration sequence to apply
    // We need: 0002, 0003, 0004 (create tables with correct schema), then 0005-0009
    // We also mark 0001_z_reconcile_step06_baseline as applied since it's not needed
    // (our 1NF/2NF/3NF migrations already have the correct schema from the start)

    const filesToApply = [
      "0002_1nf_atomic_values.sql",
      "0003_2nf_no_partial_dependencies.sql",
      "0004_3nf_no_transitive_dependencies.sql",
      "0005_seed_tenant_data.sql",
      "0006_connector_role.sql",
      "0007_org_id_row_level_security.sql",
      "0008_revoke_seed_function_public_execute.sql",
      "0009_tenancy.sql",
    ];

    // Also record these as applied (they were effectively done by the 1NF/2NF/3NF migrations)
    const migrationsToRecord = [
      "0001_z_reconcile_step06_baseline",
      "0002_1nf_atomic_values",
      "0003_2nf_no_partial_dependencies",
      "0004_3nf_no_transitive_dependencies",
    ];

    const appliedResult = await pool.query<{ id: string }>(
      `SELECT id FROM _migrations ORDER BY id`,
    );
    const applied = new Set(appliedResult.rows.map((row) => row.id));

    const client = await pool.connect();
    try {
      for (const file of filesToApply) {
        const id = file.replace(".sql", "");
        if (applied.has(id)) {
          console.log(`⏭  Skipping ${file} (already applied)`);
          continue;
        }

        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [
          "org_demo",
        ]);

        const didApply = await applyMigrationFile(file, client, "org_demo");

        if (didApply) {
          await client.query(`INSERT INTO _migrations (id) VALUES ($1)`, [id]);
          console.log(`✅ Applied ${file}`);
        } else {
          // Still record it if it had no statements
          await client.query(`INSERT INTO _migrations (id) VALUES ($1)`, [id]);
        }
        await client.query("COMMIT");
        applied.add(id);
      }

      // Also record the baseline migration as applied (since our 1NF/2NF/3NF migrations
      // already have the correct schema, the reconciliation is effectively done)
      for (const id of migrationsToRecord) {
        if (!applied.has(id)) {
          await client.query(`INSERT INTO _migrations (id) VALUES ($1)`, [id]);
          console.log(`📝 Recorded ${id} as applied`);
          applied.add(id);
        }
      }
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("❌ Migration failed:", error);
      throw error;
    } finally {
      client.release();
    }

    // Verify final state
    const newTables = await pool.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name",
    );
    console.log("\nFinal public tables:", newTables.rows.map((r) => r.table_name));

    const newMigrations = await pool.query("SELECT id FROM _migrations ORDER BY id");
    console.log("Final migrations:", newMigrations.rows.map((r) => r.id));

    console.log("\n🎉 Enterprise database migration complete!");
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});