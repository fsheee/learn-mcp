-- Step 12: imports table for bulk order imports via Cloudflare Queues.
--
-- Every import job carries the tenant envelope (org_id, user_id, request_id)
-- from the authenticated caller. The queue consumer re-checks membership and
-- role before each consequential write. Status transitions:
--   pending -> processing -> completed | failed
-- At-least-once delivery means the consumer must be idempotent; the
-- (org_id, request_id) unique index enforces this.

CREATE TABLE IF NOT EXISTS public.imports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id UUID NOT NULL,
  user_id UUID NOT NULL,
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

-- Row-level security: only rows for the current tenant are visible.
ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;

-- Policy: users see only their company's imports.
CREATE POLICY imports_tenant_isolation ON public.imports
  USING (org_id = current_setting('app.tenant_id', true)::UUID)
  WITH CHECK (org_id = current_setting('app.tenant_id', true)::UUID);

-- Index for listing imports by company, newest first.
CREATE INDEX IF NOT EXISTS imports_org_created_at_desc
  ON public.imports (org_id, created_at DESC);

-- Grant to connector role (already has SELECT/INSERT/UPDATE on public schema tables).
GRANT SELECT, INSERT, UPDATE ON public.imports TO connector;