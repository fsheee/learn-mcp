# Enterprise Database Migration - Step 07

## Problem

The enterprise database (`ENTERPRISE_DATABASE_URL` in `.dev.vars`) is fresh and only contains:
- `_migrations` table with only `0000_staging_flat_sales` recorded
- No business tables: `company`, `app_user`, `customer`, `product`, `order`, `order_item` are all MISSING

This causes migration `0009_tenancy.sql` to fail with `relation "public.order" does not exist`.

## Root Cause

The enterprise database was created fresh in Step 07 and only has the staging data from `0000_staging_flat_sales`. It's missing the 1NF/2NF/3NF business tables that Steps 05-06 create.

## Solution - Migration Order

Apply migrations in this exact order to the enterprise database:

```
1. 0002_1nf_atomic_values.sql        ← Creates business tables (company, app_user, customer, product)
2. 0003_2nf_no_partial_dependencies.sql  ← Creates order/order_item tables
3. 0004_3nf_no_transitive_dependencies.sql ← Creates category, triggers, seed function
4. 0001_z_reconcile_step06_baseline.sql  ← Now works (tables exist)
5. 0005_seed_tenant_data.sql
6. 0006_connector_role.sql
7. 0007_org_id_row_level_security.sql
8. 0008_revoke_seed_function_public_execute.sql
9. 0009_tenancy.sql                   ← Was failing before
```

## Why This Order

- **Step 1-3 (1NF/2NF/3NF)**: These create the complete business schema from scratch with `company_id` in composite PKs
- **Step 4 (baseline)**: The `0001_z_reconcile_step06_baseline.sql` migration expects the normalized tables to exist - now they will
- **Steps 5-9**: Standard Step 07 migrations for tenant registry, auth, and RLS

## Manual Execution Steps (if bash is available)

```bash
# 1NF Migration
npx tsx scripts/migrate.ts --only 0002_1nf_atomic_values.sql --url "$ENTERPRISE_DATABASE_URL"

# 2NF Migration  
npx tsx scripts/migrate.ts --only 0003_2nf_no_partial_dependencies.sql --url "$ENTERPRISE_DATABASE_URL"

# 3NF Migration
npx tsx scripts/migrate.ts --only 0004_3nf_no_transitive_dependencies.sql --url "$ENTERPRISE_DATABASE_URL"

# Baseline (was failing before, now should work)
npx tsx scripts/migrate.ts --only 0001_z_reconcile_step06_baseline.sql --url "$ENTERPRISE_DATABASE_URL"

# Remaining Step 07 migrations
npx tsx scripts/migrate.ts --only 0005_seed_tenant_data.sql --url "$ENTERPRISE_DATABASE_URL"
npx tsx scripts/migrate.ts --only 0006_connector_role.sql --url "$ENTERPRISE_DATABASE_URL"
npx tsx scripts/migrate.ts --only 0007_org_id_row_level_security.sql --url "$ENTERPRISE_DATABASE_URL"
npx tsx scripts/migrate.ts --only 0008_revoke_seed_function_public_execute.sql --url "$ENTERPRISE_DATABASE_URL"
npx tsx scripts/migrate.ts --only 0009_tenancy.sql --url "$ENTERPRISE_DATABASE_URL"
```

## Verification

After running all migrations, verify:

```bash
# Check tables exist
npx tsx -e "
import { Pool } from 'pg';
const p = new Pool({connectionString: process.env.ENTERPRISE_DATABASE_URL});
p.query('SELECT table_name FROM information_schema.tables WHERE table_schema=\\'public\\' AND table_type=\\'BASE TABLE\\'').then(r => console.log('Tables:', r.rows.map(r => r.table_name))).finally(() => p.end());
"
```

Expected tables: `company`, `app_user`, `customer`, `product`, `order`, `order_item`, `category`, `tenants`, `company_settings`

```bash
# Check migrations recorded
npx tsx -e "
import { Pool } from 'pg';
const p = new Pool({connectionString: process.env.ENTERPRISE_DATABASE_URL});
p.query('SELECT id FROM _migrations ORDER BY id').then(r => console.log('Migrations:', r.rows.map(r => r.id))).finally(() => p.end());
"
```

Expected migrations: `0000_staging_flat_sales`, `0001_z_reconcile_step06_baseline`, `0002_1nf_atomic_values`, `0003_2nf_no_partial_dependencies`, `0004_3nf_no_transitive_dependencies`, `0005_seed_tenant_data`, `0006_connector_role`, `0007_org_id_row_level_security`, `0008_revoke_seed_function_public_execute`, `0009_tenancy`