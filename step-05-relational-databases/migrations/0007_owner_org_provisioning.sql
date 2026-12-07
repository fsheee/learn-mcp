-- Provision the demo dataset for one owner organization, keyed by ORG_ID.
--
-- The demo rows in 0000 and 0002 belong to the separate source company
-- 'org_demo'. The tenant-scoped tools only read rows whose org_id is the
-- signed-in company, so an owner organization sees nothing until the dataset is
-- copied into it. This migration defines a seed function that:
--
--   * uses ORG_ID itself as the owner's company id (no separate company id),
--   * creates the owner's company and membership rows when they are missing,
--   * copies categories, products, customers, demo reps, orders and order items
--     from 'org_demo' into one organization only,
--   * is idempotent, so running it again adds nothing.
--
-- The previous two-argument function still referred to the removed company_id
-- column and could not run against the applied org_id schema. This replaces it
-- with an org_id version. The four-argument overload is left untouched so step
-- 06 code that still calls it is not changed.

DROP FUNCTION IF EXISTS public.seed_demo_data_for_company(TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.seed_demo_data_for_company(
  p_org_id TEXT,
  p_user_id TEXT
)
RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
  source_order RECORD;
  source_item RECORD;
  destination_customer_id BIGINT;
  destination_product_id BIGINT;
  destination_order_id BIGINT;
  seeded_order_ids BIGINT[] := ARRAY[]::BIGINT[];
BEGIN
  IF NULLIF(BTRIM(p_org_id), '') IS NULL
     OR NULLIF(BTRIM(p_user_id), '') IS NULL THEN
    RAISE EXCEPTION 'A verified ORG_ID and user ID are required';
  END IF;

  IF p_org_id = 'org_demo' THEN
    RAISE EXCEPTION 'Refusing to seed the demo source organization';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.company WHERE id = 'org_demo')
     OR NOT EXISTS (SELECT 1 FROM public.customer WHERE org_id = 'org_demo')
     OR NOT EXISTS (SELECT 1 FROM public.product WHERE org_id = 'org_demo')
     OR NOT EXISTS (SELECT 1 FROM public."order" WHERE org_id = 'org_demo') THEN
    RAISE EXCEPTION 'The source demo organization is incomplete';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_org_id, 0));

  -- The owner organization: its id is ORG_ID itself, not a separate company id.
  INSERT INTO public.company (id, name, slug)
  VALUES (p_org_id, 'Stockroom demo', p_org_id)
  ON CONFLICT (id) DO NOTHING;

  -- The owner's membership row.
  INSERT INTO public.app_user (org_id, id, email, name, role)
  VALUES (p_org_id, p_user_id, p_user_id || '@owner.invalid', 'Owner', 'admin')
  ON CONFLICT (org_id, id) DO NOTHING;

  INSERT INTO public.category (org_id, name, description, sort_order)
  SELECT p_org_id, name, description, sort_order
  FROM public.category
  WHERE org_id = 'org_demo'
  ON CONFLICT (org_id, name) DO NOTHING;

  INSERT INTO public.product (
    org_id, sku, name, description, unit_price, cost_price,
    category, category_id, is_active
  )
  SELECT
    p_org_id, source.sku, source.name, source.description,
    source.unit_price, source.cost_price, source.category,
    destination_category.id, source.is_active
  FROM public.product AS source
  LEFT JOIN public.category AS destination_category
    ON destination_category.org_id = p_org_id
   AND destination_category.name = source.category
  WHERE source.org_id = 'org_demo'
  ON CONFLICT (org_id, sku) DO NOTHING;

  UPDATE public.product AS destination
  SET category_id = category.id
  FROM public.category AS category
  WHERE destination.org_id = p_org_id
    AND category.org_id = p_org_id
    AND category.name = destination.category
    AND destination.category_id IS DISTINCT FROM category.id;

  INSERT INTO public.customer (org_id, name, email, phone, address, tier)
  SELECT p_org_id, source.name, source.email, source.phone, source.address, source.tier
  FROM public.customer AS source
  WHERE source.org_id = 'org_demo'
    AND NOT EXISTS (
      SELECT 1
      FROM public.customer AS destination
      WHERE destination.org_id = p_org_id
        AND destination.name = source.name
        AND destination.email IS NOT DISTINCT FROM source.email
        AND destination.address IS NOT DISTINCT FROM source.address
    );

  INSERT INTO public.app_user (org_id, id, email, name, role)
  SELECT p_org_id, 'demo-' || source.id, source.email, source.name, source.role
  FROM public.app_user AS source
  WHERE source.org_id = 'org_demo'
  ON CONFLICT (org_id, id) DO NOTHING;

  FOR source_order IN
    SELECT id, customer_id, user_id, status, currency, ordered_at
    FROM public."order"
    WHERE org_id = 'org_demo'
    ORDER BY id
  LOOP
    SELECT destination.id
    INTO destination_customer_id
    FROM public.customer AS source
    JOIN public.customer AS destination
      ON destination.org_id = p_org_id
     AND destination.name = source.name
     AND destination.email IS NOT DISTINCT FROM source.email
     AND destination.address IS NOT DISTINCT FROM source.address
    WHERE source.org_id = 'org_demo'
      AND source.id = source_order.customer_id
    ORDER BY destination.id
    LIMIT 1;

    IF destination_customer_id IS NULL THEN
      RAISE EXCEPTION 'Could not map source customer for demo order %', source_order.id;
    END IF;

    SELECT id
    INTO destination_order_id
    FROM public."order"
    WHERE org_id = p_org_id
      AND customer_id = destination_customer_id
      AND user_id = 'demo-' || source_order.user_id
      AND status = source_order.status
      AND currency = source_order.currency
      AND ordered_at IS NOT DISTINCT FROM source_order.ordered_at
    ORDER BY id
    LIMIT 1;

    CONTINUE WHEN destination_order_id IS NOT NULL;

    INSERT INTO public."order" (
      org_id, customer_id, user_id, status, total_amount, currency, ordered_at
    )
    VALUES (
      p_org_id,
      destination_customer_id,
      'demo-' || source_order.user_id,
      source_order.status,
      0,
      source_order.currency,
      source_order.ordered_at
    )
    RETURNING id INTO destination_order_id;

    seeded_order_ids := array_append(seeded_order_ids, destination_order_id);

    FOR source_item IN
      SELECT item.quantity, item.unit_price, product.sku
      FROM public.order_item AS item
      JOIN public.product AS product
        ON product.org_id = item.org_id
       AND product.id = item.product_id
      WHERE item.org_id = 'org_demo'
        AND item.order_id = source_order.id
      ORDER BY item.id
    LOOP
      SELECT id
      INTO destination_product_id
      FROM public.product
      WHERE org_id = p_org_id
        AND sku = source_item.sku
      ORDER BY id
      LIMIT 1;

      IF destination_product_id IS NULL THEN
        RAISE EXCEPTION 'Could not map demo product SKU %', source_item.sku;
      END IF;

      INSERT INTO public.order_item (
        org_id, order_id, product_id, quantity, unit_price
      )
      VALUES (
        p_org_id,
        destination_order_id,
        destination_product_id,
        source_item.quantity,
        source_item.unit_price
      );
    END LOOP;
  END LOOP;

  IF cardinality(seeded_order_ids) > 0 THEN
    UPDATE public."order" AS destination
    SET total_amount = COALESCE((
      SELECT SUM(item.quantity * item.unit_price)
      FROM public.order_item AS item
      WHERE item.org_id = destination.org_id
        AND item.order_id = destination.id
    ), 0)
    WHERE destination.org_id = p_org_id
      AND destination.id = ANY(seeded_order_ids);
  END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.seed_demo_data_for_company(TEXT, TEXT) FROM PUBLIC;
