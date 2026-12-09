/**
 * The Neon migration runner, as a library.
 *
 * `scripts/migrate.ts` applies it to one database and `scripts/migrate-all.ts`
 * applies it to the shared database and the enterprise database, so both run
 * exactly the same files in the same order. Keeping the SQL splitter here means
 * the tricky parts (comments, quoted strings, dollar-quoted bodies) are written
 * once.
 */

import { Pool } from "pg";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = join(HERE, "../migrations");

type ScanState =
  | "normal"
  | "lineComment"
  | "blockComment"
  | "singleQuote"
  | "doubleQuote"
  | "dollarQuote";

/**
 * Splits a migration file on statement-ending semicolons.
 *
 * A semicolon only ends a statement in normal SQL text, never inside a line
 * comment (`-- ... ; ...`), a block comment, a quoted string/identifier or a
 * dollar-quoted function body.
 *
 * Dollar-quoted strings in PostgreSQL work as follows:
 * - Opening: $tag$ (where tag can be empty for $$)
 * - Closing: $tag$ (same tag)
 * - DIFFERENT tags can nest: $outer$ ... $inner$ ... $inner$ ... $outer$
 * - SAME tag cannot nest: the first closing $tag$ ends the current string
 *
 * We track a stack of open dollar tags. When we see a dollar tag:
 * - If not in dollar-quote mode: push tag, enter dollar-quote mode
 * - If in dollar-quote mode and tag matches top of stack: pop, exit if empty
 * - If in dollar-quote mode and tag differs from top: push (nest with different tag)
 * - If in dollar-quote mode and tag matches top but we're already inside: this is the closing tag (pop)
 *
 * A semicolon splits only when the stack is empty (not inside any dollar-quoted region).
 */
export function splitStatements(content: string): string[] {
  const normalized = content.replace(/\r\n/g, "\n");
  const statements: string[] = [];

  let current = "";
  let state: ScanState = "normal";
  let blockDepth = 0;
  // Stack of open dollar tags (e.g. "$$", "$tag$")
  const dollarTagStack: string[] = [];
  // True once the current chunk contains something other than whitespace and
  // comments, so comment-only chunks are not sent to PostgreSQL.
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
      // In dollar-quoted state: check for dollar tag at current position
      const tagMatch = char === "$"
        ? (next === "$"
            ? "$$"
            : /^\$[A-Za-z_][A-Za-z0-9_]*\$/.exec(normalized.slice(i))?.[0])
        : null;

      if (tagMatch) {
        const topTag = dollarTagStack[dollarTagStack.length - 1];
        if (tagMatch === topTag) {
          // Closing tag for current level
          current += tagMatch;
          i += tagMatch.length - 1;
          dollarTagStack.pop();
          if (dollarTagStack.length === 0) {
            state = "normal";
          }
        } else {
          // Different tag - nested dollar quote
          dollarTagStack.push(tagMatch);
          current += tagMatch;
          i += tagMatch.length - 1;
        }
      } else {
        current += char;
      }
      continue;
    }

    // Normal SQL text.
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
      // Check for dollar quote opening
      if (next === "$") {
        state = "dollarQuote";
        dollarTagStack.push("$$");
        current += "$$";
        i++;
        hasCode = true;
        continue;
      }
      const tag = /^\$[A-Za-z_][A-Za-z0-9_]*\$/.exec(normalized.slice(i));
      if (tag) {
        state = "dollarQuote";
        dollarTagStack.push(tag[0]);
        current += tag[0];
        i += tag[0].length - 1;
        hasCode = true;
        continue;
      }
    }

    current += char;
    if (char === ";") {
      // Only split on semicolon if we're not inside any dollar-quoted string
      if (dollarTagStack.length === 0) {
        if (hasCode && current.trim().length > 0) statements.push(current.trim());
        current = "";
        hasCode = false;
        continue;
      }
    }
    if (!/\s/.test(char)) hasCode = true;
  }

  if (hasCode && current.trim().length > 0) statements.push(current.trim());

  return statements;
}

export interface MigrationOptions {
  /** Directory holding the .sql files. Defaults to the step's migrations/. */
  migrationsDir?: string;
  /** Apply only this file (with or without the .sql suffix). */
  only?: string;
  /** The tenant the runner sets for migrations that seed tenant-scoped rows. */
  orgId?: string;
  /** Label used in log lines. Never pass a connection string. */
  label?: string;
}

/**
 * Applies every pending migration to one database and records each in
 * `_migrations`. Migrations run one file per transaction with the tenant set,
 * so a failure leaves that file unapplied and the next run retries it.
 *
 * Returns the number of files applied. The caller owns the connection string
 * and must never log it.
 */
