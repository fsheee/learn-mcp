-- Copy the complete demo dataset into an existing signed-in user's company.
-- The company and user IDs must come from the authentication database; this
-- function creates only their matching business-database rows.

DROP FUNCTION IF EXISTS public.seed_demo_data_for_company(TEXT, TEXT);
DROP FUNCTION IF EXISTS public.seed_demo_data_for_company(TEXT, TEXT, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.seed_demo_data_for_company(
  p_company_id TEXT,
  p_user_id TEXT,
  p_user_email TEXT DEFAULT NULL,
  p_user_name TEXT DEFAULT NULL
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
BEGIN
  IF NULLIF(BTRIM(p_company_id), '') IS NULL
     OR NULLIF(BTRIM(p_user_id), '') IS NULL THEN
    RAISE EXCEPTION 'A verified company ID and user ID are required';
  END IF;

  IF p_company_id = 'org_demo' THEN
    RAISE EXCEPTION 'Refusing to copy demo data into the source company';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_company_id, 0));

  IF NOT EXISTS (SELECT 1 FROM public.company WHERE id = 'org_demo')
     OR NOT EXISTS (SELECT 1 FROM public.customer WHERE company_id = 'org_demo')
     OR NOT EXISTS (SELECT 1 FROM public.product WHERE company_id = 'org_demo')
     OR NOT EXISTS (SELECT 1 FROM public."order" WHERE company_id = 'org_demo') THEN
    RAISE EXCEPTION 'The source demo company is incomplete';
  END IF;

  INSERT INTO public.company (id, name, slug)
  VALUES (
    p_company_id,
    format('%s company', COALESCE(NULLIF(BTRIM(p_user_name), ''), p_company_id)),
    p_company_id
  )
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.app_user (id, company_id, email, name, role)
  VALUES (
    p_user_id,
    p_company_id,
    COALESCE(NULLIF(BTRIM(p_user_email), ''), p_user_id || '@example.invalid'),
    COALESCE(NULLIF(BTRIM(p_user_name), ''), 'Company admin'),
    'admin'
  )
  ON CONFLICT (company_id, id) DO NOTHING;

  INSERT INTO public.category (company_id, name, description, sort_order)
  SELECT p_company_id, name, description, sort_order
  FROM public.category
  WHERE company_id = 'org_demo'
  ON CONFLICT (company_id, name) DO NOTHING;

  INSERT INTO public.product (
    company_id, sku, name, description, unit_price, cost_price,
    category, category_id, is_active
  )
  SELECT
    p_company_id, source.sku, source.name, source.description,
    source.unit_price, source.cost_price, source.category,
    destination_category.id, source.is_active
  FROM public.product AS source
  LEFT JOIN public.category AS destination_category
    ON destination_category.company_id = p_company_id
   AND destination_category.name = source.category
  WHERE source.company_id = 'org_demo'
  ON CONFLICT (company_id, sku) DO NOTHING;

  UPDATE public.product AS destination
  SET category_id = category.id
  FROM public.category AS category
  WHERE destination.company_id = p_company_id
    AND category.company_id = p_company_id
    AND category.name = destination.category
    AND destination.category_id IS DISTINCT FROM category.id;

  INSERT INTO public.customer (company_id, name, email, phone, address, tier)
  SELECT p_company_id, source.name, source.email, source.phone, source.address, source.tier
  FROM public.customer AS source
  WHERE source.company_id = 'org_demo'
    AND NOT EXISTS (
      SELECT 1
      FROM public.customer AS destination
      WHERE destination.company_id = p_company_id
        AND destination.name = source.name
        AND destination.email IS NOT DISTINCT FROM source.email
        AND destination.address IS NOT DISTINCT FROM source.address
    );

  INSERT INTO public.app_user (id, company_id, email, name, role)
  SELECT 'demo-' || source.id, p_company_id, source.email, source.name, source.role
  FROM public.app_user AS source
  WHERE source.company_id = 'org_demo'
  ON CONFLICT (company_id, id) DO NOTHING;

  FOR source_order IN
    SELECT id, customer_id, user_id, status, total_amount, currency, ordered_at
    FROM public."order"
    WHERE company_id = 'org_demo'
    ORDER BY id
  LOOP
    SELECT destination.id
    INTO destination_customer_id
    FROM public.customer AS source
    JOIN public.customer AS destination
      ON destination.company_id = p_company_id
     AND destination.name = source.name
     AND destination.email IS NOT DISTINCT FROM source.email
     AND destination.address IS NOT DISTINCT FROM source.address
    WHERE source.company_id = 'org_demo'
      AND source.id = source_order.customer_id
    ORDER BY destination.id
    LIMIT 1;

    IF destination_customer_id IS NULL THEN
      RAISE EXCEPTION 'Could not map source customer for demo order %', source_order.id;
    END IF;

    SELECT id
    INTO destination_order_id
    FROM public."order"
    WHERE company_id = p_company_id
      AND customer_id = destination_customer_id
      AND ordered_at IS NOT DISTINCT FROM source_order.ordered_at
      AND status = source_order.status
    ORDER BY id
    LIMIT 1;

    CONTINUE WHEN destination_order_id IS NOT NULL;

    INSERT INTO public."order" (
      company_id, customer_id, user_id, status, total_amount, currency, ordered_at
    )
    VALUES (
      p_company_id,
      destination_customer_id,
      'demo-' || source_order.user_id,
      source_order.status,
      0,
      source_order.currency,
      source_order.ordered_at
    )
    RETURNING id INTO destination_order_id;

    FOR source_item IN
      SELECT item.quantity, item.unit_price, product.sku
      FROM public.order_item AS item
      JOIN public.product AS product
        ON product.company_id = item.company_id
       AND product.id = item.product_id
      WHERE item.company_id = 'org_demo'
        AND item.order_id = source_order.id
      ORDER BY item.id
    LOOP
      SELECT id
      INTO destination_product_id
      FROM public.product
      WHERE company_id = p_company_id
        AND sku = source_item.sku;

      IF destination_product_id IS NULL THEN
        RAISE EXCEPTION 'Could not map demo product SKU %', source_item.sku;
      END IF;

      INSERT INTO public.order_item (
        company_id, order_id, product_id, quantity, unit_price
      )
      VALUES (
        p_company_id,
        destination_order_id,
        destination_product_id,
        source_item.quantity,
        source_item.unit_price
      );
    END LOOP;
  END LOOP;

  UPDATE public."order" AS destination
  SET total_amount = COALESCE((
    SELECT SUM(item.line_total)
    FROM public.order_item AS item
    WHERE item.company_id = destination.company_id
      AND item.order_id = destination.id
  ), 0)
  WHERE destination.company_id = p_company_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.seed_demo_data_for_company(TEXT, TEXT, TEXT, TEXT)
  FROM PUBLIC;
