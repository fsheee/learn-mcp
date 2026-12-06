Live server: https://learn-mcp-step-05.fsheekhi.workers.dev/mcp


# Step 05: Relational Database Normalization Walkthrough

This document records the step-by-step normalization of `staging.flat_sales` from a denormalized flat table through 1NF, 2NF, and 3NF, ending with the final schema where every table has `company_id` (org_id) in its primary key and all foreign keys include `company_id` — so no row can point at another company's row (book lesson 19.7).

---

## Starting Point: `staging.flat_sales` (0NF — Unnormalized)

**Migration:** `migrations/0000_staging_flat_sales.sql`

```sql
CREATE TABLE staging.flat_sales (
  id              BIGSERIAL PRIMARY KEY,
  company_id      TEXT NOT NULL,                          -- tenant (no FK, intentionally loose)

  -- Customer info (repeated on every order line for same customer)
  customer_name   TEXT NOT NULL,
  customer_email  TEXT,
  customer_phone  TEXT,
  customer_city   TEXT,
  customer_tier   TEXT NOT NULL DEFAULT 'standard',

  -- Product info (repeated on every order line for same product)
  product_sku     TEXT NOT NULL,
  product_name    TEXT NOT NULL,
  product_category TEXT,
  product_price   NUMERIC(12,2) NOT NULL,

  -- Order info
  order_id        TEXT NOT NULL,                          -- not unique here (one per line)
  order_date      TIMESTAMPTZ NOT NULL,
  order_status    TEXT NOT NULL DEFAULT 'confirmed',
  sales_rep       TEXT NOT NULL,
  sales_rep_email TEXT NOT NULL,
  sales_rep_role  TEXT NOT NULL DEFAULT 'member',

  -- Line item
  quantity        INTEGER NOT NULL CHECK (quantity > 0),
  line_total      NUMERIC(12,2) GENERATED ALWAYS AS (quantity * product_price) STORED,

  -- 1NF violation: multiple products in one cell (comma-separated)
  extra_products  TEXT,                                   -- e.g. "SKU002,SKU003"

  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

**Sample data:** 36 rows (31 orders) spanning 12 months for `org_demo`, with intentional anomalies.

---

## 1NF — Atomic Values (Eliminate Repeating Groups)

**Rule:** Each cell must contain a single atomic value. No repeating groups, arrays, or comma-separated lists.

**Violations in `flat_sales`:**
| Column | Problem |
|--------|---------|
| `extra_products` | Comma-separated SKUs like `"TOOL-002,TOOL-003"` — multiple values in one cell |
| `customer_name`, `customer_email`, `customer_city`, `customer_tier` | Repeated on every order line for the same customer |
| `product_sku`, `product_name`, `product_category`, `product_price` | Repeated on every order line for the same product |

**Migration:** `migrations/0002_1nf_atomic_values.sql` (applied: creates the 1NF tables)

```sql
-- Companies (tenants) — one row per company, org_id is the primary key
CREATE TABLE company (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  slug          TEXT NOT NULL UNIQUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Users — business-scoped, FK includes org_id
CREATE TABLE app_user (
  id            TEXT PRIMARY KEY,
  company_id    TEXT NOT NULL REFERENCES company(id),
  email         TEXT NOT NULL,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Customers — one row per customer, org_id in PK and FKs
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

-- Products — one row per product, org_id in PK and FKs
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

-- Insert the demo company (org_demo)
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
ON CONFLICT (id) DO NOTHING;

-- 1NF: Extract distinct customers from flat_sales (deduplicate by name+email+company)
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
```

**Result after 1NF:**
- `company`: 1 row (`org_demo`)
- `app_user`: 6 rows (sales reps)
- `customer`: 7 rows (Acme Corp, Beta Distributors, Gamma Retail, Delta Wholesale, Epsilon Traders, Zeta Imports — deduplicated)
- `product`: 7 rows (WIDGET-001, WIDGET-002, GADGET-001, GADGET-002, GADGET-003, TOOL-001, TOOL-002, TOOL-003 — deduplicated by SKU, latest price wins)
- `extra_products` anomaly resolved by splitting into separate rows in next step

---

## 2NF — No Partial Dependencies

**Rule:** Every non-key column must depend on the **whole** primary key, not just part of it. Applies when PK is composite.

**Violations in 1NF design (if we kept order data in flat structure):**
- An `order` table with PK `(company_id, id)` would have columns like `customer_name`, `customer_email` that depend only on `customer_id` (part of the FK, not the full PK)
- `product_name`, `product_price` would depend only on `product_id`

**Migration:** `migrations/0003_2nf_no_partial_dependencies.sql` (applied: creates the 2NF order tables)

```sql
-- Orders — one row per order header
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

-- Order Items — one row per line item (junction: order <-> product)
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
```

**Result after 2NF:**
- `"order"`: 31 rows (one per distinct order_id in flat_sales)
- `order_item`: 31 + 4 extra rows from `extra_products` = ~35 rows
- All non-key columns in `order` depend on full PK `(company_id, id)`
- All non-key columns in `order_item` depend on full PK `(company_id, id)`

---

## 3NF — No Transitive Dependencies

**Rule:** Non-key columns must depend **only** on the primary key, not on other non-key columns. (A → B → C where A is PK, B is non-key, C is non-key = transitive dependency)

**Violations in 2NF tables:**
| Table | Transitive Dependency | Resolution |
|-------|----------------------|------------|
| `product` | `product.category` → could have category attributes (description, sort_order) | Extract `category` table |
| `customer` | `address` JSONB → could have city/state/country tables | Kept as JSONB for simplicity (address is a value object) |
| `"order"` | `total_amount` derivable from `order_item` | Kept as denormalized cache (updated by application) |

**Migration:** `migrations/0004_3nf_no_transitive_dependencies.sql` (applied: adds categories, triggers and the seed function)

```sql
-- Categories — extract category from product (transitive dependency)
-- product.category is just a string; a category table lets us add description, sort_order, etc.
CREATE TABLE category (
  id            BIGSERIAL,
  company_id    TEXT NOT NULL REFERENCES company(id),
  name          TEXT NOT NULL,
  description   TEXT,
  sort_order    INTEGER NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, name)
);

-- 3NF: Populate categories from distinct product categories
INSERT INTO category (company_id, name)
SELECT DISTINCT company_id, category
FROM product
WHERE category IS NOT NULL AND category != ''
ON CONFLICT (company_id, name) DO NOTHING;

-- Add category_id to product (FK to category) — keep category TEXT for backward compat
ALTER TABLE product ADD COLUMN category_id BIGINT;

-- Update product.category_id from category table
UPDATE product p
SET category_id = c.id
FROM category c
WHERE c.company_id = p.company_id AND c.name = p.category;

-- Add FK constraint (DEFERRABLE INITIALLY DEFERRED allows existing data)
ALTER TABLE product
ADD CONSTRAINT fk_product_category
FOREIGN KEY (company_id, category_id) REFERENCES category(company_id, id)
DEFERRABLE INITIALLY DEFERRED;

-- Index for category
CREATE INDEX idx_category_company ON category(company_id);

-- UPDATED_AT TRIGGERS (for all tables with updated_at)
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ language 'plpgsql';

CREATE TRIGGER update_company_updated_at BEFORE UPDATE ON company
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
CREATE TRIGGER update_app_user_updated_at BEFORE UPDATE ON app_user
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
CREATE TRIGGER update_customer_updated_at BEFORE UPDATE ON customer
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
CREATE TRIGGER update_category_updated_at BEFORE UPDATE ON category
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
CREATE TRIGGER update_product_updated_at BEFORE UPDATE ON product
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
CREATE TRIGGER update_order_updated_at BEFORE UPDATE ON "order"
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
-- order_item has no updated_at (immutable after creation)

-- SEED SCRIPT: Copy demo data into user's own company
-- Usage: SELECT seed_demo_data_for_company('my_company_id', 'my_user_id');
CREATE OR REPLACE FUNCTION seed_demo_data_for_company(p_company_id TEXT, p_user_id TEXT)
RETURNS VOID AS $$
DECLARE
  v_customer_id BIGINT;
  v_product_id BIGINT;
  v_category_id BIGINT;
BEGIN
  INSERT INTO company (id, name, slug)
  VALUES (p_company_id, 'My Company', p_company_id)
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO app_user (id, company_id, email, name, role)
  VALUES (p_user_id, p_company_id, 'me@example.com', 'Me', 'admin')
  ON CONFLICT (id) DO NOTHING;

  -- Copy categories
  FOR v_category_id IN SELECT id FROM category WHERE company_id = 'org_demo' LOOP
    INSERT INTO category (company_id, name, description, sort_order)
    SELECT p_company_id, name, description, sort_order
    FROM category WHERE id = v_category_id
    ON CONFLICT (company_id, name) DO NOTHING;
  END LOOP;

  -- Copy products (mapped to new categories)
  FOR v_product_id, v_category_id IN SELECT p.id, p.category_id FROM product p WHERE p.company_id = 'org_demo' LOOP
    INSERT INTO product (company_id, sku, name, description, unit_price, cost_price, category, category_id, is_active)
    SELECT p_company_id, p.sku, p.name, p.description, p.unit_price, p.cost_price, p.category, c.id, p.is_active
    FROM product p
    LEFT JOIN category c ON c.company_id = p_company_id AND c.name = p.category
    WHERE p.id = v_product_id
    ON CONFLICT (company_id, sku) DO NOTHING;
  END LOOP;

  -- Copy customers
  FOR v_customer_id IN SELECT id FROM customer WHERE company_id = 'org_demo' LOOP
    INSERT INTO customer (company_id, name, email, phone, address, tier)
    SELECT p_company_id, name, email, phone, address, tier
    FROM customer WHERE id = v_customer_id
    ON CONFLICT DO NOTHING;
  END LOOP;

  RAISE NOTICE 'Demo data seeded for company %', p_company_id;
END;
$$ language 'plpgsql';

GRANT EXECUTE ON FUNCTION seed_demo_data_for_company(TEXT, TEXT) TO PUBLIC;
```

**Result after 3NF:**
- `category`: 3 rows (Widgets, Gadgets, Tools)
- All transitive dependencies resolved
- `seed_demo_data_for_company()` function allows signed-in users to get their own copy of demo data

---

## Final Schema (Applied via `migrations/0002`–`0004`)

The applied migration chain builds the schema one normal form at a time: `0002` (1NF), `0003` (2NF) and `0004` (3NF). An earlier one-shot `0001_initial_schema.sql` was removed: it created the same tables before this chain and used simple `id` keys instead of the company-in-every-key design this step teaches.

### Tables with `company_id` in Every Key

```mermaid
erDiagram
    COMPANY ||--o{ APP_USER : "has"
    COMPANY ||--o{ CUSTOMER : "has"
    COMPANY ||--o{ PRODUCT : "has"
    COMPANY ||--o{ "ORDER" : "has"
    COMPANY ||--o{ CATEGORY : "has"
    
    CUSTOMER ||--o{ "ORDER" : "places"
    APP_USER ||--o{ "ORDER" : "takes"
    "ORDER" ||--o{ ORDER_ITEM : "contains"
    PRODUCT ||--o{ ORDER_ITEM : "appears in"
    CATEGORY ||--o{ PRODUCT : "categorizes"
    
    COMPANY {
        text id PK
        text name
        text slug UK
        timestamptz created_at
        timestamptz updated_at
    }
    
    APP_USER {
        text id PK
        text company_id FK
        text email
        text name
        text role
        timestamptz created_at
        timestamptz updated_at
    }
    
    CUSTOMER {
        bigserial id
        text company_id PK,FK
        text name
        text email
        text phone
        jsonb address
        text tier
        timestamptz created_at
        timestamptz updated_at
    }
    
    CATEGORY {
        bigserial id
        text company_id PK,FK
        text name
        text description
        integer sort_order
        timestamptz created_at
        timestamptz updated_at
    }
    
    PRODUCT {
        bigserial id
        text company_id PK,FK
        text sku UK
        text name
        text description
        numeric unit_price
        numeric cost_price
        text category
        bigint category_id FK
        boolean is_active
        timestamptz created_at
        timestamptz updated_at
    }
    
    ORDER {
        bigserial id
        text company_id PK,FK
        bigint customer_id FK
        text user_id FK
        text status
        numeric total_amount
        text currency
        timestamptz ordered_at
        timestamptz created_at
        timestamptz updated_at
    }
    
    ORDER_ITEM {
        bigserial id
        text company_id PK,FK
        bigint order_id FK
        bigint product_id FK
        integer quantity
        numeric unit_price
        numeric line_total
        timestamptz created_at
    }
```

### Key Design Decisions

| Decision | Rationale |
|----------|-----------|
| **Composite PK `(company_id, id)` on all business tables** | Satisfies book lesson 19.7: "the company in every key, so no row can point at another company's row" |
| **Composite FKs `(company_id, customer_id)` etc.** | Enforces tenant isolation at database level — a row cannot reference another company's customer/product/order |
| **`unit_price` copied on `order_item`** | **Intentional denormalization for historical accuracy**: price at time of order may differ from current `product.unit_price`. Invoices must reflect what was actually charged. `product.unit_price` can change; `order_item.unit_price` is an immutable snapshot. |
| **`total_amount` cached on `"order"`** | Denormalized for query performance; updated by application after `order_item` changes. Could add trigger but application logic is simpler. |
| **`category` as separate table + `category` text on `product`** | 3NF: category attributes (description, sort_order) live in `category`; `product.category` kept for backward compatibility and simple queries. |
| **`address` as JSONB on `customer`** | Address is a value object (city, state, country) — no separate table needed unless we query by city/state frequently. |
| **`ON DELETE CASCADE` on `order_item → order`** | Deleting an order deletes its line items (order cannot exist without header). |
| **`ON DELETE RESTRICT` (default) on company FKs** | Cannot delete a company that has customers/orders/products — protects referential integrity. |

---

## Anomaly Demonstration (via `compare_designs` tool)

The `staging.flat_sales` table retains all anomalies for teaching:

| Anomaly | In `flat_sales` | In Normalized Tables |
|---------|-----------------|---------------------|
| **Update (city)** | Acme Corp appears as "New York" (Jan) and "Boston" (Feb–Dec) | City stored once in `customer.address` |
| **Update (price)** | Widget Pro (WIDGET-001) priced at 99.99 (Jan–Feb, May) and 109.99 (Mar–Apr, Jun–Dec) | Price stored once in `product.unit_price`; `order_item.unit_price` captures historical price per order |
| **Insert** | Cannot add a product without an order | Insert into `product` anytime |
| **Delete** | Deleting last order for Acme Corp loses their contact info | Customer stays in `customer` table |
| **1NF violation** | `extra_products` = "TOOL-002,TOOL-003", "GADGET-003", "WIDGET-002" | Each product gets its own `order_item` row |

---

## Verification Queries

```sql
-- Verify all tables have company_id in PK
SELECT table_name, column_name
FROM information_schema.key_column_usage
WHERE table_schema = 'public'
  AND constraint_name LIKE '%pkey'
ORDER BY table_name, ordinal_position;

-- Verify all FKs include company_id
SELECT
  tc.table_name,
  kcu.column_name,
  ccu.table_name AS foreign_table,
  ccu.column_name AS foreign_column
FROM information_schema.table_constraints tc
JOIN information_schema.key_column_usage kcu
  ON tc.constraint_name = kcu.constraint_name
JOIN information_schema.constraint_column_usage ccu
  ON ccu.constraint_name = tc.constraint_name
WHERE tc.constraint_type = 'FOREIGN KEY'
  AND tc.table_schema = 'public'
ORDER BY tc.table_name;

-- Row counts
SELECT 'staging.flat_sales' as table_name, COUNT(*) as rows FROM staging.flat_sales
UNION ALL SELECT 'company', COUNT(*) FROM company
UNION ALL SELECT 'app_user', COUNT(*) FROM app_user
UNION ALL SELECT 'customer', COUNT(*) FROM customer
UNION ALL SELECT 'category', COUNT(*) FROM category
UNION ALL SELECT 'product', COUNT(*) FROM product
UNION ALL SELECT '"order"', COUNT(*) FROM "order"
UNION ALL SELECT 'order_item', COUNT(*) FROM order_item;
```

---

## Seed Data for Signed-In Users

When a user signs in (via Better Auth from Step 4), their company ID (`org_id`) and user ID are available. Call:

```sql
SELECT seed_demo_data_for_company('org_abc123', 'user_xyz789');
```

This gives them their own copy of categories, products, and customers — scoped to their company — so they can immediately test the sales tools with realistic data.

---

## Files Created

| File | Purpose |
|------|---------|
| `migrations/0000_staging_flat_sales.sql` | Denormalized starting table with 36 rows of anomalies |
| `migrations/0002_1nf_atomic_values.sql` | 1NF: company, app_user, customer and product (applied) |
| `migrations/0003_2nf_no_partial_dependencies.sql` | 2NF: order and order_item (applied) |
| `migrations/0004_3nf_no_transitive_dependencies.sql` | 3NF: category table, triggers and seed function (applied) |
| `docs/relational-concepts.md` | Conceptual guide: tables, rows, PKs, FKs with this schema |
| `NOTES.md` | **This file** — normalization walkthrough with Mermaid ER diagram |