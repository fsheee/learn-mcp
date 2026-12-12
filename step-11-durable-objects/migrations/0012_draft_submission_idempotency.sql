-- Step 11: make draft submission idempotent.
--
-- A draft is written to a Durable Object, and submitting it writes an order to
-- Neon. A reply can be lost after the order is saved and before the draft is
-- cleared, so a user (or the model) may retry. The draft's own ID travels with
-- the order as `idempotency_key`; the unique index lets the database return the
-- first order instead of creating a second. Direct `create_order` calls leave
-- the column NULL, and PostgreSQL allows many NULLs in a unique index.
--
-- The connector role already holds SELECT and INSERT on public."order"
-- (migration 0009), so a new nullable column needs no extra grant.

ALTER TABLE public."order"
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS order_org_idempotency_key
  ON public."order" (org_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
