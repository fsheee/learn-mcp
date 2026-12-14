/**
 * Database connections for Neon Postgres, reached through Hyperdrive.
 *
 * Hyperdrive is the pool. It keeps connections open to Neon and hands each
 * Worker request a cheap one, so this module deliberately does not pool: it
 * opens a `pg` client for one database call and closes it when the call ends.
 *
 * That is what keeps requests from hanging. A module-scope `pg` Pool keeps
 * sockets alive between requests, and a request that waits for its single
 * (`max: 1`) client is waiting on a JavaScript promise with no I/O left to do.
 * The Workers runtime reports that as a hung request and cancels it, and a
 * cancelled request never reaches its `finally`, so the client is never
 * released: every later request in that isolate waits for a client that is
 * gone. One client per call cannot get into that state.
 *
 * Every wait is also bounded: connecting, the query itself and closing the
 * connection each have a timeout, so a stalled network call becomes an error
 * the model can act on instead of a request that never resolves.
 */

import { Client } from 'pg';

/** How long to wait for a connection to Hyperdrive or Neon. */
const CONNECT_TIMEOUT_MS = 10_000;

/** How long one query may run before it is abandoned and cancelled on the server. */
const QUERY_TIMEOUT_MS = 15_000;

/** How long closing a connection may take before it is left to the runtime. */
const CLOSE_TIMEOUT_MS = 2_000;

/**
 * The connection string per Hyperdrive binding name. Keeping them apart is what
 * makes the tenant router real: a query cannot borrow the other tier's database.
 */
const connectionStrings = new Map<string, string>();

/**
 * Records one binding's connection string. Safe to call once per request: the
 * latest string for a name wins, and callers read it by name when they query.
 */
export function initPool(name: string, connectionString: string): void {
  if (!connectionString) {
    throw new Error(`Database connection string for ${name} is not set`);
  }
  connectionStrings.set(name, connectionString);
}

function connectionStringFor(name: string): string {
  const connectionString = connectionStrings.get(name);
  if (!connectionString) {
    throw new Error(`Database ${name} not initialized. Call initDb(env) first.`);
  }
  return connectionString;
}

/**
 * Runs `operation`, rejecting after `ms` if it has not finished.
 *
 * The timer is cleared as soon as the operation settles, so no stray timer can
 * keep a script alive or hold a request open.
 */
async function withTimeout<T>(
  operation: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Closes a connection without letting a broken socket hold up the response. */
async function closeQuietly(client: Client): Promise<void> {
  try {
    await withTimeout(client.end(), CLOSE_TIMEOUT_MS, 'close timeout');
  } catch {
    // The connection is already unusable, which is why we are closing it.
  }
}

/**
 * Opens one connection, runs `work` with it, then closes it.
 *
 * `statement_timeout` also makes Postgres itself stop a query that runs too
 * long, so a query cannot outlive the request that started it.
 */
async function withClient<T>(
  name: string,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({
    connectionString: connectionStringFor(name),
    query_timeout: QUERY_TIMEOUT_MS,
    statement_timeout: QUERY_TIMEOUT_MS,
  });

  // A connection can fail at any time, including while it is closing: the
  // socket's read loop rejects once the socket shuts down. Without a listener,
  // Node treats that as an unhandled 'error' event and fails the request.
  let closing = false;
  client.on('error', (error: Error) => {
    if (closing) return;
    console.error(`[pg:${name}] connection error:`, error.message);
  });

  try {
    await withTimeout(
      client.connect(),
      CONNECT_TIMEOUT_MS,
      `Timed out connecting to ${name} after ${CONNECT_TIMEOUT_MS}ms`,
    );
    return await work(client);
  } finally {
    closing = true;
    await closeQuietly(client);
  }
}

/** Executes one query and returns its rows, fields and row count. */
export async function query<T = Record<string, unknown>>(
  text: string,
  params?: unknown[],
  poolName = 'HYPERDRIVE',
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
 * Runs a callback inside a transaction on its own connection.
 *
 * The company is set for this one transaction with `set_config(..., true)`, so a
 * connection never carries the previous request's tenant into the next one.
 */
export async function transaction<T>(
  callback: (client: Client) => Promise<T>,
  poolName = 'HYPERDRIVE',
): Promise<T> {
  return withClient(poolName, async (client) => {
    await client.query('BEGIN');
    try {
      const result = await callback(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      // A failed ROLLBACK must not replace the error that caused it.
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  });
}

/**
 * Nothing is pooled, so there is nothing to close. Kept because scripts end a
 * run by closing their database connections.
 */
export async function closePool(): Promise<void> {}

/** Close every pool. Used by scripts that connect directly to Neon. */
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
