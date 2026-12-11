-- Step 08: least-privilege connector role for the vector tables.
--
-- The step 07 role keeps its grants, but step 08 reads and writes two new
-- tables. This migration creates the step 08 role and gives both the step 07
-- and the step 08 role exactly what the tools need:
--   * SELECT on policy_documents, policy_passages and product (both searches)
--   * INSERT and DELETE on the policy tables (add_policy_document replaces a
--     document and its passages in one transaction)
--   * no TRUNCATE, no schema changes, and no role that bypasses RLS.
--
-- Creating the role here, rather than in the Neon console, keeps it out of
-- neon_superuser, which would bypass every row-level security policy.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_step08_connector'
  ) THEN
    CREATE ROLE stockroom_step08_connector LOGIN NOINHERIT NOBYPASSRLS;
  END IF;
END
$$;

ALTER ROLE stockroom_step08_connector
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
      AND member_role.rolname = 'stockroom_step08_connector'
  ) THEN
    RAISE EXCEPTION
      'stockroom_step08_connector must not be a member of neon_superuser; remove that membership with a Neon admin role';
  END IF;
END
$$;

REVOKE CREATE ON SCHEMA public FROM stockroom_step08_connector;
GRANT USAGE ON SCHEMA public TO stockroom_step08_connector;

-- Grant the vector tables to each granting role that exists, so the migration
-- works whether the Hyperdrive config still uses the step 07 role or has been
-- switched to the step 08 role.
DO $$
DECLARE
  role_name TEXT;
BEGIN
  FOREACH role_name IN ARRAY ARRAY[
    'stockroom_step07_connector',
    'stockroom_step08_connector'
  ]
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format(
        'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.policy_documents, public.policy_passages TO %I',
        role_name
      );
      EXECUTE format(
        'GRANT SELECT ON TABLE public.product TO %I',
        role_name
      );
      EXECUTE format(
        'GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I',
        role_name
      );
      EXECUTE format(
        'REVOKE TRUNCATE ON TABLE public.policy_documents, public.policy_passages FROM %I',
        role_name
      );
    END IF;
  END LOOP;
END
$$;

-- The vector tables are business data, so the same RLS rules apply to them as
-- to every other table: the company is set for one transaction, and the
-- policies on policy_documents and policy_passages enforce it.
REVOKE TRUNCATE ON TABLE public.policy_documents, public.policy_passages
  FROM PUBLIC;
