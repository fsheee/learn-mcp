#!/usr/bin/env tsx
/**
 * Migration runner for Neon Postgres.
 * Runs all .sql files in migrations/ (except _migrations.sql) in alphabetical order.
 * Tracks applied migrations in _migrations table.
 * Usage: DATABASE_URL=... tsx scripts/migrate.ts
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

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('ERROR: DATABASE_URL environment variable not set');
  process.exit(1);
}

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

function splitStatements(content: string): string[] {
  // Normalize line endings first
  const normalized = content.replace(/\r\n/g, '\n');

  // Smart splitter that handles PostgreSQL dollar-quoted strings ($$ ... $$)
  const statements: string[] = [];
  let current = '';
  let inDollarQuote = false;
  let dollarQuoteTag = '';

  for (let i = 0; i < normalized.length; i++) {
    const char = normalized[i];
    const nextChar = normalized[i + 1];

    // Check for dollar quote start/end ($$ or $tag$)
    if (!inDollarQuote && char === '$' && nextChar === '$') {
      inDollarQuote = true;
      dollarQuoteTag = '$$';
      current += '$$';
      i++; // skip next char
      continue;
    } else if (!inDollarQuote && char === '$' && nextChar && nextChar.match(/[a-zA-Z_]/)) {
      // Potential tagged dollar quote like $tag$
      let tagEnd = i + 2;
      while (tagEnd < normalized.length && normalized[tagEnd] !== '$') {
        tagEnd++;
      }
      if (tagEnd < normalized.length && normalized[tagEnd] === '$') {
        // Found $tag$
        const tag = normalized.substring(i, tagEnd + 1);
        inDollarQuote = true;
        dollarQuoteTag = tag;
        current += tag;
        i = tagEnd;
        continue;
      }
    } else if (inDollarQuote && char === '$' && nextChar === '$' && dollarQuoteTag === '$$') {
      // End of $$ quote
      inDollarQuote = false;
      current += '$$';
      i++;
      continue;
    } else if (inDollarQuote && char === '$' && dollarQuoteTag !== '$$') {
      // Check for end of tagged dollar quote
      if (normalized.startsWith(dollarQuoteTag, i)) {
        inDollarQuote = false;
        current += dollarQuoteTag;
        i += dollarQuoteTag.length - 1;
        continue;
      }
    }

    current += char;

    // Check for statement terminator (semicolon) outside dollar quotes
    if (char === ';' && !inDollarQuote) {
      const trimmed = current.trim();
      if (trimmed.length > 0) {
        // Check if it's only comments
        const lines = trimmed.split('\n');
        const nonCommentLines = lines.filter(l => l.trim().length > 0 && !l.trim().startsWith('--'));
        if (nonCommentLines.length > 0) {
          statements.push(trimmed);
        }
      }
      current = '';
    }
  }

  // Handle any remaining content
  if (current.trim().length > 0) {
    const trimmed = current.trim();
    const lines = trimmed.split('\n');
    const nonCommentLines = lines.filter(l => l.trim().length > 0 && !l.trim().startsWith('--'));
    if (nonCommentLines.length > 0) {
      statements.push(trimmed);
    }
  }

  // Debug: log the statements
  console.log(`  Split into ${statements.length} statements:`);
  statements.forEach((stmt, i) => {
    console.log(`  [${i}] ${stmt.substring(0, 80)}${stmt.length > 80 ? '...' : ''}`);
  });

  return statements;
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

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const stmt of statements) {
        await client.query(stmt);
      }
      await client.query(`INSERT INTO _migrations (id) VALUES ($1)`, [id]);
      await client.query('COMMIT');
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