-- Step 08: Enable pgvector and add policy_documents and policy_passages tables
-- with row-level security, plus description and embedding columns on products.
--
-- This migration runs on every tenant database (shared and enterprise).
-- It is safe to run multiple times: IF NOT EXISTS guards prevent errors.

-- Enable the vector extension
CREATE EXTENSION IF NOT EXISTS vector;

-- policy_documents: one row per policy document, owned by a company
CREATE TABLE IF NOT EXISTS public.policy_documents (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           TEXT NOT NULL,
  title            TEXT NOT NULL,
  path             TEXT,          -- S3 or storage path to the full document
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- RLS on policy_documents: users can only see their own company's documents
ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS policy_documents_org_isolation ON public.policy_documents;
CREATE POLICY policy_documents_org_isolation ON public.policy_documents
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- policy_passages: one row per passage (one rule per document), with embedding
CREATE TABLE IF NOT EXISTS public.policy_passages (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  doc_id           UUID NOT NULL REFERENCES public.policy_documents(id) ON DELETE CASCADE,
  org_id           TEXT NOT NULL,
  line             INTEGER NOT NULL,          -- line number in the original document
  content          TEXT NOT NULL,             -- the passage text
  embedding        vector(1024) NOT NULL,   -- embedding vector for meaning search
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- RLS on policy_passages: users can only see their own company's passages
ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS policy_passages_org_isolation ON public.policy_passages;
CREATE POLICY policy_passages_org_isolation ON public.policy_passages
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Index for fast similarity search (created after data is loaded)
-- HNSW index with 1,024 dimensions, ef_construction=128, M=16
-- This is created lazily; see scripts/embed.ts for when to create or update it.
CREATE INDEX IF NOT EXISTS policy_passages_embedding_idx
  ON public.policy_passages USING hnsw (embedding vector_cosine_ops);
-- HNSW index for fast similarity search on cosine distance.
-- To tune after data is loaded, run:
--   ALTER INDEX policy_passages_embedding_idx SET (hnsw.ef_construction = 128, hnsw.m = 16);

-- Products table: add description and description_embedding columns
-- These are added to the existing public.product table. If the column already
-- exists (from a previous run), ALTER TABLE will skip it.

DO $$
BEGIN
  -- Add description column if it doesn't exist
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'product' AND column_name = 'description'
  ) THEN
    ALTER TABLE public.product ADD COLUMN description TEXT;
  END IF;

  -- Add description_embedding column if it doesn't exist
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'product' AND column_name = 'description_embedding'
  ) THEN
    ALTER TABLE public.product ADD COLUMN description_embedding vector(1024);
  END IF;
END
$$;

-- RLS on product.description_embedding (read-only for the connector role)
-- The connector role already has SELECT on product, so no additional GRANT needed
-- as long as the column is part of the table the role can read.

-- Comment: This migration enables pgvector and adds the tables and columns
-- needed for search by meaning. The policy_documents and policy_passages tables
-- store company-scoped policy documents and their embedded passages. The product
-- table gets description and description_embedding columns so products can also
-- be searched by meaning alongside policies.

-- To create the HNSW index after data is loaded, run:
--   CREATE INDEX IF NOT EXISTS policy_passages_embedding_idx
--     ON public.policy_passages (embedding vector_cosine_ops);
--   ALTER INDEX policy_passages_embedding_idx SET (hnsw.ef_construction = 128, hnsw.m = 16);