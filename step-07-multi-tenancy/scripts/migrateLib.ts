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
 */
export function splitStatements(content: string): string[] {
  const normalized = content.replace(/\r\n/g, "\n");
  const statements: string[] = [];

  let current = "";
  let state: ScanState = "normal";
  let blockDepth = 0;
  let dollarTag = "";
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
      // PostgreSQL block comments can nest.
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
      if (next === "$") {
        state = "dollarQuote";
        dollarTag = "$$";
        current += "$$";
        i++;
        hasCode = true;
        continue;
      }
      // Tagged dollar quote: $tag$ ... $tag$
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
