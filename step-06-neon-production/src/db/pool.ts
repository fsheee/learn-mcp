/**
 * PostgreSQL connection pool for Neon with error handling.
 * Uses the standard `pg` library with a WebSocket connection for Cloudflare Workers.
 * Every client gets an error listener so dropped connections are logged instead of
 * crashing the request as an unhandled error.
 *
 * In Cloudflare Workers, we use the Neon serverless driver's WebSocket constructor
 * which is what `@neondatabase/serverless` uses internally. This gives us access
 * to the pg Pool/Client API with proper error handling.
 */

import { Pool, PoolClient, PoolConfig } from 'pg';
import { neonConfig } from '@neondatabase/serverless';
import ws from 'ws';

// Configure the WebSocket constructor for Cloudflare Workers
neonConfig.webSocketConstructor = ws;

let pool: Pool | null = null;

/**
 * Initialize the connection pool from the Worker's Hyperdrive or local URL.
 * Call this once per Worker invocation (in createServer).
 */
export function initPool(env: { DATABASE_URL?: string }): Pool {
  if (!env.DATABASE_URL) {
    throw new Error('Database connection string not set in Worker env');
  }

  if (pool) {
    return pool;
  }

  const config: PoolConfig = {
    connectionString: env.DATABASE_URL,
    // Neon serverless: max 1 connection per Worker instance
    max: 1,
    // Idle timeout: close connection after 30 seconds of inactivity
    idleTimeoutMillis: 30_000,
    // Connection timeout: fail fast if Neon doesn't respond
    connectionTimeoutMillis: 10_000,
    // Allow the pool to be created lazily
    allowExitOnIdle: true,
  };

  pool = new Pool(config);

  // Global pool error handler (catches errors on idle clients)
  pool.on('error', (err) => {
    console.error('[pg pool] Unexpected error on idle client:', err);
    // Don't throw — the pool will create a new client on next request
  });

  return pool;
}

/**
 * Get the initialized pool. Throws if not initialized.
 */
export function getPool(): Pool {
  if (!pool) {
    throw new Error('Pool not initialized. Call initPool(env) first.');
  }
  return pool;
}

/**
 * Execute a query with automatic error handling.
 * Acquires a client from the pool, attaches an error listener,
 * runs the query, and releases the client.
 *
 * This is the recommended way to run queries — it ensures every
 * client has an error listener so dropped connections are logged
 * instead of becoming unhandled promise rejections.
 */
export async function query<T = Record<string, unknown>>(
  text: string,
  params?: unknown[]
): Promise<{ rows: T[]; fields: Array<{ name: string }>; rowCount: number }> {
  const pool = getPool();
  const client = await pool.connect();

  // Attach error listener to THIS client
  // If the connection drops mid-query, we log it instead of crashing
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
    // Remove listener before releasing back to pool
    client.off('error', onError);
    client.release();
  }
}

/**
 * Run a callback inside a transaction.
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
 * Close the pool (for graceful shutdown in long-running environments).
 * In Cloudflare Workers this is rarely needed since the isolate is recycled.
 */
export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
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