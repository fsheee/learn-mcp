#!/usr/bin/env tsx
/**
 * Migration runner for Neon Postgres.
 * Runs all .sql files in migrations/ (except _migrations.sql) in alphabetical order.
 * Tracks applied migrations in _migrations table.
 * Usage: npx tsx scripts/migrate.ts [--only <migration-file>]
 *
 * Runs as the owner role (STEP06_PRODUCTION_DATABASE_URL), never as the
 * Worker's connector role: creating and altering roles, grants and policies
 * needs the owner. The connector role is what the Worker uses at run time.
 */

import { Pool } from 'pg';
import { readFileSync, readdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import dotenv from "dotenv";

dotenv.config({ path: ".dev.vars" });
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const MIGRATIONS_DIR = join(__dirname, '../migrations');

const databaseUrl = process.env.STEP06_PRODUCTION_DATABASE_URL;
if (!databaseUrl) {
  console.error('ERROR: STEP06_PRODUCTION_DATABASE_URL is not set in .dev.vars');
  console.error(
    'Migrations must run as the owner role. DATABASE_URL belongs to the Worker connector role and cannot create or alter roles, grants or policies.',
  );
  process.exit(1);
}

const migrationArgs = process.argv.slice(2);
const onlyMigration = migrationArgs[0] === '--only' ? migrationArgs[1] : undefined;
if (
  migrationArgs.length > (onlyMigration ? 2 : 0) ||
  (migrationArgs.length > 0 && !onlyMigration)
) {
  throw new Error('Usage: tsx scripts/migrate.ts [--only <migration-file>]');
}

const migrationOrgId = process.env.MIGRATION_ORG_ID ?? 'org_demo';
const pool = new Pool({ connectionString: databaseUrl });

async function ensureMigrationsTable(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

async function getAppliedMigrations(): Promise<Set<string>> {
  const result = await pool.query(`SELECT id FROM _migrations ORDER BY id`);
  return new Set(result.rows.map((r: { id: string }) => r.id));
}

type ScanState =
  | 'normal'
  | 'lineComment'
  | 'blockComment'
  | 'singleQuote'
  | 'doubleQuote'
  | 'dollarQuote';

/**
 * Splits a migration file on statement-ending semicolons.
 *
 * A semicolon only ends a statement in normal SQL text, never inside a line
 * comment (`-- ... ; ...`), a block comment, a quoted string/identifier or a
 * dollar-quoted function body. The previous version also split on semicolons
 * inside `--` comments, which produced invalid SQL.
 */
function splitStatements(content: string): string[] {
  const normalized = content.replace(/\r\n/g, '\n');
  const statements: string[] = [];

  let current = '';
  let state: ScanState = 'normal';
  let blockDepth = 0;
  let dollarTag = '';
  // True once the current chunk contains something other than whitespace and
  // comments, so comment-only chunks are not sent to PostgreSQL.
  let hasCode = false;

  for (let i = 0; i < normalized.length; i++) {
    const char = normalized[i];
    const next = normalized[i + 1];

    if (state === 'lineComment') {
      current += char;
      if (char === '\n') state = 'normal';
      continue;
    }

    if (state === 'blockComment') {
      current += char;
      // PostgreSQL block comments can nest.
      if (char === '/' && next === '*') {
        blockDepth++;
        current += next;
        i++;
      } else if (char === '*' && next === '/') {
        blockDepth--;
        current += next;
        i++;
        if (blockDepth === 0) state = 'normal';
      }
      continue;
    }

    if (state === 'singleQuote') {
      current += char;
      if (char === "'" && next === "'") {
        current += next;
        i++;
      } else if (char === "'") {
        state = 'normal';
      }
      continue;
    }

    if (state === 'doubleQuote') {
      current += char;
      if (char === '"' && next === '"') {
        current += next;
        i++;
      } else if (char === '"') {
        state = 'normal';
      }
      continue;
    }

    if (state === 'dollarQuote') {
      if (normalized.startsWith(dollarTag, i)) {
        current += dollarTag;
        i += dollarTag.length - 1;
        state = 'normal';
      } else {
        current += char;
      }
      continue;
    }

    // Normal SQL text.
    if (char === '-' && next === '-') {
      state = 'lineComment';
      current += char + next;
      i++;
      continue;
    }
    if (char === '/' && next === '*') {
      state = 'blockComment';
      blockDepth = 1;
      current += char + next;
      i++;
      continue;
    }
    if (char === "'") {
      state = 'singleQuote';
      current += char;
      hasCode = true;
      continue;
    }
    if (char === '"') {
      state = 'doubleQuote';
      current += char;
      hasCode = true;
      continue;
    }
    if (char === '$') {
      if (next === '$') {
        state = 'dollarQuote';
        dollarTag = '$$';
        current += '$$';
        i++;
        hasCode = true;
        continue;
      }
      // Tagged dollar quote: $tag$ ... $tag$
      const tag = /^\$[A-Za-z_][A-Za-z0-9_]*\$/.exec(normalized.slice(i));
      if (tag) {
        dollarTag = tag[0];
        state = 'dollarQuote';
        current += dollarTag;
        i += dollarTag.length - 1;
        hasCode = true;
        continue;
      }
    }

    current += char;
    if (char === ';') {
      if (hasCode && current.trim().length > 0) statements.push(current.trim());
      current = '';
      hasCode = false;
      continue;
    }
    if (!/\s/.test(char)) hasCode = true;
  }

  if (hasCode && current.trim().length > 0) statements.push(current.trim());

  // Debug: log the statements
  console.log(`  Split into ${statements.length} statements:`);
  statements.forEach((stmt, i) => {
    console.log(`  [${i}] ${stmt.substring(0, 80)}${stmt.length > 80 ? '...' : ''}`);
  });

  return statements;
}

async function runMigrations(): Promise<void> {
  console.log('🔄 Running migrations...');

  // Fail loudly if someone points the runner at the Worker's connector role:
  // it cannot create roles, change grants or own the schema changes.
  const { rows: identity } = await pool.query<{ current_user: string }>(
    'SELECT current_user',
  );
  if (identity[0]?.current_user === 'stockroom_step06_connector') {
    throw new Error(
      'Refusing to run migrations as stockroom_step06_connector; set STEP06_PRODUCTION_DATABASE_URL to the owner role',
    );
  }

  await ensureMigrationsTable();
  const applied = await getAppliedMigrations();

  const allFiles = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql') && f !== '_migrations.sql')
    .sort();
  const files = onlyMigration
    ? allFiles.filter((file) => file === onlyMigration || file.replace('.sql', '') === onlyMigration)
    : allFiles;

  if (onlyMigration && files.length !== 1) {
    throw new Error(`Migration file not found: ${onlyMigration}`);
  }

  if (files.length === 0) {
    console.log('No migration files found.');
    return;
  }

  let appliedCount = 0;
  for (const file of files) {
    const id = file.replace('.sql', '');
    if (applied.has(id)) {
      console.log(`⏭  Skipping ${file} (already applied)`);
      continue;
    }

    const content = readFileSync(join(MIGRATIONS_DIR, file), 'utf-8');
    const statements = splitStatements(content);

    if (statements.length === 0) {
      console.log(`⏭  Skipping ${file} (no executable statements)`);
      continue;
    }

    console.log(`📝 Applying ${file} (${statements.length} statements)...`);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT set_config('app.tenant_id', $1, true)",
        [migrationOrgId],
      );
      for (const stmt of statements) {
        await client.query(stmt);
      }
      await client.query(`INSERT INTO _migrations (id) VALUES ($1)`, [id]);
      const appliedAfterMigration = await client.query<{ id: string }>(
        'SELECT id FROM _migrations',
      );
      await client.query('COMMIT');
      for (const row of appliedAfterMigration.rows) {
        applied.add(row.id);
      }
      console.log(`✅ Applied ${file}`);
      appliedCount++;
    } catch (error) {
      await client.query('ROLLBACK');
      console.error(`❌ Failed to apply ${file}:`, error);
      throw error;
    } finally {
      client.release();
    }
  }

  if (appliedCount === 0) {
    console.log('All migrations already applied.');
  } else {
    console.log(`🎉 ${appliedCount} migration(s) applied successfully.`);
  }

  await pool.end();
}

runMigrations().catch((error) => {
  console.error('Migration failed:', error);
  process.exit(1);
});