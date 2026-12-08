/**
 * Database client for business data (Neon Postgres).
 *
 * The Worker uses Hyperdrive in production and DATABASE_URL only as the local
 * development fallback.
 */

import {
  initPool,
  getPool,
  query,
  transaction,
  closePool,
  withRequestPool,
  type QueryResult,
} from './pool';
import { resolveDatabaseConnectionString, type DatabaseBindings } from './connection';

export function initDb(env: DatabaseBindings): void {
  const connectionString = resolveDatabaseConnectionString(env);
  initPool({ DATABASE_URL: connectionString });
}

// Re-export pool functions for new code
export {
  getPool,
  query,
  transaction,
  closePool,
  withRequestPool,
  type QueryResult,
};