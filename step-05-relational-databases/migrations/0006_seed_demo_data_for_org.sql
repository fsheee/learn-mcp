-- Align the legacy tenant column with the deployed org_id schema without
-- recreating tables. PostgreSQL updates dependent keys, indexes and FKs.

DROP FUNCTION IF EXISTS public.seed_demo_data_for_company(TEXT, TEXT, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.seed_demo_data_for_company(TEXT, TEXT);

DO $$
DECLARE
  target RECORD;
  has_company_id BOOLEAN;
  has_org_id BOOLEAN;
BEGIN
  FOR target IN
    SELECT * FROM (VALUES
      ('staging', 'flat_sales'),
      ('public', 'app_user'),
      ('public', 'category'),
      ('public', 'customer'),
      ('public', 'product'),
      ('public', 'order'),
      ('public', 'order_item')
    ) AS tenant_tables(schema_name, table_name)
  LOOP
    IF to_regclass(format('%I.%I', target.schema_name, target.table_name)) IS NULL THEN
      RAISE EXCEPTION 'Required table %.% does not exist',
        target.schema_name, target.table_name;
    END IF;

    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target.schema_name
        AND table_name = target.table_name
        AND column_name = 'company_id'
    )
    INTO has_company_id;

    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = target.schema_name
        AND table_name = target.table_name
        AND column_name = 'org_id'
    )
    INTO has_org_id;

    IF has_company_id AND has_org_id THEN
      RAISE EXCEPTION 'Both company_id and org_id exist on %.%; refusing an ambiguous rename',
        target.schema_name, target.table_name;
    ELSIF has_company_id THEN
      EXECUTE format(
        'ALTER TABLE %I.%I RENAME COLUMN company_id TO org_id',
        target.schema_name,
        target.table_name
      );
    ELSIF NOT has_org_id THEN
      RAISE EXCEPTION 'Neither company_id nor org_id exists on %.%',
        target.schema_name, target.table_name;
    END IF;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.seed_demo_data_for_company(
  p_org_id TEXT,
  p_user_id TEXT
)
RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
  tenant_column CONSTANT TEXT := 'org_id';
  required_table TEXT;
  target_user_exists BOOLEAN;
  source_data_exists BOOLEAN;
  source_order RECORD;
  source_item RECORD;
  destination_customer_id BIGINT;
  destination_product_id BIGINT;
  destination_order_id BIGINT;
  seeded_order_ids BIGINT[] := ARRAY[]::BIGINT[];
