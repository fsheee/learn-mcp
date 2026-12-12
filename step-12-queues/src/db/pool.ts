/**
 * PostgreSQL connection pools for Neon with error handling.
 * Uses the standard `pg` library with a WebSocket connection for Cloudflare Workers.
 *
 * There is one pool per Hyperdrive binding. A shared-tier company uses the
 * shared pool; an enterprise company uses its own. Keeping the pools separate
 * is what makes the tenant router real: a query cannot accidentally borrow the
 * other tier's connection.
 */

import { Pool, PoolClient, PoolConfig } from 'pg';
import { neonConfig } from '@neondatabase/serverless';
import ws from 'ws';

// Configure the WebSocket constructor for Cloudflare Workers
neonConfig.webSocketConstructor = ws;

const pools = new Map<string, Pool>();

/**
 * Initialize one pool from a binding's Hyperdrive or local connection string.
 * Safe to call once per request: an existing pool is returned unchanged.
 */
export function initPool(name: string, connectionString: string): Pool {
  if (!connectionString) {
    throw new Error(`Database connection string for ${name} is not set`);
  }

  const existing = pools.get(name);
  if (existing) return existing;

  const config: PoolConfig = {
    connectionString,
    // Neon serverless: max 1 connection per Worker instance
    max: 1,
    // Idle timeout: close connection after 30 seconds of inactivity
    idleTimeoutMillis: 30_000,
    // Connection timeout: fail fast if Neon doesn't respond
    connectionTimeoutMillis: 10_000,
    // Allow the pool to be created lazily
    allowExitOnIdle: true,
  };

  const pool = new Pool(config);

  // Global pool error handler (catches errors on idle clients)
  pool.on('error', (err) => {
    console.error(`[pg pool:${name}] Unexpected error on idle client:`, err);
    // Don't throw — the pool will create a new client on next request
  });

  pools.set(name, pool);
  return pool;
}

/** Get an initialized pool. Throws if the binding was never configured. */
export function getPool(name = 'HYPERDRIVE'): Pool {
  const pool = pools.get(name);
  if (!pool) {
    throw new Error(`Pool ${name} not initialized. Call initDb(env) first.`);
  }
  return pool;
}

/**
 * Execute a query with automatic error handling.
 * Acquires a client from the named pool, attaches an error listener,
 * runs the query, and releases the client.
 */
export async function query<T = Record<string, unknown>>(
  text: string,
  params?: unknown[],
  poolName = 'HYPERDRIVE',
): Promise<{ rows: T[]; fields: Array<{ name: string }>; rowCount: number }> {
  const pool = getPool(poolName);
  const client = await pool.connect();

  const onError = (err: Error) => {
    console.error(`[pg client:${poolName}] Connection error:`, err.message);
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
 * Run a callback inside a transaction on the named pool.
 * The callback receives a client that already has an error listener attached.
 */
export async function transaction<T>(
  callback: (client: PoolClient) => Promise<T>,
  poolName = 'HYPERDRIVE',
): Promise<T> {
  const pool = getPool(poolName);
  const client = await pool.connect();

  const onError = (err: Error) => {
    console.error(`[pg client:${poolName}] Transaction connection error:`, err.message);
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

import type { QueryExecutor, QueryRow, TransactionClient } from "./query";

/**
 * Type for a query executor that extracts rows from a client query result.
 */
export function asQueryExecutor(
  client: TransactionClient,
): QueryExecutor {
  return async (query, params) => (await client.query(query, params)).rows as QueryRow[];
}

/** Close one pool, or every pool when no name is given. */
export async function closePool(name?: string): Promise<void> {
  if (name) {
    const pool = pools.get(name);
    if (pool) {
      await pool.end();
      pools.delete(name);
    }
    return;
  }

  for (const [poolName, pool] of pools) {
    await pool.end();
    pools.delete(poolName);
  }
}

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
