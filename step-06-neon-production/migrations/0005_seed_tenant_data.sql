-- Step 06: seed the whole demo tenant into the caller's own company
--
-- 0004 added seed_demo_data_for_company, but it stopped before orders and
-- order_items ("we just ensure the structure exists"), so a freshly signed-in
-- user saw customers and products while every revenue question, list_orders and
-- get_order stayed empty: the tenant-scoped tools filter on company_id = their
-- own company, and only 'org_demo' had business rows.
--
-- This replaces that function with one that copies the demo tenant completely:
--   * categories and products, keyed on (company_id, name) and (company_id, sku)
--   * customers, keyed on name + email + address (Acme Corp has two addresses)
--   * sales reps, as app_user rows with a 'demo-' prefix so they cannot collide
--     with the signed-in user's own id
--   * orders and their order_items, remapping customer by natural key and
--     product by SKU, because the demo ids belong to 'org_demo'
--   * order.total_amount, recalculated from the copied order_items (0003 left
--     the demo orders at 0)
--
-- Every copy is guarded, so running it twice adds nothing the second time.
-- It is meant to be run by hand, once, as the database owner:
--
--   SELECT seed_demo_data_for_company('<your company id>', '<your user id>');
--
-- It is not exposed as an MCP tool, and the Worker's connector role never needs
-- to execute it.

-- CREATE OR REPLACE cannot change the argument list, and this version adds
-- optional name/email so the seeded app_user row looks like the real person.
DROP FUNCTION IF EXISTS seed_demo_data_for_company(TEXT, TEXT);

CREATE OR REPLACE FUNCTION seed_demo_data_for_company(
  p_company_id TEXT,
  p_user_id    TEXT,
  p_user_email TEXT DEFAULT NULL,
  p_user_name  TEXT DEFAULT NULL
)
RETURNS VOID AS $$
DECLARE
  v_order       RECORD;
  v_item        RECORD;
  v_customer_id BIGINT;
  v_product_id  BIGINT;
  v_order_id    BIGINT;
