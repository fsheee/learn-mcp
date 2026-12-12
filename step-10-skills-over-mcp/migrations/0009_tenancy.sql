-- Step 07: tenant registry, per-company settings, and a least-privilege
-- connector role for the new step.
--
-- This migration runs on the shared Step 07 database and on the dedicated
-- enterprise database. It is safe to run on an empty database: the registry
-- seed simply finds no companies.
--
-- The role is created in SQL, not in the Neon console, because a role made in
-- the console joins neon_superuser and gets BYPASSRLS, which skips every policy.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step07_connector'
  ) THEN
    CREATE ROLE stockroom_step07_connector LOGIN NOINHERIT NOBYPASSRLS;
  END IF;
END
$$;

ALTER ROLE stockroom_step07_connector
  LOGIN
  NOINHERIT
  NOBYPASSRLS
  NOCREATEDB
  NOCREATEROLE;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_auth_members AS membership
    JOIN pg_roles AS granted_role ON granted_role.oid = membership.roleid
    JOIN pg_roles AS member_role ON member_role.oid = membership.member
    WHERE granted_role.rolname = 'neon_superuser'
      AND member_role.rolname = 'stockroom_step07_connector'
  ) THEN
    RAISE EXCEPTION
      'stockroom_step07_connector must not be a member of neon_superuser; remove that membership with a Neon admin role';
  END IF;
END
$$;

REVOKE CREATE ON SCHEMA public FROM stockroom_step07_connector;
GRANT USAGE ON SCHEMA public TO stockroom_step07_connector;

-- The tenant registry. A missing row means a company is on the shared tier;
-- the router reads only the caller's own row, so RLS is enabled below.
CREATE TABLE IF NOT EXISTS public.tenants (
  org_id             TEXT PRIMARY KEY,
  tier               TEXT NOT NULL DEFAULT 'shared'
                       CHECK (tier IN ('shared', 'enterprise')),
  hyperdrive_binding TEXT NOT NULL DEFAULT 'HYPERDRIVE',
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Per-company settings. There is deliberately no foreign key to company(id):
-- a company is created in D1 first, and its Neon business row may not exist
-- until the company has data. RLS is the guard, not the FK.
CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id                   TEXT PRIMARY KEY,
  currency                 CHAR(3) NOT NULL DEFAULT 'USD',
  fiscal_year_start_month  SMALLINT NOT NULL DEFAULT 1
                             CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold          NUMERIC(14, 2) NOT NULL DEFAULT 0
                             CHECK (sales_threshold >= 0),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by               TEXT
);

-- Seed the registry for companies that already exist in this database. The
-- migration owner may not have BYPASSRLS on every environment, so turn FORCE
-- off for this one read and turn it straight back on. The migration is
-- transactional, so a failure restores the setting.
--
-- It is safe to run on an empty database: the registry seed simply finds no
-- companies, and the conditional below handles that case.
DO $$
BEGIN
  IF to_regclass('public.company') IS NOT NULL THEN
    ALTER TABLE public.company NO FORCE ROW LEVEL SECURITY;
    INSERT INTO public.tenants (org_id, tier, hyperdrive_binding)
      SELECT id, 'shared', 'HYPERDRIVE'
      FROM public.company
      ON CONFLICT (org_id) DO NOTHING;
    ALTER TABLE public.company FORCE ROW LEVEL SECURITY;
  END IF;
END
$$;

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.tenants;
CREATE POLICY tenant_isolation ON public.tenants
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.company_settings;
CREATE POLICY tenant_isolation ON public.company_settings
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker may read its own registry row, but never write it. Tier changes
-- are migrations, not tool calls.
REVOKE ALL ON TABLE public.tenants FROM stockroom_step07_connector;
GRANT SELECT ON TABLE public.tenants TO stockroom_step07_connector;

REVOKE ALL ON TABLE public.company_settings FROM stockroom_step07_connector;
GRANT SELECT, INSERT, UPDATE ON TABLE public.company_settings
  TO stockroom_step07_connector;

-- Business tables: read everything the sales tools need, and write only orders.
REVOKE SELECT ON ALL TABLES IN SCHEMA public, staging
  FROM stockroom_step07_connector;
GRANT SELECT ON TABLE
  public.company,
  public.app_user,
  public.category,
  public.customer,
  public.product,
  public."order",
  public.order_item
TO stockroom_step07_connector;
GRANT INSERT ON TABLE
  public."order",
  public.order_item
TO stockroom_step07_connector;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public
  TO stockroom_step07_connector;

GRANT USAGE ON SCHEMA staging TO stockroom_step07_connector;
GRANT SELECT ON TABLE staging.flat_sales TO stockroom_step07_connector;

-- RLS does not apply to TRUNCATE, so remove it from both roles and PUBLIC.
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public, staging
  FROM PUBLIC, stockroom_step07_connector;

-- No SECURITY DEFINER function or non-invoker view for the connector role.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public, staging
  FROM PUBLIC, stockroom_step07_connector;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA staging
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
