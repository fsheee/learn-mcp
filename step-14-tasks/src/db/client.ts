/**
 * Database client for business data (Neon Postgres).
 *
 * The Worker uses Hyperdrive in production and the URL fallbacks only for local
 * development and scripts. Both the shared and enterprise pools are initialized
 * here; the tenant router chooses between them.
 */

import {
  initPool,
  query,
  transaction,
  closePool,
  closePools,
  isDatabaseUnavailable,
  type QueryResult,
} from './pool';
import {
  resolveConnectionString,
  resolveOptionalConnectionString,
  type DatabaseBindings,
} from './connection';

export function initDb(env: DatabaseBindings): void {
  initPool('HYPERDRIVE', resolveConnectionString(env, 'HYPERDRIVE'));

  // The enterprise pool is optional in local unit tests, but a real enterprise
  // request must fail clearly if it is missing.
  const enterprise = resolveOptionalConnectionString(env, 'HYPERDRIVE_ENTERPRISE');
  if (enterprise) {
    initPool('HYPERDRIVE_ENTERPRISE', enterprise);
  }
}

// Re-export pool functions for new code
export { query, transaction, closePool, closePools, isDatabaseUnavailable, type QueryResult };
