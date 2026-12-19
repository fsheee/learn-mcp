-- Align the business schema with the verified orgId in the request context.
ALTER TABLE public.company
  ADD COLUMN org_id TEXT GENERATED ALWAYS AS (id) STORED;

ALTER TABLE public.app_user RENAME COLUMN company_id TO org_id;
ALTER TABLE public.category RENAME COLUMN company_id TO org_id;
ALTER TABLE public.customer RENAME COLUMN company_id TO org_id;
ALTER TABLE public.product RENAME COLUMN company_id TO org_id;
ALTER TABLE public."order" RENAME COLUMN company_id TO org_id;
ALTER TABLE public.order_item RENAME COLUMN company_id TO org_id;
ALTER TABLE staging.flat_sales RENAME COLUMN company_id TO org_id;

DO $$
DECLARE
  relation_name TEXT;
  relations TEXT[] := ARRAY[
    'public.company',
    'public.app_user',
    'public.category',
    'public.customer',
    'public.product',
    'public."order"',
    'public.order_item',
    'staging.flat_sales'
  ];
BEGIN
  FOREACH relation_name IN ARRAY relations LOOP
    IF to_regclass(relation_name) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', relation_name);
      EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', relation_name);
      EXECUTE format(
        'CREATE POLICY tenant_isolation ON %s
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
        relation_name
      );
    END IF;
  END LOOP;
END
$$;

REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public, staging
  FROM PUBLIC, stockroom_step06_connector;
REVOKE SELECT ON ALL TABLES IN SCHEMA public, staging
  FROM PUBLIC, stockroom_step06_connector;
GRANT SELECT ON TABLE
  public.company,
  public.app_user,
  public.category,
  public.customer,
  public.product,
  public."order",
  public.order_item,
  staging.flat_sales
