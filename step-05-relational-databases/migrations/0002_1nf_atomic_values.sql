-- Step 05: 1NF - Atomic Values (Eliminate Repeating Groups)
-- Neon branch: step-05

-- Companies (tenants) -- one row per company, org_id is the primary key
CREATE TABLE company (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  slug          TEXT NOT NULL UNIQUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Users -- business-scoped, FK includes org_id
CREATE TABLE app_user (
  id            TEXT NOT NULL,
  company_id    TEXT NOT NULL REFERENCES company(id),
  email         TEXT NOT NULL,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Company in every key: the 2NF migration references app_user(company_id, id).
  PRIMARY KEY (company_id, id)
);

-- Customers -- one row per customer, org_id in PK and FKs
-- Primary key includes org_id so no row can point to another company's customer
CREATE TABLE customer (
  id            BIGSERIAL,
  company_id    TEXT NOT NULL REFERENCES company(id),
  name          TEXT NOT NULL,
  email         TEXT,
  phone         TEXT,
  address       JSONB,
  tier          TEXT NOT NULL DEFAULT 'standard' CHECK (tier IN ('standard', 'premium', 'enterprise')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, id)
);

-- Products -- one row per product, org_id in PK and FKs
-- UNIQUE (company_id, sku) ensures SKU is unique within a company
CREATE TABLE product (
  id            BIGSERIAL,
  company_id    TEXT NOT NULL REFERENCES company(id),
  sku           TEXT NOT NULL,
  name          TEXT NOT NULL,
  description   TEXT,
  unit_price    NUMERIC(12,2) NOT NULL CHECK (unit_price >= 0),
  cost_price    NUMERIC(12,2) CHECK (cost_price >= 0),
  category      TEXT,
  is_active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, sku)
);

-- Insert the demo company (org_demo) so we can reference it
INSERT INTO company (id, name, slug) VALUES ('org_demo', 'Demo Company', 'demo-company')
ON CONFLICT (id) DO NOTHING;

-- Seed demo users (sales reps from flat_sales)
INSERT INTO app_user (id, company_id, email, name, role) VALUES
  ('user_alice', 'org_demo', 'alice@stockroom.com', 'Alice Chen', 'admin'),
  ('user_bob', 'org_demo', 'bob@stockroom.com', 'Bob Wilson', 'member'),
  ('user_carol', 'org_demo', 'carol@stockroom.com', 'Carol Davis', 'member'),
  ('user_dave', 'org_demo', 'dave@stockroom.com', 'Dave Miller', 'member'),
  ('user_eve', 'org_demo', 'eve@stockroom.com', 'Eve Brown', 'member'),
  ('user_frank', 'org_demo', 'frank@stockroom.com', 'Frank Lee', 'member')
ON CONFLICT (company_id, id) DO NOTHING;

-- 1NF: Extract distinct customers from flat_sales (deduplicate by name+email+company)
-- Each customer gets one row with stable surrogate key (id) + company_id in PK
INSERT INTO customer (company_id, name, email, phone, address, tier)
SELECT DISTINCT ON (company_id, customer_name, customer_email)
  company_id,
  customer_name,
  customer_email,
  customer_phone,
  jsonb_build_object('city', customer_city),
  customer_tier
FROM staging.flat_sales
ORDER BY company_id, customer_name, customer_email, order_date
ON CONFLICT DO NOTHING;

-- 1NF: Extract distinct products from flat_sales (deduplicate by sku+company)
-- Use the most recent price for each product (last occurrence wins)
WITH latest_products AS (
  SELECT DISTINCT ON (company_id, product_sku)
    company_id,
    product_sku,
    product_name,
    product_category,
    product_price,
    NULL::TEXT AS description,
    product_price * 0.6 AS cost_price
  FROM staging.flat_sales
  ORDER BY company_id, product_sku, order_date DESC
)
INSERT INTO product (company_id, sku, name, category, unit_price, cost_price, description)
SELECT company_id, product_sku, product_name, product_category, product_price, cost_price, description
FROM latest_products
ON CONFLICT (company_id, sku) DO NOTHING;

-- Indexes for 1NF tables
CREATE INDEX idx_customer_company ON customer(company_id);
CREATE INDEX idx_customer_tier ON customer(company_id, tier);
CREATE INDEX idx_product_company ON product(company_id);
CREATE INDEX idx_product_category ON product(company_id, category);
CREATE INDEX idx_product_active ON product(company_id, is_active);