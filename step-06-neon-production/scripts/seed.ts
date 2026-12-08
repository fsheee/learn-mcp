#!/usr/bin/env tsx
/**
 * Copies the demo tenant ('org_demo') into one company, orders included.
 *
 * The tenant-scoped tools only read rows whose org_id is the signed-in
 * user's company, and every demo row belongs to 'org_demo'. Without this step
 * every tool answers "No data", which is correct but not useful.
 *
 * Usage (from the step folder):
 *   npx tsx scripts/seed.ts <userId> [companyId] [userEmail] [userName]
 *
 * The company id defaults to `company-<userId>`, which is how tenant.ts names
 * the personal company it creates on first sign-in. Run it with the owner's
 * connection string from .dev.vars, never with the Worker's connector role.
 */

import { Pool } from 'pg';
import type { QueryResultRow } from 'pg';
import dotenv from 'dotenv';

dotenv.config({ path: '.dev.vars' });

const [userId, explicitCompanyId, userEmail, userName] = process.argv.slice(2);

if (!userId) {
  console.error('Usage: npx tsx scripts/seed.ts <userId> [companyId] [userEmail] [userName]');
  console.error('Get the userId from the get_my_identity tool.');
  process.exit(1);
}

// Mirrors createPersonalCompany() in src/tenant.ts.
const companyId = explicitCompanyId ?? `company-${userId}`;

const databaseUrl = process.env.STEP06_PRODUCTION_DATABASE_URL;
if (!databaseUrl) {
  console.error('ERROR: STEP06_PRODUCTION_DATABASE_URL is not set in .dev.vars');
  console.error(
    'Seed with the owner role. DATABASE_URL belongs to the Worker connector role, which cannot run the seed function.',
  );
  process.exit(1);
}

const pool = new Pool({ connectionString: databaseUrl });

async function seed(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      "SELECT set_config('app.tenant_id', $1, true)",
      [companyId],
    );
    await client.query(
      'SELECT seed_demo_data_for_company($1, $2, $3, $4)',
      [companyId, userId, userEmail ?? null, userName ?? null],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  const verificationClient = await pool.connect();
  let rows: QueryResultRow[] = [];
  try {
    await verificationClient.query('BEGIN');
    await verificationClient.query(
      "SELECT set_config('app.tenant_id', $1, true)",
      [companyId],
    );
    ({ rows } = await verificationClient.query(
      `SELECT
         (SELECT count(*) FROM customer   WHERE org_id = $1)::int AS customers,
         (SELECT count(*) FROM product    WHERE org_id = $1)::int AS products,
         (SELECT count(*) FROM "order"    WHERE org_id = $1)::int AS orders,
         (SELECT count(*) FROM order_item WHERE org_id = $1)::int AS order_items,
         (SELECT COALESCE(SUM(quantity * unit_price), 0) FROM order_item WHERE org_id = $1)::numeric(12,2) AS revenue`,
      [companyId],
    ));
    await verificationClient.query('COMMIT');
  } catch (error) {
    await verificationClient.query('ROLLBACK');
    throw error;
  } finally {
    verificationClient.release();
  }

  console.log(`Company: ${companyId}`);
  console.log(rows[0]);
}

seed()
  .then(() => pool.end())
  .catch((error) => {
    console.error('Seed failed:', error instanceof Error ? error.message : error);
    process.exit(1);
  });
