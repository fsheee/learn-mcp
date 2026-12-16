/**
 * Applies the Neon migrations belonging to this step.
 *
 * The splitter keeps SQL bodies, quoted values, identifiers, and comments
 * intact while separating statements on top-level semicolons.
 */

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";

const HERE = dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = join(HERE, "..", "migrations");

type ScanState =
  | "normal"
  | "lineComment"
  | "blockComment"
  | "singleQuote"
  | "doubleQuote"
  | "dollarQuote";

/**
 * Split a migration at semicolons outside SQL comments and quoted values.
 * Different nested dollar tags are tracked so PL/pgSQL bodies stay intact.
 */
export function splitStatements(content: string): string[] {
  const normalized = content.replace(/\r\n/g, "\n");
  const statements: string[] = [];
  let current = "";
  let state: ScanState = "normal";
  let blockDepth = 0;
  const dollarTagStack: string[] = [];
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
      const tagMatch =
        char === "$"
          ? next === "$"
            ? "$$"
            : /^\$[A-Za-z_][A-Za-z0-9_]*\$/.exec(
                normalized.slice(i),
              )?.[0]
          : null;

      if (tagMatch) {
        const topTag = dollarTagStack[dollarTagStack.length - 1];
        if (tagMatch === topTag) {
          current += tagMatch;
          i += tagMatch.length - 1;
          dollarTagStack.pop();
          if (dollarTagStack.length === 0) state = "normal";
        } else {
          dollarTagStack.push(tagMatch);
          current += tagMatch;
          i += tagMatch.length - 1;
        }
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
      const tag =
        next === "$"
          ? "$$"
          : /^\$[A-Za-z_][A-Za-z0-9_]*\$/.exec(
              normalized.slice(i),
            )?.[0];
      if (tag) {
        state = "dollarQuote";
        dollarTagStack.push(tag);
        current += tag;
        i += tag.length - 1;
        hasCode = true;
        continue;
      }
    }

    current += char;
    if (char === ";" && dollarTagStack.length === 0) {
      if (hasCode && current.trim().length > 0) {
        statements.push(current.trim());
      }
      current = "";
      hasCode = false;
      continue;
    }
    if (!/\s/.test(char)) hasCode = true;
  }

  if (hasCode && current.trim().length > 0) {
    statements.push(current.trim());
  }
  return statements;
}

export interface MigrationOptions {
  /** Apply only this migration filename, with or without the .sql suffix. */
  only?: string;
  /** A safe label for status output; never pass a connection string here. */
  label?: string;
}

export function safeMigrationErrorMessage(
  error: unknown,
  connectionStrings: string[],
): string {
  let message =
    error instanceof Error ? error.message : "Unknown migration error";

  for (const connectionString of connectionStrings) {
    if (connectionString) {
      message = message.split(connectionString).join("[redacted connection string]");
    }
  }

  return message.replace(
    /\bpostgres(?:ql)?:\/\/[^\s"'<>]+/gi,
    "[redacted connection string]",
  );
}

/**
 * Apply pending SQL files in filename order, recording each file in
 * `_migrations` in the same transaction as its SQL.
 */
export async function applyMigrations(
  databaseUrl: string,
  options: MigrationOptions = {},
): Promise<number> {
  const label = options.label ?? "database";
  const pool = new Pool({ connectionString: databaseUrl });

  try {
    console.log(`Running migrations on ${label}...`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS _migrations (
        id TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const appliedResult = await pool.query<{ id: string }>(
      "SELECT id FROM _migrations",
    );
    const applied = new Set(appliedResult.rows.map((row) => row.id));
    const allFiles = readdirSync(MIGRATIONS_DIR)
      .filter((file) => file.endsWith(".sql") && file !== "_migrations.sql")
      .sort();
    const files = options.only
      ? allFiles.filter(
          (file) =>
            file === options.only || file.replace(/\.sql$/, "") === options.only,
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
      const id = file.replace(/\.sql$/, "");
      if (applied.has(id)) {
        console.log(`Skipping ${file} (already applied)`);
        continue;
      }

      const statements = splitStatements(
        readFileSync(join(MIGRATIONS_DIR, file), "utf-8"),
      );
      if (statements.length === 0) {
        console.log(`Skipping ${file} (no executable statements)`);
        continue;
      }

      const client = await pool.connect();
      let transactionStarted = false;
      try {
        await client.query("BEGIN");
        transactionStarted = true;
        await client.query(
          "SELECT set_config('app.tenant_id', $1, true)",
          [process.env.MIGRATION_ORG_ID ?? "org_demo"],
        );
        for (const statement of statements) {
          await client.query(statement);
        }
        await client.query("INSERT INTO _migrations (id) VALUES ($1)", [id]);
        await client.query("COMMIT");
        transactionStarted = false;
        applied.add(id);
        appliedCount++;
        console.log(`Applied ${file}`);
      } catch (error) {
        if (transactionStarted) {
          try {
            await client.query("ROLLBACK");
          } catch {
            throw new AggregateError(
              [error],
              `Migration ${file} failed and its transaction could not be rolled back.`,
            );
          }
        }
        throw error;
      } finally {
        client.release();
      }
    }

    console.log(
      appliedCount === 0
        ? `All migrations already applied on ${label}.`
        : `${appliedCount} migration(s) applied on ${label}.`,
    );
    return appliedCount;
  } finally {
    await pool.end();
  }
}