BEGIN
  IF NULLIF(BTRIM(p_org_id), '') IS NULL
     OR NULLIF(BTRIM(p_user_id), '') IS NULL THEN
    RAISE EXCEPTION 'A verified organization ID and user ID are required';
  END IF;

  IF p_org_id = 'org_demo' THEN
    RAISE EXCEPTION 'Refusing to copy demo data into the source organization';
  END IF;

  FOREACH required_table IN ARRAY ARRAY[
    'app_user', 'category', 'customer', 'product', 'order', 'order_item'
  ]
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns AS c
      WHERE c.table_schema = 'public'
        AND c.table_name = required_table
        AND c.column_name = tenant_column
    ) THEN
      RAISE EXCEPTION 'Expected tenant column % is missing from public.%', tenant_column, required_table;
    END IF;
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM public.company WHERE id = p_org_id) THEN
    RAISE EXCEPTION 'Organization % does not already exist in public.company', p_org_id;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.company WHERE id = 'org_demo') THEN
    RAISE EXCEPTION 'The source demo organization does not exist';
  END IF;

  EXECUTE format(
    'SELECT EXISTS (
       SELECT 1 FROM public.app_user
       WHERE %I = $1 AND id = $2
     )',
    tenant_column
  )
  INTO target_user_exists
  USING p_org_id, p_user_id;

  IF NOT target_user_exists THEN
    RAISE EXCEPTION 'User % is not an existing member of organization %', p_user_id, p_org_id;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_org_id, 0));

  EXECUTE format(
    'SELECT EXISTS (SELECT 1 FROM public.customer WHERE %I = $1)
       AND EXISTS (SELECT 1 FROM public.category WHERE %I = $1)
       AND EXISTS (SELECT 1 FROM public.product WHERE %I = $1)
       AND EXISTS (SELECT 1 FROM public."order" WHERE %I = $1)',
    tenant_column, tenant_column, tenant_column, tenant_column
  )
  INTO source_data_exists
  USING 'org_demo';

  IF NOT source_data_exists THEN
    RAISE EXCEPTION 'The source demo organization is missing required business data';
  END IF;

  EXECUTE format(
    'INSERT INTO public.category (%1$I, name, description, sort_order)
     SELECT $1, name, description, sort_order
     FROM public.category
     WHERE %1$I = ''org_demo''
     ON CONFLICT DO NOTHING',
    tenant_column
  )
  USING p_org_id;

  EXECUTE format(
    'INSERT INTO public.product (
       %1$I, sku, name, description, unit_price, cost_price,
       category, category_id, is_active
     )
     SELECT $1, source.sku, source.name, source.description,
            source.unit_price, source.cost_price, source.category,
            destination_category.id, source.is_active
     FROM public.product AS source
     LEFT JOIN public.category AS destination_category
       ON destination_category.%1$I = $1
      AND destination_category.name = source.category
     WHERE source.%1$I = ''org_demo''
     ON CONFLICT DO NOTHING',
    tenant_column
  )
  USING p_org_id;

  EXECUTE format(
    'INSERT INTO public.customer (%1$I, name, email, phone, address, tier)
     SELECT $1, source.name, source.email, source.phone, source.address, source.tier
     FROM public.customer AS source
     WHERE source.%1$I = ''org_demo''
       AND NOT EXISTS (
         SELECT 1
         FROM public.customer AS destination
         WHERE destination.%1$I = $1
           AND destination.name = source.name
           AND destination.email IS NOT DISTINCT FROM source.email
           AND destination.address IS NOT DISTINCT FROM source.address
       )',
    tenant_column
  )
  USING p_org_id;

  EXECUTE format(
    'INSERT INTO public.app_user (%1$I, id, email, name, role)
     SELECT $1, ''demo-'' || source.id, source.email, source.name, source.role
     FROM public.app_user AS source
     WHERE source.%1$I = ''org_demo''
     ON CONFLICT DO NOTHING',
    tenant_column
  )
  USING p_org_id;

  FOR source_order IN EXECUTE format(
    'SELECT id, customer_id, user_id, status, currency, ordered_at
     FROM public."order"
     WHERE %I = $1
     ORDER BY id',
    tenant_column
  )
  USING 'org_demo'
  LOOP
    EXECUTE format(
      'SELECT destination.id
       FROM public.customer AS source
       JOIN public.customer AS destination
         ON destination.%1$I = $1
        AND destination.name = source.name
        AND destination.email IS NOT DISTINCT FROM source.email
        AND destination.address IS NOT DISTINCT FROM source.address
       WHERE source.%1$I = $2
         AND source.id = $3
       ORDER BY destination.id
       LIMIT 1',
      tenant_column
    )
    INTO destination_customer_id
    USING p_org_id, 'org_demo', source_order.customer_id;

    IF destination_customer_id IS NULL THEN
      RAISE EXCEPTION 'Could not map source customer for demo order %', source_order.id;
    END IF;

    EXECUTE format(
      'SELECT id
       FROM public."order"
       WHERE %1$I = $1
         AND customer_id = $2
         AND user_id = $3
         AND status = $4
         AND currency = $5
         AND ordered_at IS NOT DISTINCT FROM $6
       ORDER BY id
       LIMIT 1',
      tenant_column
    )
    INTO destination_order_id
    USING p_org_id,
          destination_customer_id,
          'demo-' || source_order.user_id,
          source_order.status,
          source_order.currency,
          source_order.ordered_at;

    CONTINUE WHEN destination_order_id IS NOT NULL;

    EXECUTE format(
      'INSERT INTO public."order" (
         %1$I, customer_id, user_id, status, total_amount, currency, ordered_at
       )
       VALUES ($1, $2, $3, $4, 0, $5, $6)
       RETURNING id',
      tenant_column
    )
    INTO destination_order_id
    USING p_org_id,
          destination_customer_id,
          'demo-' || source_order.user_id,
          source_order.status,
          source_order.currency,
          source_order.ordered_at;

    seeded_order_ids := array_append(seeded_order_ids, destination_order_id);

    FOR source_item IN EXECUTE format(
      'SELECT item.quantity, item.unit_price, product.sku
       FROM public.order_item AS item
       JOIN public.product AS product
         ON product.%1$I = item.%1$I
        AND product.id = item.product_id
       WHERE item.%1$I = $1
         AND item.order_id = $2
       ORDER BY item.id',
      tenant_column
    )
    USING 'org_demo', source_order.id
    LOOP
      EXECUTE format(
        'SELECT id
         FROM public.product
         WHERE %1$I = $1 AND sku = $2
         ORDER BY id
         LIMIT 1',
        tenant_column
      )
      INTO destination_product_id
      USING p_org_id, source_item.sku;

      IF destination_product_id IS NULL THEN
        RAISE EXCEPTION 'Could not map demo product SKU %', source_item.sku;
      END IF;

      EXECUTE format(
        'INSERT INTO public.order_item (
           %1$I, order_id, product_id, quantity, unit_price
         )
         VALUES ($1, $2, $3, $4, $5)',
        tenant_column
      )
      USING p_org_id,
            destination_order_id,
            destination_product_id,
            source_item.quantity,
            source_item.unit_price;
    END LOOP;
  END LOOP;

  IF cardinality(seeded_order_ids) > 0 THEN
    EXECUTE format(
      'UPDATE public."order" AS destination
       SET total_amount = COALESCE((
         SELECT SUM(item.quantity * item.unit_price)
         FROM public.order_item AS item
         WHERE item.%1$I = destination.%1$I
           AND item.order_id = destination.id
       ), 0)
       WHERE destination.%1$I = $1
         AND destination.id = ANY($2)',
      tenant_column
    )
    USING p_org_id, seeded_order_ids;
  END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.seed_demo_data_for_company(TEXT, TEXT)
  FROM PUBLIC;