TO stockroom_step06_connector;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public, staging
  FROM PUBLIC, stockroom_step06_connector;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA staging
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Seed reads the shared demo tenant, then writes only under the destination
-- tenant context. Temp tables carry the copied rows across those contexts.
-- The prior function uses p_company_id; PostgreSQL cannot rename its argument
-- with CREATE OR REPLACE, so replace that exact overload first.
DROP FUNCTION IF EXISTS public.seed_demo_data_for_company(TEXT, TEXT, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.seed_demo_data_for_company(
  p_org_id TEXT,
  p_user_id TEXT,
  p_user_email TEXT DEFAULT NULL,
  p_user_name TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
  source_order RECORD;
  destination_customer_id BIGINT;
  destination_order_id BIGINT;
  copy_order_items BOOLEAN;
  demo_exists BOOLEAN;
BEGIN
  IF p_org_id = 'org_demo' THEN
    RAISE EXCEPTION 'Refusing to copy the demo company into itself';
  END IF;

  -- Check if demo data exists in source tables before attempting to copy
  SELECT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'company'
  ) AND EXISTS (
    SELECT 1 FROM public.company WHERE id = 'org_demo'
  ) INTO demo_exists;

  IF NOT demo_exists THEN
    RAISE NOTICE 'Demo tenant (org_demo) not found in public.company, skipping demo data copy';
    RETURN;
  END IF;

  PERFORM set_config('app.tenant_id', 'org_demo', true);

  CREATE TEMP TABLE step06_demo_categories ON COMMIT DROP AS
    SELECT name, description, sort_order
    FROM public.category
    WHERE org_id = 'org_demo';

  CREATE TEMP TABLE step06_demo_products ON COMMIT DROP AS
    SELECT sku, name, description, unit_price, cost_price, category, is_active
    FROM public.product
    WHERE org_id = 'org_demo';

  CREATE TEMP TABLE step06_demo_customers ON COMMIT DROP AS
    SELECT id, name, email, phone, address, tier
    FROM public.customer
    WHERE org_id = 'org_demo';

  CREATE TEMP TABLE step06_demo_users ON COMMIT DROP AS
    SELECT id, email, name, role
    FROM public.app_user
    WHERE org_id = 'org_demo';

  CREATE TEMP TABLE step06_demo_orders ON COMMIT DROP AS
    SELECT id, customer_id, user_id, status, total_amount, currency, ordered_at
    FROM public."order"
    WHERE org_id = 'org_demo';

  CREATE TEMP TABLE step06_demo_order_items ON COMMIT DROP AS
    SELECT item.id, item.order_id, product.sku, item.quantity, item.unit_price
    FROM public.order_item AS item
    JOIN public.product AS product
      ON product.org_id = item.org_id
     AND product.id = item.product_id
    WHERE item.org_id = 'org_demo';

  PERFORM set_config('app.tenant_id', p_org_id, true);

  INSERT INTO public.company (id, name, slug)
  VALUES (
    p_org_id,
    format('%s company', COALESCE(p_user_name, p_org_id)),
    p_org_id
  )
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.app_user (id, org_id, email, name, role)
  VALUES (
    p_user_id,
    p_org_id,
    COALESCE(p_user_email, p_user_id || '@example.invalid'),
    COALESCE(p_user_name, 'Me'),
    'admin'
  )
  ON CONFLICT (org_id, id) DO NOTHING;

  INSERT INTO public.category (org_id, name, description, sort_order)
  SELECT p_org_id, name, description, sort_order
  FROM step06_demo_categories
  ON CONFLICT (org_id, name) DO NOTHING;

  INSERT INTO public.product (
    org_id, sku, name, description, unit_price, cost_price, category, category_id, is_active
  )
  SELECT
    p_org_id,
    source.sku,
    source.name,
    source.description,
    source.unit_price,
    source.cost_price,
    source.category,
    destination_category.id,
    source.is_active
  FROM step06_demo_products AS source
  LEFT JOIN public.category AS destination_category
    ON destination_category.org_id = p_org_id
   AND destination_category.name = source.category
  ON CONFLICT (org_id, sku) DO NOTHING;

  INSERT INTO public.customer (org_id, name, email, phone, address, tier)
  SELECT p_org_id, source.name, source.email, source.phone, source.address, source.tier
  FROM step06_demo_customers AS source
  WHERE NOT EXISTS (
    SELECT 1
    FROM public.customer AS destination
    WHERE destination.org_id = p_org_id
      AND destination.name = source.name
      AND destination.email IS NOT DISTINCT FROM source.email
      AND destination.address IS NOT DISTINCT FROM source.address
  );

  INSERT INTO public.app_user (id, org_id, email, name, role)
  SELECT 'demo-' || id, p_org_id, email, name, role
  FROM step06_demo_users
  ON CONFLICT (org_id, id) DO NOTHING;

  CREATE TEMP TABLE step06_customer_map ON COMMIT DROP AS
    SELECT DISTINCT ON (source.id)
      source.id AS source_id,
      destination.id AS destination_id
    FROM step06_demo_customers AS source
    JOIN public.customer AS destination
      ON destination.org_id = p_org_id
     AND destination.name = source.name
     AND destination.email IS NOT DISTINCT FROM source.email
     AND destination.address IS NOT DISTINCT FROM source.address
    ORDER BY source.id, destination.id;

  CREATE TEMP TABLE step06_product_map ON COMMIT DROP AS
    SELECT source.sku, destination.id AS destination_id
    FROM step06_demo_products AS source
    JOIN public.product AS destination
      ON destination.org_id = p_org_id
     AND destination.sku = source.sku;

  CREATE TEMP TABLE step06_order_map (
    source_id BIGINT PRIMARY KEY,
    destination_id BIGINT NOT NULL,
    copy_items BOOLEAN NOT NULL
  ) ON COMMIT DROP;

  FOR source_order IN
    SELECT * FROM step06_demo_orders ORDER BY id
  LOOP
    SELECT destination_id INTO destination_customer_id
    FROM step06_customer_map
    WHERE source_id = source_order.customer_id;

    CONTINUE WHEN destination_customer_id IS NULL;

    SELECT id INTO destination_order_id
    FROM public."order"
    WHERE org_id = p_org_id
      AND customer_id = destination_customer_id
      AND ordered_at IS NOT DISTINCT FROM source_order.ordered_at
      AND status = source_order.status
    ORDER BY id
    LIMIT 1;

    copy_order_items := destination_order_id IS NULL;
    IF copy_order_items THEN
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
    END IF;

    INSERT INTO step06_order_map (source_id, destination_id, copy_items)
    VALUES (source_order.id, destination_order_id, copy_order_items);
  END LOOP;

  INSERT INTO public.order_item (org_id, order_id, product_id, quantity, unit_price)
  SELECT
    p_org_id,
    order_map.destination_id,
    product_map.destination_id,
    source.quantity,
    source.unit_price
  FROM step06_demo_order_items AS source
  JOIN step06_order_map AS order_map ON order_map.source_id = source.order_id
  JOIN step06_product_map AS product_map ON product_map.sku = source.sku
  WHERE order_map.copy_items;

  UPDATE public."order" AS destination
  SET total_amount = COALESCE((
    SELECT SUM(item.quantity * item.unit_price)
    FROM public.order_item AS item
    WHERE item.org_id = destination.org_id
      AND item.order_id = destination.id
  ), 0)
  WHERE destination.org_id = p_org_id;
END;
$$;
