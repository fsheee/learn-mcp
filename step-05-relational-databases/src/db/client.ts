/**
 * Database client for business data (Neon Postgres).
 *
 * This module provides two ways to query the database:
 * 1. `sql` — The Neon serverless driver (tagged template literals), used by existing tools
 * 2. `pool` — The standard `pg` Pool with error listeners (for new code)
 *
 * Step 6 will swap to Hyperdrive (same PG protocol, different connection string).
 * Both drivers work with the same DATABASE_URL from Worker bindings.
 */

import { neon, NeonQueryFunction } from '@neondatabase/serverless';
import { initPool, getPool, query, transaction, closePool, type QueryResult } from './pool';

// Use DATABASE_URL from Worker env bindings, not process.env
// This is set on Cloudflare via wrangler.jsonc secrets
let sql: NeonQueryFunction<false, false>;

export function initDb(env: { DATABASE_URL?: string }) {
  if (!env.DATABASE_URL) {
    throw new Error('DATABASE_URL not set in Worker env');
  }
  sql = neon(env.DATABASE_URL);
  // Also initialize the pg pool for code that needs it
  initPool(env);
}

export function getSql(): NeonQueryFunction<false, false> {
  if (!sql) {
    throw new Error('Db not initialized. Call initDb(env) first.');
  }
  return sql;
}

// Re-export pool functions for new code
export { getPool, query, transaction, closePool, type QueryResult };