export async function applyMigrations(
  databaseUrl: string,
  options: MigrationOptions = {},
): Promise<number> {
  const migrationsDir = options.migrationsDir ?? MIGRATIONS_DIR;
  const orgId = options.orgId ?? process.env.MIGRATION_ORG_ID ?? "org_demo";
  const label = options.label ?? "database";

  const pool = new Pool({ connectionString: databaseUrl });

  try {
    console.log(`🔄 Running migrations on ${label}...`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS _migrations (
        id TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const appliedResult = await pool.query<{ id: string }>(
      `SELECT id FROM _migrations ORDER BY id`,
    );
    const applied = new Set(appliedResult.rows.map((row) => row.id));

    const allFiles = readdirSync(migrationsDir)
      .filter((file) => file.endsWith(".sql") && file !== "_migrations.sql")
      .sort();
    const files = options.only
      ? allFiles.filter(
          (file) =>
            file === options.only ||
            file.replace(".sql", "") === options.only,
        )
      : allFiles;

    if (options.only && files.length !== 1) {
      throw new Error(`Migration file not found: ${options.only}`);
    }
    if (files.length === 0) {
      console.log("No migration files found.");
      return 0;
    }

    let appliedCount = 0;
    for (const file of files) {
      const id = file.replace(".sql", "");
      if (applied.has(id)) {
        console.log(`⏭  Skipping ${file} (already applied)`);
        continue;
      }

      const content = readFileSync(join(migrationsDir, file), "utf-8");
      const statements = splitStatements(content);
      if (statements.length === 0) {
        console.log(`⏭  Skipping ${file} (no executable statements)`);
        continue;
      }

      console.log(`📝 Applying ${file} (${statements.length} statements)...`);
      const client = await pool.connect();
      try {
        // Determine if this migration starts with DO $$ at the top level.
        // Such files contain PL/pgSQL blocks with BEGIN/END inside DO $$ ... $$,
        // which conflict with the runner's explicit BEGIN/COMMIT transaction.
        // We check if the first non-comment, non-whitespace SQL starts with "DO $$".
        function firstStatementStartsWithDollarBlock(sql: string): boolean {
          const trimmed = sql.trim();
          let i = 0;
          while (i < trimmed.length) {
            if (trimmed[i] === "-" && trimmed[i + 1] === "-") {
              while (i < trimmed.length && trimmed[i] !== "\n") i++;
            } else if (trimmed[i] === "/" && trimmed[i + 1] === "*") {
              i += 2;
              while (i < trimmed.length - 1) {
                if (trimmed[i] === "*" && trimmed[i + 1] === "/") {
                  i += 2;
                  break;
                }
                i++;
              }
            } else if (/\s/.test(trimmed[i])) {
              i++;
            } else {
              break;
            }
          }
          return trimmed.slice(i).startsWith("DO $$");
        }

        const isDollarBlock = firstStatementStartsWithDollarBlock(content);

        if (isDollarBlock) {
          // For DO $$ block files: execute the entire file content as a single
          // query without the runner's BEGIN/COMMIT. The DO blocks contain their
          // own BEGIN/END (PL/pgSQL syntax), which PostgreSQL rejects inside an
          // explicit transaction. We set the tenant config first, then run the
          // full content, then record the migration.
          await client.query(
            "SELECT set_config('app.tenant_id', $1, true)",
            [orgId],
          );
          await client.query(content);
          await client.query(`INSERT INTO _migrations (id) VALUES ($1)`, [id]);
        } else {
          // Normal migrations: wrap in explicit transaction as before.
          await client.query("BEGIN");
          await client.query(
            "SELECT set_config('app.tenant_id', $1, true)",
            [orgId],
          );
          for (const statement of statements) {
            await client.query(statement);
          }
          await client.query(`INSERT INTO _migrations (id) VALUES ($1)`, [id]);
          const appliedAfter = await client.query<{ id: string }>(
            "SELECT id FROM _migrations",
          );
          await client.query("COMMIT");
          for (const row of appliedAfter.rows) applied.add(row.id);
        }
        console.log(`✅ Applied ${file}`);
        appliedCount++;
      } catch (error) {
        await client.query("ROLLBACK");
        console.error(`❌ Failed to apply ${file}:`, error);
        throw error;
      } finally {
        client.release();
      }
    }

    if (appliedCount === 0) {
      console.log(`All migrations already applied on ${label}.`);
    } else {
      console.log(`🎉 ${appliedCount} migration(s) applied on ${label}.`);
    }
    return appliedCount;
  } finally {
    await pool.end();
  }
}
