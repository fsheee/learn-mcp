-- Step 08: pgvector, policy passages, and product description embeddings.
--
-- This migration runs on the shared Step 08 database and on the dedicated
-- enterprise database. It is safe to run on an empty database: the tables
-- are created empty and the demo product descriptions are seeded.
--
-- The connector role name matches the step number so Neon roles stay distinct.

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

-- Enable pgvector extension for vector similarity search
CREATE EXTENSION IF NOT EXISTS vector;

-- Policy documents: each document belongs to one company.
-- The document_id is a stable identifier chosen by the admin (e.g. "discounts", "returns").
CREATE TABLE IF NOT EXISTS public.policy_documents (
  org_id        TEXT NOT NULL,
  document_id   TEXT NOT NULL,
  title         TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, document_id)
);

-- Policy passages: one passage per rule, with its document, line, content, and embedding.
-- The composite primary key (org_id, document_id, line) means a document can be
-- replaced by deleting its passages and inserting new ones in one transaction.
CREATE TABLE IF NOT EXISTS public.policy_passages (
  org_id        TEXT NOT NULL,
  document_id   TEXT NOT NULL,
  line          INT  NOT NULL,
  content       TEXT NOT NULL,
  embedding     VECTOR(1024) NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, document_id, line)
);

-- Add description and description_embedding columns to products.
-- The description is one plain sentence per sample product.
-- The embedding is vector(1024) matching the bge-m3 model dimensions.
ALTER TABLE public.product
  ADD COLUMN IF NOT EXISTS description TEXT;

ALTER TABLE public.product
  ADD COLUMN IF NOT EXISTS description_embedding VECTOR(1024);

-- Seed demo product descriptions for the shared demo tenant.
-- The migration owner may not have BYPASSRLS on every environment, so turn
-- FORCE off for this one read/write and turn it straight back on.
ALTER TABLE public.product NO FORCE ROW LEVEL SECURITY;

UPDATE public.product SET description = 'A sturdy steel shelving unit for warehouse storage.' WHERE sku = 'SHLF-001' AND org_id = 'org_demo';
UPDATE public.product SET description = 'Heavy-duty plastic bins for organizing small parts.' WHERE sku = 'BIN-002' AND org_id = 'org_demo';
UPDATE public.product SET description = 'Adjustable pallet rack beams for heavy loads.' WHERE sku = 'RACK-003' AND org_id = 'org_demo';
UPDATE public.product SET description = 'Forklift-safe wire mesh decking for pallet racks.' WHERE sku = 'DECK-004' AND org_id = 'org_demo';
UPDATE public.product SET description = 'Industrial label printer for barcode labels.' WHERE sku = 'LBL-005' AND org_id = 'org_demo';
UPDATE public.product SET description = 'Magnetic label holders for metal shelving.' WHERE sku = 'MAG-006' AND org_id = 'org_demo';
UPDATE public.product SET description = 'Cold-storage rated shelving for vaccine refrigerators.' WHERE sku = 'COLD-007' AND org_id = 'org_demo';
UPDATE public.product SET description = 'Temperature-monitored freezer boxes for pharmaceuticals.' WHERE sku = 'FREEZE-008' AND org_id = 'org_demo';
UPDATE public.product SET description = 'Insulated shipping containers for cold chain logistics.' WHERE sku = 'SHIP-009' AND org_id = 'org_demo';
UPDATE public.product SET description = 'Dry ice packs for ultra-low temperature transport.' WHERE sku = 'ICE-010' AND org_id = 'org_demo';

ALTER TABLE public.product FORCE ROW LEVEL SECURITY;

-- Row-level security on policy_documents
ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.policy_documents;
CREATE POLICY tenant_isolation ON public.policy_documents
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Row-level security on policy_passages
ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.policy_passages;
CREATE POLICY tenant_isolation ON public.policy_passages
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector role may read policy documents and passages, and write them (for add_policy_document).
-- It may also read product descriptions and embeddings.
REVOKE ALL ON TABLE public.policy_documents FROM stockroom_step08_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.policy_documents TO stockroom_step08_connector;

REVOKE ALL ON TABLE public.policy_passages FROM stockroom_step08_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.policy_passages TO stockroom_step08_connector;

-- Product already has SELECT grant from step 07/09, just ensure description columns are accessible
GRANT SELECT ON TABLE public.product TO stockroom_step08_connector;

-- RLS does not apply to TRUNCATE, so remove it from both roles and PUBLIC.
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public
  FROM PUBLIC, stockroom_step08_connector;

-- No SECURITY DEFINER function or non-invoker view for the connector role.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public
  FROM PUBLIC, stockroom_step08_connector;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Grant usage on vector functions if needed (pgvector functions are in public schema by default)
GRANT USAGE ON SCHEMA public TO stockroom_step08_connector;