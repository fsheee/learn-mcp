-- The Worker role can read business data and insert orders, but cannot change
-- the schema or inherit Neon administrator privileges.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step06_connector'
  ) THEN
    CREATE ROLE stockroom_step06_connector LOGIN NOINHERIT NOBYPASSRLS;
  END IF;
END
$$;

ALTER ROLE stockroom_step06_connector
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
      AND member_role.rolname = 'stockroom_step06_connector'
  ) THEN
    RAISE EXCEPTION
      'stockroom_step06_connector must not be a member of neon_superuser; remove that membership with a Neon admin role';
  END IF;
END
$$;

REVOKE CREATE ON SCHEMA public FROM stockroom_step06_connector;

GRANT USAGE ON SCHEMA public TO stockroom_step06_connector;
GRANT SELECT ON TABLE
  public.company,
  public.app_user,
  public.category,
  public.customer,
  public.product,
  public."order",
  public.order_item
TO stockroom_step06_connector;
GRANT INSERT ON TABLE
  public."order",
  public.order_item
TO stockroom_step06_connector;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public
  TO stockroom_step06_connector;

GRANT USAGE ON SCHEMA staging TO stockroom_step06_connector;
GRANT SELECT ON TABLE staging.flat_sales TO stockroom_step06_connector;
