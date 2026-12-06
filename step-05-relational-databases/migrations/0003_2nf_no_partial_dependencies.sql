-- Step 05: 2NF - No Partial Dependencies
-- Neon branch: step-05
-- Rule: Every non-key column must depend on the WHOLE primary key, not just part of it.
-- Violations in 1NF tables:
--   * order table would have (company_id, id) as PK, but customer_name, customer_email,
--     product_name, product_price would depend only on customer_id or product_id (part of FKs)
--   * This migration creates the order and order_item tables with proper keys
--     where every non-key column depends on the full PK.

-- Orders -- one row per order header
-- PK includes company_id so orders are scoped to a company
-- FKs include company_id so no row can point to another company's row
CREATE TABLE "order" (
  id            BIGSERIAL,
  company_id    TEXT NOT NULL REFERENCES company(id),
  customer_id   BIGINT NOT NULL,
  user_id       TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'confirmed', 'shipped', 'cancelled')),
  total_amount  NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  currency      TEXT NOT NULL DEFAULT 'USD',
  ordered_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, customer_id) REFERENCES customer(company_id, id),
  FOREIGN KEY (company_id, user_id) REFERENCES app_user(company_id, id)
);

-- Order Items -- one row per line item (junction: order <-> product)
-- PK includes company_id via order_id's PK (composite FK)
-- unit_price is COPIED here on purpose (see 3NF explanation):
--   * Price at time of order may differ from current product.price
--   * Historical accuracy: invoices must reflect what was actually charged
--   * product.unit_price can change; order_item.unit_price is immutable snapshot
CREATE TABLE order_item (
  id            BIGSERIAL,
  order_id      BIGINT NOT NULL,
  company_id    TEXT NOT NULL,
  product_id    BIGINT NOT NULL,
  quantity      INTEGER NOT NULL CHECK (quantity > 0),
  unit_price    NUMERIC(12,2) NOT NULL CHECK (unit_price >= 0),
  line_total    NUMERIC(12,2) GENERATED ALWAYS AS (quantity * unit_price) STORED,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, order_id) REFERENCES "order"(company_id, id) ON DELETE CASCADE,
  FOREIGN KEY (company_id, product_id) REFERENCES product(company_id, id)
);

-- 2NF: Populate orders from flat_sales (one row per distinct order_id per company)
-- customer_id and user_id are looked up by name/email from 1NF tables
INSERT INTO "order" (company_id, customer_id, user_id, status, total_amount, currency, ordered_at)
SELECT
  fs.company_id,
  c.id AS customer_id,
  u.id AS user_id,
  fs.order_status,
  0,
  'USD',
  fs.order_date
FROM (
  SELECT DISTINCT ON (company_id, order_id)
    company_id, order_id, order_status, order_date,
    customer_name, customer_email, sales_rep, sales_rep_email
  FROM staging.flat_sales
  ORDER BY company_id, order_id, order_date
) fs
JOIN customer c ON c.company_id = fs.company_id AND c.name = fs.customer_name AND c.email = fs.customer_email
JOIN app_user u ON u.company_id = fs.company_id AND u.email = fs.sales_rep_email
ON CONFLICT DO NOTHING;

-- 2NF: Populate order_items from flat_sales
-- Each line in flat_sales becomes one order_item row
-- unit_price is COPIED from flat_sales (snapshot at order time)
INSERT INTO order_item (company_id, order_id, product_id, quantity, unit_price)
SELECT
  fs.company_id,
  o.id AS order_id,
  p.id AS product_id,
  fs.quantity,
  fs.product_price
FROM staging.flat_sales fs
JOIN "order" o ON o.company_id = fs.company_id AND o.ordered_at = fs.order_date
  AND EXISTS (
    SELECT 1 FROM customer c
    WHERE c.company_id = fs.company_id
      AND c.name = fs.customer_name
      AND c.email = fs.customer_email
      AND c.id = o.customer_id
  )
JOIN product p ON p.company_id = fs.company_id AND p.sku = fs.product_sku
ON CONFLICT DO NOTHING;

-- Handle 1NF violation: extra_products column with comma-separated SKUs
-- Split extra_products into additional order_item rows
WITH extra AS (
  SELECT
    fs.company_id,
    o.id AS order_id,
    trim(ep.sku) AS extra_sku,
    1 AS quantity
  FROM staging.flat_sales fs
  JOIN "order" o ON o.company_id = fs.company_id AND o.ordered_at = fs.order_date
    AND EXISTS (
      SELECT 1 FROM customer c
      WHERE c.company_id = fs.company_id
        AND c.name = fs.customer_name
        AND c.email = fs.customer_email
        AND c.id = o.customer_id
    )
  CROSS JOIN LATERAL (
    SELECT unnest(string_to_array(fs.extra_products, ',')) AS sku
  ) ep
  WHERE fs.extra_products IS NOT NULL AND fs.extra_products != ''
)
INSERT INTO order_item (company_id, order_id, product_id, quantity, unit_price)
SELECT
  e.company_id,
  e.order_id,
  p.id,
  e.quantity,
  p.unit_price
FROM extra e
JOIN product p ON p.company_id = e.company_id AND p.sku = e.extra_sku
ON CONFLICT DO NOTHING;

-- Update order total_amount from order_items
UPDATE "order" o
SET total_amount = (
  SELECT COALESCE(SUM(line_total), 0)
  FROM order_item oi
  WHERE oi.company_id = o.company_id AND oi.order_id = o.id
);

-- Indexes for 2NF tables
CREATE INDEX idx_order_company ON "order"(company_id);
CREATE INDEX idx_order_customer ON "order"(customer_id);
CREATE INDEX idx_order_user ON "order"(user_id);
CREATE INDEX idx_order_status ON "order"(company_id, status);
CREATE INDEX idx_order_item_order ON order_item(order_id);
CREATE INDEX idx_order_item_product ON order_item(product_id);