/**
 * PostgreSQL access for Neon, through Cloudflare Hyperdrive.
 *
 * Two rules keep this correct in a Worker:
 *
 * 1. Use node-postgres (`pg`), not `@neondatabase/serverless`. The serverless
 *    driver talks to Neon over WebSockets, so it cannot connect to a Hyperdrive
 *    connection string (`wss://<hyperdrive-host>/v2` never resolves). Use the
 *    serverless driver only when calling Neon directly, without Hyperdrive.
 * 2. Do not keep one pool for the Worker's lifetime. Workers do not allow a
 *    socket opened by one request to be used by another ("Cannot perform I/O on
 *    behalf of a different request"), so each request gets its own small pool
 *    and Hyperdrive does the real connection pooling underneath.
 *
 * The per-request pool is bound with AsyncLocalStorage, because tools call
 * `query()` and `transaction()` without passing a client around. Node scripts
 * (migrations, the tenant-isolation check) call `initDb()` once at top level
 * instead, which the same store covers.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { Pool, type PoolClient, type PoolConfig } from 'pg';

const requestPool = new AsyncLocalStorage<Pool>();

/**
 * Node scripts (migrations, the tenant-isolation check) run outside a request,
 * so they keep one pool for the life of the process. A Worker never uses this:
 * every request goes through `withRequestPool()`.
 */
let scriptPool: Pool | null = null;

function createPool(connectionString: string): Pool {
  const config: PoolConfig = {
    connectionString,
    // One socket per request: Hyperdrive already pools the real connections.
    max: 1,
    // Drop the socket when the request is done rather than leaving it idle.
    idleTimeoutMillis: 10_000,
    // Fail fast instead of hanging the tool call.
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: true,
  };

  const pool = new Pool(config);

  // Without a listener, a dropped idle connection becomes an unhandled error.
  pool.on('error', (err) => {
    console.error('[pg pool] idle client error:', err.message);
  });

  return pool;
}

/**
 * Bind a pool to the current request.
 *
 * Workers do not implement `AsyncLocalStorage.enterWith()`, so the store is
 * bound with `run()`, which is implemented. The store is visible to every async
 * descendant (the MCP handler, tools and scripts) and is restored when the
 * request ends, so concurrent requests never share a pool.
 *
 * Call this at the HTTP boundary (`handleMcp`), never once per Worker lifetime.
 */
export async function withRequestPool<T>(
  connectionString: string,
  run: () => Promise<T>,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<T> {
  const pool = createPool(connectionString);
  try {
    return await requestPool.run(pool, run);
  } finally {
    // The socket was opened for this request, so close it when the request is
    // done. `waitUntil` lets the response leave first; without it, wait here.
    const closing = pool.end().catch(() => undefined);
    if (waitUntil) {
      waitUntil(closing);
    } else {
      await closing;
    }
  }
}

/**
 * Create (or reuse) the pool for the current context.
 *
 * Inside `withRequestPool()` this returns the request's pool, so calling it
 * from `createServer` is safe. Outside a request it is the Node-script pool,
 * created once.
 */
export function initPool(env: { DATABASE_URL?: string }): Pool {
  if (!env.DATABASE_URL) {
    throw new Error('Database connection string not set in Worker env');
  }

  const current = requestPool.getStore();
  if (current) {
    return current;
  }

  if (!scriptPool) {
    scriptPool = createPool(env.DATABASE_URL);
  }
  return scriptPool;
}

/**
 * Return the pool bound to the current request (or the current Node script).
 * Throws when initPool()/initDb() has not run in this context.
 */
export function getPool(): Pool {
  const pool = requestPool.getStore() ?? scriptPool;
  if (!pool) {
    throw new Error('Pool not initialized. Call initDb(env) first.');
  }
  return pool;
}

/**
 * Execute a query on the current request's pool.
 * A client is acquired and released automatically, with an error listener so a
 * dropped connection is logged instead of becoming an unhandled rejection.
 */
export async function query<T = Record<string, unknown>>(
  text: string,
  params?: unknown[]
): Promise<{ rows: T[]; fields: Array<{ name: string }>; rowCount: number }> {
  const pool = getPool();
  const client = await pool.connect();

  const onError = (err: Error) => {
    console.error('[pg client] Connection error:', err.message);
  };
  client.on('error', onError);

  try {
    const result = await client.query(text, params);
    return {
      rows: result.rows as T[],
      fields: result.fields?.map((f) => ({ name: f.name })) ?? [],
      rowCount: result.rowCount ?? 0,
    };
  } finally {
    client.off('error', onError);
    client.release();
  }
}

/**
 * Run a callback inside a transaction on the current request's pool.
 * The callback receives a client that already has an error listener attached.
 */
export async function transaction<T>(
  callback: (client: PoolClient) => Promise<T>
): Promise<T> {
  const pool = getPool();
  const client = await pool.connect();

  const onError = (err: Error) => {
    console.error('[pg client] Transaction connection error:', err.message);
  };
  client.on('error', onError);

  try {
    await client.query('BEGIN');
    try {
      const result = await callback(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  } finally {
    client.off('error', onError);
    client.release();
  }
}

/**
 * End the current request's pool, or the Node-script pool.
 * Safe to call when nothing was initialized (for example, an unauthenticated
 * request that never reached a tool).
 */
export async function closePool(): Promise<void> {
  const pool = requestPool.getStore();
  if (pool) {
    await pool.end().catch(() => undefined);
    return;
  }
  if (scriptPool) {
    await scriptPool.end().catch(() => undefined);
    scriptPool = null;
  }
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
