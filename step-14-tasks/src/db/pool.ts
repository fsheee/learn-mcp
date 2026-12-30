/**
 * PostgreSQL access for Neon through Hyperdrive.
 *
 * There is no pool in the Worker. Hyperdrive already pools connections to the
 * origin, and a client kept between requests can outlive the request that
 * opened it: if that request is cancelled, or its socket stalls, the pooled
 * slot stays checked out and every later request waits for a free client
 * forever. The runtime reports that as a hung Worker. Opening one client per
 * query or transaction means a stalled connection can only fail its own
 * request.
 *
 * The timeouts matter just as much. Neon suspends an idle compute and wakes it
 * on the next connection, which can take several seconds. Without a limit, a
 * slow wake looks the same as an outage; with one, the request fails fast and
 * the client can retry against a compute that is already waking up.
 */

import { Client } from "pg";

/** How long one connection to Hyperdrive may take while Neon wakes. */
const CONNECT_TIMEOUT_MS = 10_000;
/** How long one statement may run on the server before it is cancelled. */
const STATEMENT_TIMEOUT_MS = 10_000;
/** How long the client waits for a reply before it gives up on the socket. */
const QUERY_TIMEOUT_MS = 10_000;
/** How long closing a finished client may take before we stop waiting. */
const CLOSE_TIMEOUT_MS = 2_000;

/**
 * Raised when the business database cannot be reached, so the caller can
 * answer 503 and let the client retry instead of treating it as a refusal.
 */
export class DatabaseUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DatabaseUnavailableError";
  }
}

/** Connection strings, one per Hyperdrive binding. */
const connections = new Map<string, string>();

/**
 * Remember one binding's connection string. Safe to call once per request: a
 * binding already seen is left unchanged.
 */
export function initPool(name: string, connectionString: string): void {
  if (!connectionString) {
    throw new Error(`Database connection string for ${name} is not set`);
  }
  connections.set(name, connectionString);
}

function connectionStringFor(name: string): string {
  const connectionString = connections.get(name);
  if (!connectionString) {
    throw new Error(`Pool ${name} not initialized. Call initDb(env) first.`);
  }
  return connectionString;
}

/**
 * Runs one callback on a fresh client, then closes it.
 *
 * A failed connect is reported as `DatabaseUnavailableError`; a failed query
 * is left as it is, because the tool that ran it has the context to explain it.
 */
async function withClient<T>(
  name: string,
  callback: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({
    connectionString: connectionStringFor(name),
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
  });

  // A socket can fail after the query we awaited; without a listener that
  // becomes an unhandled error event, which would take down the whole request.
client.on("error", (error) => {
  console.error(`[pg:${name}] connection error`, {
    name: error.name,
    message: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
    cause: error instanceof Error ? error.cause : undefined,
  });
});
  try {
    await client.connect();
  } catch (error) {
    await closeClient(client, name);
    throw new DatabaseUnavailableError(
      `Could not connect to the ${name} database`,
      { cause: error },
    );
  }

  try {
    return await callback(client);
  } finally {
    await closeClient(client, name);
  }
}

/** Closes a client, but never lets a stuck close hold the request open. */
async function closeClient(client: Client, name: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.end(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    console.error(`[pg:${name}] could not close the connection cleanly`, {
      name: error instanceof Error ? error.name : "UnknownError",
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Runs one statement and returns its rows.
 *
 * Each call opens and closes its own client, so two concurrent tool calls can
 * never wait on each other for a connection.
 */
export async function query<T = Record<string, unknown>>(
  text: string,
  params?: unknown[],
  poolName = "HYPERDRIVE",
): Promise<{ rows: T[]; fields: Array<{ name: string }>; rowCount: number }> {
  return withClient(poolName, async (client) => {
    const result = await client.query(text, params);
    return {
      rows: result.rows as T[],
      fields: result.fields?.map((field) => ({ name: field.name })) ?? [],
      rowCount: result.rowCount ?? 0,
    };
  });
}

/**
 * Runs a callback inside a transaction on the named binding.
 *
 * The transaction owns one client for its whole life, so `BEGIN`, the work and
 * `COMMIT` reach the same connection. That is what makes the tenant setting
 * and the row-level security it drives apply to every statement in the block.
 */
export async function transaction<T>(
  callback: (client: Client) => Promise<T>,
  poolName = "HYPERDRIVE",
): Promise<T> {
  return withClient(poolName, async (client) => {
    await client.query("BEGIN");
    try {
      const result = await callback(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      // A broken connection cannot roll back; the server drops the
      // transaction when the socket closes, so the original error matters more.
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  });
}

/**
 * Returns true when an error means the database could not be reached, so the
 * MCP endpoint can answer 503 (retry) instead of 403 (refused).
 */
export function isDatabaseUnavailable(error: unknown): boolean {
  if (error instanceof DatabaseUnavailableError) return true;

  // pg keeps the socket error code on the error it throws.
  const code = (error as { code?: unknown } | null)?.code;
  return (
    typeof code === "string" &&
    [
      "ECONNREFUSED",
      "ECONNRESET",
      "EHOSTUNREACH",
      "ENETUNREACH",
      "ENOTFOUND",
      "ETIMEDOUT",
      "08000",
      "08003",
      "08006",
      "57P01",
      "57P03",
    ].includes(code)
  );
}

import type { QueryExecutor, QueryRow, TransactionClient } from "./query";

/**
 * Type for a query executor that extracts rows from a client query result.
 */
export function asQueryExecutor(client: TransactionClient): QueryExecutor {
  return async (query, params) =>
    ((await client.query(query, params)).rows as QueryRow[]);
}

/** Forget one binding, or every binding when no name is given. */
export async function closePool(name?: string): Promise<void> {
  if (name) {
    connections.delete(name);
    return;
  }
  connections.clear();
}

/** Forget every binding. Used by scripts that connect directly to Neon. */
export async function closePools(): Promise<void> {
  await closePool();
}

/**
 * Type for a query result row (object mode).
 * Matches the shape returned by our query() function.
 */
export type QueryResult<T = Record<string, unknown>> = {
  rows: T[];
  fields: Array<{ name: string }>;
  rowCount: number;
};
