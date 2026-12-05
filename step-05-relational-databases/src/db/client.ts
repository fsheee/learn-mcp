/**
 * Neon Postgres client for business data.
 * Uses @neondatabase/serverless with DATABASE_URL from Worker bindings.
 * Works in Cloudflare Workers; step 6 swaps to Hyperdrive (same PG protocol).
 */

import { neon, NeonQueryFunction } from '@neondatabase/serverless';

// Use DATABASE_URL from Worker env bindings, not process.env
// This is set on Cloudflare via wrangler.jsonc secrets
let sql: NeonQueryFunction<false, false>;

export function initDb(env: { DATABASE_URL?: string }) {
  if (!env.DATABASE_URL) {
    throw new Error('DATABASE_URL not set in Worker env');
  }
  sql = neon(env.DATABASE_URL);
}

export function getSql(): NeonQueryFunction<false, false> {
  if (!sql) {
    throw new Error('Db not initialized. Call initDb(env) first.');
  }
  return sql;
}