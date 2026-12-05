#!/usr/bin/env tsx
/**
 * Migration runner for Neon Postgres.
 * Runs all .sql files in migrations/ (except _migrations.sql) in alphabetical order.
 * Tracks applied migrations in _migrations table.
 * Usage: DATABASE_URL=... tsx scripts/migrate.ts
 */

import { neon } from '@neondatabase/serverless';
import { readFileSync, readdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const MIGRATIONS_DIR = join(__dirname, '../migrations');

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('ERROR: DATABASE_URL environment variable not set');
  process.exit(1);
}

const sql = neon(databaseUrl);

async function ensureMigrationsTable(): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS _migrations (
      id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
}

async function getAppliedMigrations(): Promise<Set<string>> {
  const rows = await sql`SELECT id FROM _migrations ORDER BY id`;
  return new Set(rows.map((r: { id: string }) => r.id));
}

function splitStatements(content: string): string[] {
  // Split on semicolon followed by newline (handles our migration format)
  // Keeps statements that may span multiple lines
  return content
    .split(';\n')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.startsWith('--'));
}

async function runMigrations(): Promise<void> {
  console.log('🔄 Running migrations...');
  await ensureMigrationsTable();
  const applied = await getAppliedMigrations();

  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql') && f !== '_migrations.sql')
    .sort();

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

    try {
      await sql.begin(async (tx) => {
        for (const stmt of statements) {
          await tx.unsafe(stmt);
        }
        await tx`INSERT INTO _migrations (id) VALUES (${id})`;
      });
      console.log(`✅ Applied ${file}`);
      appliedCount++;
    } catch (error) {
      console.error(`❌ Failed to apply ${file}:`, error);
      throw error;
    }
  }

  if (appliedCount === 0) {
    console.log('All migrations already applied.');
  } else {
    console.log(`🎉 ${appliedCount} migration(s) applied successfully.`);
  }
}

runMigrations().catch((error) => {
  console.error('Migration failed:', error);
  process.exit(1);
});