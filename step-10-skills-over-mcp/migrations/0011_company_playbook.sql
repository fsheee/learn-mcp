-- Step 10: the company playbook that the per-company skill is built from.
--
-- These are ordinary columns on the existing settings row, so the same tenant
-- transaction, the same row-level security policy and the same KV cache key
-- cover them. Admins write them through `update_company_playbook`; the server
-- renders them into a skill as quoted data, never as instructions.
--
-- The connector role already holds INSERT and UPDATE on the whole table
-- (migration 0009), so new columns need no extra grant.

ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS sales_target_monthly   NUMERIC(14, 2)
    CHECK (sales_target_monthly IS NULL OR sales_target_monthly >= 0),
  ADD COLUMN IF NOT EXISTS sales_target_quarterly NUMERIC(14, 2)
    CHECK (sales_target_quarterly IS NULL OR sales_target_quarterly >= 0),
  ADD COLUMN IF NOT EXISTS product_terms          TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS sign_off_steps         TEXT NOT NULL DEFAULT '';
