-- Reconcile the Step 05 branch baseline before applying the Step 06 migrations.
-- The existing normalized tables are empty, but their keys do not yet include
-- company_id and order_item is missing that tenant column.
--
-- This migration is safe to run on a fresh database (where the 1NF/2NF/3NF
-- migrations will create the correct schema from scratch). If the business
-- tables already exist (Step 05 schema), it upgrades them to the Step 06
-- schema. If they don't exist, it becomes a no-op.

DO $$
BEGIN
  -- Use catalog checks instead of direct table queries to work on fresh databases
  IF to_regclass('public.company') IS NOT NULL
     OR to_regclass('public.app_user') IS NOT NULL
     OR to_regclass('public.customer') IS NOT NULL
     OR to_regclass('public.product') IS NOT NULL
     OR to_regclass('public."order"') IS NOT NULL
     OR to_regclass('public.order_item') IS NOT NULL
  THEN
    -- Tables exist, verify they're empty
    IF EXISTS (SELECT 1 FROM public.company)
       OR EXISTS (SELECT 1 FROM public.app_user)
       OR EXISTS (SELECT 1 FROM public.customer)
       OR EXISTS (SELECT 1 FROM public.product)
       OR EXISTS (SELECT 1 FROM public."order")
       OR EXISTS (SELECT 1 FROM public.order_item)
    THEN
      RAISE EXCEPTION
        'Step 06 baseline reconciliation expects empty normalized tables; review the branch data before applying';
    END IF;
  END IF;

  IF to_regclass('public.category') IS NOT NULL THEN
    RAISE EXCEPTION
      'Step 06 baseline reconciliation expects category to be absent; review the branch schema before applying';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND (
        (table_name = 'product' AND column_name = 'category_id')
        OR (table_name = 'order_item' AND column_name = 'company_id')
      )
  ) THEN
    RAISE EXCEPTION
      'Step 06 baseline reconciliation found columns that already exist; review the branch schema before applying';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM staging.flat_sales) THEN
    RAISE EXCEPTION
      'Step 06 baseline reconciliation requires staging.flat_sales seed rows';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM staging.flat_sales
    WHERE sales_rep_role NOT IN ('member', 'admin')
       OR order_status NOT IN ('draft', 'confirmed', 'shipped', 'cancelled')
  ) THEN
    RAISE EXCEPTION
      'Step 06 baseline reconciliation found unsupported roles or order statuses in staging.flat_sales';
  END IF;
END
$$;

