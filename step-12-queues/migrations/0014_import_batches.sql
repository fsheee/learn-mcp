-- Step 12: per-batch progress for at-least-once delivery, plus a repair for
-- any branch that already applied an earlier draft of 0013.
--
-- A queue batch can be delivered more than once. Plain counter increments in
-- `imports` would then count the same rows twice, and "the last batch finished"
-- would depend on delivery order. `import_batches` records each batch when it
-- starts, in the same transaction as its rows. A redelivered batch finds its
-- row and is skipped, so progress is counted once; the import is complete when
-- rows_processed reaches total_rows.

-- Earlier draft of 0013 used UUID for org_id/user_id and a policy that cast the
-- tenant setting to UUID. Better Auth company and user IDs are text, so convert
-- the columns in place and recreate the policy with the text comparison every
-- other table uses. On a fresh branch this block does nothing.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'imports'
      AND column_name = 'org_id'
      AND data_type = 'uuid'
  ) THEN
    ALTER TABLE public.imports ALTER COLUMN org_id TYPE TEXT USING org_id::text;
    ALTER TABLE public.imports ALTER COLUMN user_id TYPE TEXT USING user_id::text;
  END IF;
END
$$;

ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS imports_tenant_isolation ON public.imports;
DROP POLICY IF EXISTS tenant_isolation ON public.imports;
CREATE POLICY tenant_isolation ON public.imports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON TABLE public.imports
  TO stockroom_step07_connector;

CREATE TABLE IF NOT EXISTS public.import_batches (
  import_id UUID NOT NULL REFERENCES public.imports(id) ON DELETE CASCADE,
  batch_index INT NOT NULL CHECK (batch_index >= 0),
  org_id TEXT NOT NULL,
  rows_in_batch INT NOT NULL CHECK (rows_in_batch > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (import_id, batch_index)
);

ALTER TABLE public.import_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_batches FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.import_batches;
CREATE POLICY tenant_isolation ON public.import_batches
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE INDEX IF NOT EXISTS import_batches_org_created_at
  ON public.import_batches (org_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE ON TABLE public.import_batches
  TO stockroom_step07_connector;
