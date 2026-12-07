#!/usr/bin/env tsx
/**
 * Provision the step 05 demo dataset for one owner organization.
 *
 * The tenant-scoped tools only read rows whose org_id is the signed-in
 * company, and the migrations put the demo rows under the separate source
 * company 'org_demo'. This script copies that dataset into the owner's ORG_ID,
 * including the flat staging rows that compare_designs needs.
 *
 * The owner organization is ORG_ID itself: the script passes ORG_ID as the
 * company id and never invents a second company id. It is safe to run more
 * than once; existing rows are left in place.
 *
 * Usage (from the step folder), with the database-owner connection string in
 * .dev.vars, never the Worker's connector role:
 *
 *   ORG_ID=company-... npx tsx scripts/seed.ts
 *   npx tsx scripts/seed.ts company-... [owner user id]
 *
 * Get ORG_ID from the get_my_identity tool in Claude or ChatGPT. It is printed
 * by itself and with row counts only; no connection string or user email is
 * ever printed.
 */

import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import dotenv from 'dotenv';

dotenv.config({ path: '.dev.vars' });

const orgArg = (process.env.ORG_ID ?? process.argv[2] ?? '').trim();
const userArg = (process.env.USER_ID ?? process.argv[3] ?? '').trim();

function usage(): void {
  console.error(
    'Usage: ORG_ID=<owner org id> [USER_ID=<owner user id>] npx tsx scripts/seed.ts',
  );
  console.error('       npx tsx scripts/seed.ts <owner org id> [owner user id]');
}

if (!orgArg) {
  usage();
  process.exit(1);
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('ERROR: DATABASE_URL is not set in .dev.vars');
  process.exit(1);
}

const orgId = orgArg;
const pool = new Pool({ connectionString: databaseUrl });

/**
 * Finds the owner's user id. It prefers an explicit value, then an existing
 * non-demo admin in the organization, then the user id encoded in a personal
 * company id (`company-<userId>`). It never creates a separate company id.
 */
async function resolveOwnerUserId(client: PoolClient): Promise<string> {
  if (userArg) return userArg;

  const existing = await client.query<{ id: string }>(
    `SELECT id
       FROM public.app_user
      WHERE org_id = $1
        AND id NOT LIKE 'demo-%'
      ORDER BY CASE role WHEN 'admin' THEN 0 ELSE 1 END, id
      LIMIT 1`,
    [orgId],
  );
  if (existing.rows[0]?.id) return existing.rows[0].id;

  if (orgId.startsWith('company-')) {
    return orgId.slice('company-'.length);
  }

  throw new Error(
    'Pass USER_ID: the organization has no owner membership and ORG_ID is not a personal company id',
  );
}

async function copyStagingRows(client: PoolClient): Promise<void> {
  const existing = await client.query(
    'SELECT 1 FROM staging.flat_sales WHERE org_id = $1 LIMIT 1',
    [orgId],
  );
  if ((existing.rowCount ?? 0) > 0) return;

  await client.query(
    `INSERT INTO staging.flat_sales (
       org_id, customer_name, customer_email, customer_phone, customer_city,
       customer_tier, product_sku, product_name, product_category, product_price,
       order_id, order_date, order_status, sales_rep, sales_rep_email,
       sales_rep_role, quantity, extra_products
     )
     SELECT
       $1, customer_name, customer_email, customer_phone, customer_city,
       customer_tier, product_sku, product_name, product_category, product_price,
       order_id, order_date, order_status, sales_rep, sales_rep_email,
       sales_rep_role, quantity, extra_products
     FROM staging.flat_sales
     WHERE org_id = 'org_demo'`,
    [orgId],
  );
}

async function provision(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

    const userId = await resolveOwnerUserId(client);

    await client.query('SELECT public.seed_demo_data_for_company($1, $2)', [
      orgId,
      userId,
    ]);
    await copyStagingRows(client);

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function report(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

    const tables: Array<[string, string]> = [
      ['company', 'public.company'],
      ['app_user', 'public.app_user'],
      ['category', 'public.category'],
      ['customer', 'public.customer'],
      ['product', 'public.product'],
      ['order', 'public."order"'],
      ['order_item', 'public.order_item'],
      ['staging.flat_sales', 'staging.flat_sales'],
    ];

    console.log(`ORG_ID=${orgId}`);
    for (const [label, qualified] of tables) {
      const column = label === 'company' ? 'id' : 'org_id';
      const result = await client.query<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM ${qualified} WHERE ${column} = $1`,
        [orgId],
      );
      console.log(`  ${label}=${result.rows[0]?.n ?? 0}`);
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

provision()
  .then(report)
  .then(() => pool.end())
  .catch(() => {
    console.error(
      'Seed failed. Check DATABASE_URL, owner membership, and migration state; no connection details were printed.',
    );
    void pool.end();
    process.exit(1);
  });