-- Only run the reconciliation if the Step 05 business tables exist.
-- On a fresh enterprise database they don't, and 0002/0003/0004 create
-- the correct schema with company_id in composite PKs from the start.
DO $$
BEGIN
  IF to_regclass('public."order"') IS NOT NULL THEN
    -- Drop Step 05 FKs that don't include company_id
    ALTER TABLE public."order"
      DROP CONSTRAINT order_customer_id_fkey,
      DROP CONSTRAINT order_user_id_fkey;
    ALTER TABLE public.order_item
      DROP CONSTRAINT order_item_order_id_fkey,
      DROP CONSTRAINT order_item_product_id_fkey;

    -- Add company_id to order_item and backfill from order
    ALTER TABLE public.order_item
      ADD COLUMN company_id TEXT;
    UPDATE public.order_item AS item
    SET company_id = business_order.company_id
    FROM public."order" AS business_order
    WHERE business_order.id = item.order_id;
    ALTER TABLE public.order_item
      ALTER COLUMN company_id SET NOT NULL;

    -- Recreate PKs as composite (company_id, id)
    ALTER TABLE public.app_user DROP CONSTRAINT app_user_pkey;
    ALTER TABLE public.customer DROP CONSTRAINT customer_pkey;
    ALTER TABLE public.product DROP CONSTRAINT product_pkey;
    ALTER TABLE public."order" DROP CONSTRAINT order_pkey;
    ALTER TABLE public.order_item DROP CONSTRAINT order_item_pkey;

    ALTER TABLE public.app_user
      ADD CONSTRAINT app_user_pkey PRIMARY KEY (company_id, id);
    ALTER TABLE public.customer
      ADD CONSTRAINT customer_pkey PRIMARY KEY (company_id, id);
    ALTER TABLE public.product
      ADD CONSTRAINT product_pkey PRIMARY KEY (company_id, id);
    ALTER TABLE public."order"
      ADD CONSTRAINT order_pkey PRIMARY KEY (company_id, id);
    ALTER TABLE public.order_item
      ADD CONSTRAINT order_item_pkey PRIMARY KEY (company_id, id);

    -- Recreate FKs with company_id
    ALTER TABLE public."order"
      ADD CONSTRAINT order_company_customer_fkey
        FOREIGN KEY (company_id, customer_id)
        REFERENCES public.customer (company_id, id),
      ADD CONSTRAINT order_company_user_fkey
        FOREIGN KEY (company_id, user_id)
        REFERENCES public.app_user (company_id, id);
    ALTER TABLE public.order_item
      ADD CONSTRAINT order_item_company_fkey
        FOREIGN KEY (company_id) REFERENCES public.company (id),
      ADD CONSTRAINT order_item_company_order_fkey
        FOREIGN KEY (company_id, order_id)
        REFERENCES public."order" (company_id, id) ON DELETE CASCADE,
      ADD CONSTRAINT order_item_company_product_fkey
        FOREIGN KEY (company_id, product_id)
        REFERENCES public.product (company_id, id);

    -- Create category table (Step 05 didn't have it)
    CREATE TABLE public.category (
      id          BIGSERIAL,
      company_id  TEXT NOT NULL REFERENCES public.company (id),
      name        TEXT NOT NULL,
      description TEXT,
      sort_order  INTEGER NOT NULL DEFAULT 0,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (company_id, id),
      UNIQUE (company_id, name)
    );

    -- Add category_id to product and FK
    ALTER TABLE public.product
      ADD COLUMN category_id BIGINT;
    ALTER TABLE public.product
      ADD CONSTRAINT product_company_category_fkey
        FOREIGN KEY (company_id, category_id)
        REFERENCES public.category (company_id, id)
        DEFERRABLE INITIALLY DEFERRED;

    -- Indexes
    CREATE INDEX IF NOT EXISTS idx_category_company
      ON public.category (company_id);
    CREATE INDEX IF NOT EXISTS idx_customer_company
      ON public.customer (company_id);
    CREATE INDEX IF NOT EXISTS idx_customer_tier
      ON public.customer (company_id, tier);
    CREATE INDEX IF NOT EXISTS idx_product_company
      ON public.product (company_id);
    CREATE INDEX IF NOT EXISTS idx_product_category
      ON public.product (company_id, category);
    CREATE INDEX IF NOT EXISTS idx_product_active
      ON public.product (company_id, is_active);
    CREATE INDEX IF NOT EXISTS idx_product_category_id
      ON public.product (company_id, category_id);
    CREATE INDEX IF NOT EXISTS idx_order_company
      ON public."order" (company_id);
    CREATE INDEX IF NOT EXISTS idx_order_customer
      ON public."order" (customer_id);
    CREATE INDEX IF NOT EXISTS idx_order_user
      ON public."order" (user_id);
    CREATE INDEX IF NOT EXISTS idx_order_status
      ON public."order" (company_id, status);
    CREATE INDEX IF NOT EXISTS idx_order_item_order
      ON public.order_item (order_id);
    CREATE INDEX IF NOT EXISTS idx_order_item_product
      ON public.order_item (product_id);
    CREATE INDEX IF NOT EXISTS idx_order_item_company_order
      ON public.order_item (company_id, order_id);
    CREATE INDEX IF NOT EXISTS idx_order_item_company_product
      ON public.order_item (company_id, product_id);

    -- updated_at trigger function
    CREATE OR REPLACE FUNCTION public.update_updated_at_column()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    AS $fn$
    BEGIN
      NEW.updated_at = NOW();
      RETURN NEW;
    END;
    $fn$;

    -- Triggers on all business tables
    DO $trigger$
    DECLARE
      trigger_spec RECORD;
      relation REGCLASS;
    BEGIN
      FOR trigger_spec IN
        SELECT *
        FROM (VALUES
          ('company', 'update_company_updated_at'),
          ('app_user', 'update_app_user_updated_at'),
          ('customer', 'update_customer_updated_at'),
          ('category', 'update_category_updated_at'),
          ('product', 'update_product_updated_at'),
          ('order', 'update_order_updated_at')
        ) AS expected_triggers (table_name, trigger_name)
      LOOP
        relation := to_regclass(format('public.%I', trigger_spec.table_name));
        IF NOT EXISTS (
          SELECT 1
          FROM pg_trigger
          WHERE tgrelid = relation
            AND tgname = trigger_spec.trigger_name
            AND NOT tgisinternal
        ) THEN
          EXECUTE format(
            'CREATE TRIGGER %I BEFORE UPDATE ON public.%I
             FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column()',
            trigger_spec.trigger_name,
            trigger_spec.table_name
          );
        END IF;
      END LOOP;
    END
    $trigger$;

    -- Seed from staging.flat_sales (Step 05 data)
    INSERT INTO public.company (id, name, slug)
    SELECT DISTINCT
      company_id,
      CASE WHEN company_id = 'org_demo' THEN 'Demo Company' ELSE initcap(company_id) END,
      company_id
    FROM staging.flat_sales
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO public.app_user (id, company_id, email, name, role)
    SELECT DISTINCT ON (company_id, lower(sales_rep_email))
      'user_' || md5(lower(sales_rep_email)),
      company_id,
      lower(sales_rep_email),
      sales_rep,
      sales_rep_role
    FROM staging.flat_sales
    ORDER BY company_id, lower(sales_rep_email), order_date, id
    ON CONFLICT (company_id, id) DO NOTHING;

    INSERT INTO public.customer (company_id, name, email, phone, address, tier)
    SELECT DISTINCT ON (
      company_id,
      customer_name,
      customer_email,
      customer_city
    )
      company_id,
      customer_name,
      customer_email,
      customer_phone,
      jsonb_build_object('city', customer_city),
      customer_tier
    FROM staging.flat_sales
    ORDER BY
      company_id,
      customer_name,
      customer_email,
      customer_city,
      order_date,
      id
    ON CONFLICT DO NOTHING;

    INSERT INTO public.category (company_id, name)
    SELECT DISTINCT company_id, product_category
    FROM staging.flat_sales
    WHERE product_category IS NOT NULL AND product_category <> ''
    ON CONFLICT (company_id, name) DO NOTHING;

    WITH latest_products AS (
      SELECT DISTINCT ON (company_id, product_sku)
        company_id,
        product_sku,
        product_name,
        product_category,
        product_price
      FROM staging.flat_sales
      ORDER BY company_id, product_sku, order_date DESC, id DESC
    )
    INSERT INTO public.product (
      company_id,
      sku,
      name,
      description,
      unit_price,
      cost_price,
      category,
      category_id
    )
    SELECT
      latest.company_id,
      latest.product_sku,
      latest.product_name,
      NULL,
      latest.product_price,
      latest.product_price * 0.6,
      latest.product_category,
      category.id
    FROM latest_products AS latest
    LEFT JOIN public.category AS category
      ON category.company_id = latest.company_id
     AND category.name = latest.product_category
    ON CONFLICT (company_id, sku) DO NOTHING;

    CREATE TEMP TABLE step06_reconcile_order_source
    ON COMMIT DROP
    AS
    SELECT DISTINCT ON (company_id, order_id)
      company_id,
      order_id AS source_order_id,
      order_status,
      order_date,
      customer_name,
      customer_email,
      customer_city,
      sales_rep_email
    FROM staging.flat_sales
    ORDER BY company_id, order_id, order_date, id;

    CREATE TEMP TABLE step06_reconcile_order_map (
      company_id TEXT NOT NULL,
      source_order_id TEXT NOT NULL,
      order_id BIGINT NOT NULL,
      PRIMARY KEY (company_id, source_order_id)
    ) ON COMMIT DROP;

    DO $order_map$
    DECLARE
      source_order RECORD;
      destination_customer_id BIGINT;
      destination_user_id TEXT;
      destination_order_id BIGINT;
    BEGIN
      FOR source_order IN
        SELECT *
        FROM step06_reconcile_order_source
        ORDER BY company_id, source_order_id
      LOOP
        SELECT id INTO destination_customer_id
        FROM public.customer
        WHERE company_id = source_order.company_id
          AND name = source_order.customer_name
          AND email IS NOT DISTINCT FROM source_order.customer_email
          AND address = jsonb_build_object('city', source_order.customer_city);

        SELECT id INTO destination_user_id
        FROM public.app_user
        WHERE company_id = source_order.company_id
          AND email = lower(source_order.sales_rep_email);

        IF destination_customer_id IS NULL OR destination_user_id IS NULL THEN
          RAISE EXCEPTION
            'Could not map source order % for company % to its customer and sales rep',
            source_order.source_order_id,
            source_order.company_id;
        END IF;

        INSERT INTO public."order" (
          company_id,
          customer_id,
          user_id,
          status,
          total_amount,
          currency,
          ordered_at
        )
        VALUES (
          source_order.company_id,
          destination_customer_id,
          destination_user_id,
          source_order.order_status,
          0,
          'USD',
          source_order.order_date
        )
        RETURNING id INTO destination_order_id;

        INSERT INTO step06_reconcile_order_map (
          company_id,
          source_order_id,
          order_id
        )
        VALUES (
          source_order.company_id,
          source_order.source_order_id,
          destination_order_id
        );
      END LOOP;
    END
    $order_map$;

    INSERT INTO public.order_item (
      company_id,
      order_id,
      product_id,
      quantity,
      unit_price
    )
    SELECT
      sales.company_id,
      order_map.order_id,
      product.id,
      sales.quantity,
      sales.product_price
    FROM staging.flat_sales AS sales
    JOIN step06_reconcile_order_map AS order_map
      ON order_map.company_id = sales.company_id
     AND order_map.source_order_id = sales.order_id
    JOIN public.product AS product
      ON product.company_id = sales.company_id
     AND product.sku = sales.product_sku;

    INSERT INTO public.order_item (
      company_id,
      order_id,
      product_id,
      quantity,
      unit_price
    )
    SELECT
      sales.company_id,
      order_map.order_id,
      product.id,
      1,
      product.unit_price
    FROM staging.flat_sales AS sales
    JOIN step06_reconcile_order_map AS order_map
      ON order_map.company_id = sales.company_id
     AND order_map.source_order_id = sales.order_id
    CROSS JOIN LATERAL unnest(string_to_array(sales.extra_products, ',')) AS extra(sku)
    JOIN public.product AS product
      ON product.company_id = sales.company_id
     AND product.sku = trim(extra.sku)
    WHERE sales.extra_products IS NOT NULL
      AND sales.extra_products <> '';

    UPDATE public."order" AS business_order
    SET total_amount = COALESCE((
      SELECT SUM(item.line_total)
      FROM public.order_item AS item
      WHERE item.company_id = business_order.company_id
        AND item.order_id = business_order.id
    ), 0);

    COMMENT ON COLUMN public."order".total_amount
      IS 'Cached sum of order_item.line_total; updated by application after order_item changes';

    -- Mark the 1NF/2NF/3NF migrations as applied if they exist in _migrations,
    -- otherwise insert them.
    INSERT INTO public._migrations (id)
    SELECT id FROM (VALUES
      ('0002_1nf_atomic_values'),
      ('0003_2nf_no_partial_dependencies'),
      ('0004_3nf_no_transitive_dependencies')
    ) AS t(id)
    WHERE NOT EXISTS (SELECT 1 FROM public._migrations WHERE _migrations.id = t.id)
    ON CONFLICT (id) DO NOTHING;
  END IF;
END
$$;
