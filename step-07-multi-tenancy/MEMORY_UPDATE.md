## Enterprise Database Migration Status

**Current State:**
- The enterprise database (`ENTERPRISE_DATABASE_URL` in `.dev.vars`) is fresh and only contains:
  - `_migrations` table with only `0000_staging_flat_sales` recorded
  - No business tables: `company`, `app_user`, `customer`, `product`, `order`, `order_item` are all MISSING

**Required Actions:**

1. **Apply 1NF migration (0002_1nf_atomic_values.sql):**
   - Creates `company` table, `app_user`, `customer`, `product` tables with `company_id` in composite PK
   - Seeds demo data from `staging.flat_sales`
   - Creates indexes

2. **Apply 2NF migration (0003_2nf_no_partial_dependencies.sql):**
   - Creates `order` and `order_item` tables with proper composite PKs including `company_id`
   - Populates orders and order_items from `staging.flat_sales`
   - Creates indexes

3. **Apply 3NF migration (0004_3nf_no_transitive_dependencies.sql):**
   - Creates `category` table
   - Adds `updated_at` triggers on all tables
   - Creates `seed_demo_data_for_company()` function
   - Adds indexes

4. **Apply Step 07 migrations:**
   - 0005_seed_tenant_data.sql
   - 0006_connector_role.sql
   - 0007_org_id_row_level_security.sql
   - 0008_revoke_seed_function_public_execute.sql
   - 0009_tenancy.sql

5. **Then apply Step 07 migration 0001_z_reconcile_step06_baseline.sql** (this was the original error - the baseline expects normalized tables which will now exist after steps 1-3)

**Migration Order:**
```
0000_staging_flat_sales → (already applied)
0002_1nf_atomic_values.sql        ← NEW: create business tables
0003_2nf_no_partial_dependencies.sql ← NEW: create order tables
0004_3nf_no_transitive_dependencies.sql ← NEW: create category, triggers
0001_z_reconcile_step06_baseline.sql ← Now will work (tables exist)
0005_seed_tenant_data.sql
0006_connector_role.sql
0007_org_id_row_level_security.sql
0008_revoke_seed_function_public_execute.sql
0009_tenancy.sql
```

**Why This Order:**
The enterprise DB was created fresh in Step 07. The 1NF/2NF/3NF migrations create the business tables with `company_id` in composite PKs from the start. The `0001_z_reconcile_step06_baseline.sql` migration then needs these tables to exist (it reconciles the Step 05 schema to have `company_id` in keys). Since our 1NF/2NF/3NF migrations already have the correct schema, running them first + then the baseline will set up the complete schema correctly.

**Files to Create/Modify:**
- Script: `scripts/apply-enterprise-full.ts` - applies all needed migrations in order
- After running: enterprise DB should have all business tables with correct schema