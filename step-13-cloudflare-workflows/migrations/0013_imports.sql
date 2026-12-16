-- Step 13: imports table for bulk order imports via Cloudflare Queues.
--
-- Every import job carries the tenant envelope (org_id, user_id, request_id)
-- from the authenticated caller. The queue consumer re-checks membership
-- before each batch and RLS checks the company on every statement. Status
-- transitions:
--   pending -> processing -> completed | failed
--
-- org_id, user_id and request_id are TEXT because Better Auth company and user
-- IDs are text, the same as `company.id` and `app_user.id` used by every other
-- business table in this database.

CREATE TABLE IF NOT EXISTS public.imports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  filename TEXT,
  total_rows INT NOT NULL DEFAULT 0,
  rows_processed INT NOT NULL DEFAULT 0,
  rows_succeeded INT NOT NULL DEFAULT 0,
  rows_failed INT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT imports_org_request_unique UNIQUE (org_id, request_id)
);

-- Row-level security: only rows for the current tenant are visible, and a
-- write must carry the same tenant. FORCE makes the policy apply to the table
-- owner too, the same as every business table in migration 0007.
ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.imports;
CREATE POLICY tenant_isolation ON public.imports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Index for listing imports by company, newest first.
CREATE INDEX IF NOT EXISTS imports_org_created_at_desc
  ON public.imports (org_id, created_at DESC);

-- The Worker connects as the least-privilege connector role from step 7. A tool
-- creates and updates import rows; nobody deletes them, so DELETE is not granted.
GRANT SELECT, INSERT, UPDATE ON TABLE public.imports
  TO stockroom_step07_connector;