BEGIN
  IF p_company_id = 'org_demo' THEN
    RAISE EXCEPTION 'Refusing to copy the demo company into itself';
  END IF;

  -- Safety net: the company normally already exists, created on first sign-in.
  INSERT INTO company (id, name, slug)
  VALUES (p_company_id, format('%s company', COALESCE(p_user_name, p_company_id)), p_company_id)
  ON CONFLICT (id) DO NOTHING;

  -- The signed-in user's row in the business schema. "order".user_id has a
  -- foreign key to app_user(company_id, id), so orders need this row to exist.
  INSERT INTO app_user (id, company_id, email, name, role)
  VALUES (
    p_user_id,
    p_company_id,
    COALESCE(p_user_email, p_user_id || '@example.invalid'),
    COALESCE(p_user_name, 'Me'),
    'admin'
  )
  ON CONFLICT (company_id, id) DO NOTHING;

  -- Categories first: products point at them.
  INSERT INTO category (company_id, name, description, sort_order)
  SELECT p_company_id, name, description, sort_order
  FROM category
  WHERE company_id = 'org_demo'
  ON CONFLICT (company_id, name) DO NOTHING;

  -- Products, matched to the copied category by name. LEFT JOIN because a demo
  -- product may have no category.
  INSERT INTO product (company_id, sku, name, description, unit_price, cost_price, category, category_id, is_active)
  SELECT p_company_id, p.sku, p.name, p.description, p.unit_price, p.cost_price, p.category, c.id, p.is_active
  FROM product p
  LEFT JOIN category c ON c.company_id = p_company_id AND c.name = p.category
  WHERE p.company_id = 'org_demo'
  ON CONFLICT (company_id, sku) DO NOTHING;

  -- Repair category_id on products copied by an earlier run (or by the 0004
  -- function, which did not set it).
  UPDATE product p
  SET category_id = c.id
  FROM category c
  WHERE p.company_id = p_company_id
    AND c.company_id = p_company_id
    AND c.name = p.category
    AND p.category_id IS DISTINCT FROM c.id;

  -- Customers. There is no unique key to conflict on, so guard on the natural
  -- key including the address (the demo data has Acme Corp in two cities).
  INSERT INTO customer (company_id, name, email, phone, address, tier)
  SELECT p_company_id, s.name, s.email, s.phone, s.address, s.tier
  FROM customer s
  WHERE s.company_id = 'org_demo'
    AND NOT EXISTS (
      SELECT 1
      FROM customer t
      WHERE t.company_id = p_company_id
        AND t.name = s.name
        AND t.email IS NOT DISTINCT FROM s.email
        AND t.address IS NOT DISTINCT FROM s.address
    );

  -- Sales reps, renamed so every copied id belongs to this company alone.
  INSERT INTO app_user (id, company_id, email, name, role)
  SELECT 'demo-' || u.id, p_company_id, u.email, u.name, u.role
  FROM app_user u
  WHERE u.company_id = 'org_demo'
  ON CONFLICT (company_id, id) DO NOTHING;

  -- Orders, one at a time, so the new id can be used for its items.
  FOR v_order IN
    SELECT * FROM "order" WHERE company_id = 'org_demo' ORDER BY id
  LOOP
    -- Map the demo customer to its copy. The demo data gives each order a
    -- distinct (customer, ordered_at, status), so the same triple identifies an
    -- order already copied and prevents duplicates on a re-run.
    SELECT t.id INTO v_customer_id
    FROM customer s
    JOIN customer t
      ON t.company_id = p_company_id
     AND t.name = s.name
     AND t.email IS NOT DISTINCT FROM s.email
     AND t.address IS NOT DISTINCT FROM s.address
    WHERE s.company_id = 'org_demo'
      AND s.id = v_order.customer_id
    ORDER BY t.id
    LIMIT 1;

    CONTINUE WHEN v_customer_id IS NULL;

    CONTINUE WHEN EXISTS (
      SELECT 1
      FROM "order" o
      WHERE o.company_id = p_company_id
        AND o.customer_id = v_customer_id
        AND o.ordered_at IS NOT DISTINCT FROM v_order.ordered_at
        AND o.status = v_order.status
    );

    INSERT INTO "order" (company_id, customer_id, user_id, status, total_amount, currency, ordered_at)
    VALUES (p_company_id, v_customer_id, 'demo-' || v_order.user_id, v_order.status, 0, v_order.currency, v_order.ordered_at)
    RETURNING id INTO v_order_id;

    FOR v_item IN
      SELECT oi.quantity, oi.unit_price, p.sku
      FROM order_item oi
      JOIN product p ON p.company_id = oi.company_id AND p.id = oi.product_id
      WHERE oi.company_id = 'org_demo'
        AND oi.order_id = v_order.id
    LOOP
      SELECT t.id INTO v_product_id
      FROM product t
      WHERE t.company_id = p_company_id
        AND t.sku = v_item.sku;

      CONTINUE WHEN v_product_id IS NULL;

      INSERT INTO order_item (company_id, order_id, product_id, quantity, unit_price)
      VALUES (p_company_id, v_order_id, v_product_id, v_item.quantity, v_item.unit_price);
    END LOOP;
  END LOOP;

  -- 0003 cached 0 in order.total_amount and never recalculated it. Do it here so
  -- list_orders shows the same money the revenue questions compute.
  UPDATE "order" o
  SET total_amount = COALESCE((
    SELECT SUM(oi.quantity * oi.unit_price)
    FROM order_item oi
    WHERE oi.company_id = o.company_id AND oi.order_id = o.id
  ), 0)
  WHERE o.company_id = p_company_id;

  RAISE NOTICE 'Demo data seeded for company %', p_company_id;
END;
$$ LANGUAGE plpgsql;

GRANT EXECUTE ON FUNCTION seed_demo_data_for_company(TEXT, TEXT, TEXT, TEXT) TO PUBLIC;
