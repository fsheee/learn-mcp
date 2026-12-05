-- Step 05: Staging flat sales table (pre-normalization)
-- This table mimics a messy spreadsheet with repeating groups and anomalies
-- Used by compare_designs to show why normalization matters
-- Neon branch: step-05

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  -- One row per order line, but customer/product details repeated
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

  -- A few rows intentionally break 1NF: multiple products in one cell
  -- (stored as comma-separated string to demonstrate the anomaly)
  extra_products  TEXT,                                   -- e.g. "SKU002,SKU003"

  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Index for tenant filtering
CREATE INDEX idx_flat_sales_company ON staging.flat_sales(company_id);
CREATE INDEX idx_flat_sales_order_date ON staging.flat_sales(company_id, order_date);

-- Seed data for a demo company (org_demo)
-- 12 months of sales with intentional anomalies:
-- - Customer "Acme Corp" has two different cities (update anomaly)
-- - Product "Widget Pro" appears with two different prices (update anomaly)
-- - Some rows have extra_products with comma-separated values (1NF violation)
-- - A product with no sales can't be represented (insert anomaly)
-- - Deleting last order for a customer loses their info (delete anomaly)

INSERT INTO staging.flat_sales (
  company_id, customer_name, customer_email, customer_phone, customer_city,
  customer_tier, product_sku, product_name, product_category, product_price,
  order_id, order_date, order_status, sales_rep, sales_rep_email, sales_rep_role,
  quantity, extra_products
) VALUES
-- Month 1 (January)
('org_demo', 'Acme Corp', 'orders@acme.com', '555-0101', 'New York', 'premium',
 'WIDGET-001', 'Widget Pro', 'Widgets', 99.99,
 'ORD-001', '2025-01-15 10:00:00+00', 'confirmed', 'Alice Chen', 'alice@stockroom.com', 'admin',
 10, NULL),

('org_demo', 'Acme Corp', 'orders@acme.com', '555-0101', 'New York', 'premium',
 'GADGET-001', 'Gadget Plus', 'Gadgets', 149.99,
 'ORD-001', '2025-01-15 10:00:00+00', 'confirmed', 'Alice Chen', 'alice@stockroom.com', 'admin',
 5, NULL),

('org_demo', 'Beta Distributors', 'sales@beta.com', '555-0201', 'Chicago', 'standard',
 'WIDGET-001', 'Widget Pro', 'Widgets', 99.99,
 'ORD-002', '2025-01-20 14:30:00+00', 'confirmed', 'Bob Wilson', 'bob@stockroom.com', 'member',
 20, NULL),

('org_demo', 'Beta Distributors', 'sales@beta.com', '555-0201', 'Chicago', 'standard',
 'TOOL-001', 'Power Tool Set', 'Tools', 299.99,
 'ORD-002', '2025-01-20 14:30:00+00', 'confirmed', 'Bob Wilson', 'bob@stockroom.com', 'member',
 3, 'TOOL-002,TOOL-003'),  -- 1NF violation: multiple products in one cell

-- Month 2 (February) - Acme Corp moved to Boston but old rows still say New York
('org_demo', 'Acme Corp', 'orders@acme.com', '555-0101', 'Boston', 'premium',
 'WIDGET-001', 'Widget Pro', 'Widgets', 99.99,
 'ORD-003', '2025-02-10 09:00:00+00', 'confirmed', 'Alice Chen', 'alice@stockroom.com', 'admin',
 15, NULL),

('org_demo', 'Acme Corp', 'orders@acme.com', '555-0101', 'Boston', 'premium',
 'GADGET-002', 'Gadget Max', 'Gadgets', 199.99,
 'ORD-003', '2025-02-10 09:00:00+00', 'confirmed', 'Alice Chen', 'alice@stockroom.com', 'admin',
 8, NULL),

('org_demo', 'Gamma Retail', 'purchasing@gamma.com', '555-0301', 'Los Angeles', 'enterprise',
 'WIDGET-002', 'Widget Lite', 'Widgets', 49.99,
 'ORD-004', '2025-02-18 11:00:00+00', 'confirmed', 'Carol Davis', 'carol@stockroom.com', 'member',
 50, NULL),

-- Month 3 (March) - Widget Pro price changed to 109.99 (update anomaly: old rows still 99.99)
('org_demo', 'Acme Corp', 'orders@acme.com', '555-0101', 'Boston', 'premium',
 'WIDGET-001', 'Widget Pro', 'Widgets', 109.99,
 'ORD-005', '2025-03-05 13:00:00+00', 'confirmed', 'Alice Chen', 'alice@stockroom.com', 'admin',
 12, NULL),

('org_demo', 'Beta Distributors', 'sales@beta.com', '555-0201', 'Chicago', 'standard',
 'WIDGET-001', 'Widget Pro', 'Widgets', 109.99,
 'ORD-006', '2025-03-12 16:00:00+00', 'confirmed', 'Bob Wilson', 'bob@stockroom.com', 'member',
 25, NULL),

('org_demo', 'Delta Wholesale', 'buying@delta.com', '555-0401', 'Houston', 'standard',
 'TOOL-001', 'Power Tool Set', 'Tools', 299.99,
 'ORD-007', '2025-03-22 10:00:00+00', 'shipped', 'Dave Miller', 'dave@stockroom.com', 'member',
 10, NULL),

-- Month 4 (April)
('org_demo', 'Gamma Retail', 'purchasing@gamma.com', '555-0301', 'Los Angeles', 'enterprise',
 'WIDGET-001', 'Widget Pro', 'Widgets', 109.99,
 'ORD-008', '2025-04-08 14:00:00+00', 'confirmed', 'Carol Davis', 'carol@stockroom.com', 'member',
 30, NULL),

('org_demo', 'Gamma Retail', 'purchasing@gamma.com', '555-0301', 'Los Angeles', 'enterprise',
 'GADGET-001', 'Gadget Plus', 'Gadgets', 149.99,
 'ORD-008', '2025-04-08 14:00:00+00', 'confirmed', 'Carol Davis', 'carol@stockroom.com', 'member',
 15, NULL),

('org_demo', 'Epsilon Traders', 'orders@epsilon.com', '555-0501', 'Phoenix', 'standard',
 'WIDGET-002', 'Widget Lite', 'Widgets', 49.99,
 'ORD-009', '2025-04-15 11:00:00+00', 'cancelled', 'Eve Brown', 'eve@stockroom.com', 'member',
 5, NULL),

-- Month 5 (May) - new customer, but product "Widget Pro" has inconsistent price again
('org_demo', 'Zeta Imports', 'procurement@zeta.com', '555-0601', 'Philadelphia', 'premium',
 'WIDGET-001', 'Widget Pro', 'Widgets', 99.99,  -- back to old price (anomaly)
 'ORD-010', '2025-05-03 09:30:00+00', 'confirmed', 'Frank Lee', 'frank@stockroom.com', 'member',
 18, NULL),

('org_demo', 'Zeta Imports', 'procurement@zeta.com', '555-0601', 'Philadelphia', 'premium',
 'TOOL-002', 'Drill Press', 'Tools', 449.99,
 'ORD-010', '2025-05-03 09:30:00+00', 'confirmed', 'Frank Lee', 'frank@stockroom.com', 'member',
 2, NULL),

-- Month 6 (June)
('org_demo', 'Acme Corp', 'orders@acme.com', '555-0101', 'Boston', 'premium',
 'GADGET-003', 'Gadget Ultra', 'Gadgets', 299.99,
 'ORD-011', '2025-06-10 12:00:00+00', 'confirmed', 'Alice Chen', 'alice@stockroom.com', 'admin',
 6, NULL),

('org_demo', 'Beta Distributors', 'sales@beta.com', '555-0201', 'Chicago', 'standard',
 'WIDGET-002', 'Widget Lite', 'Widgets', 49.99,
 'ORD-012', '2025-06-18 15:00:00+00', 'confirmed', 'Bob Wilson', 'bob@stockroom.com', 'member',
 40, NULL),

('org_demo', 'Gamma Retail', 'purchasing@gamma.com', '555-0301', 'Los Angeles', 'enterprise',
 'TOOL-003', 'Angle Grinder', 'Tools', 89.99,
 'ORD-013', '2025-06-25 10:00:00+00', 'shipped', 'Carol Davis', 'carol@stockroom.com', 'member',
 20, NULL),

-- Month 7 (July)
('org_demo', 'Delta Wholesale', 'buying@delta.com', '555-0401', 'Houston', 'standard',
 'WIDGET-001', 'Widget Pro', 'Widgets', 109.99,
 'ORD-014', '2025-07-07 11:00:00+00', 'confirmed', 'Dave Miller', 'dave@stockroom.com', 'member',
 22, NULL),

('org_demo', 'Epsilon Traders', 'orders@epsilon.com', '555-0501', 'Phoenix', 'standard',
 'GADGET-002', 'Gadget Max', 'Gadgets', 199.99,
 'ORD-015', '2025-07-14 14:00:00+00', 'confirmed', 'Eve Brown', 'eve@stockroom.com', 'member',
 10, NULL),

('org_demo', 'Zeta Imports', 'procurement@zeta.com', '555-0601', 'Philadelphia', 'premium',
 'WIDGET-002', 'Widget Lite', 'Widgets', 49.99,
 'ORD-016', '2025-07-21 16:00:00+00', 'confirmed', 'Frank Lee', 'frank@stockroom.com', 'member',
 35, NULL),

-- Month 8 (August)
('org_demo', 'Acme Corp', 'orders@acme.com', '555-0101', 'Boston', 'premium',
 'WIDGET-002', 'Widget Lite', 'Widgets', 49.99,
 'ORD-017', '2025-08-04 10:00:00+00', 'confirmed', 'Alice Chen', 'alice@stockroom.com', 'admin',
 60, NULL),

('org_demo', 'Beta Distributors', 'sales@beta.com', '555-0201', 'Chicago', 'standard',
 'TOOL-001', 'Power Tool Set', 'Tools', 299.99,
 'ORD-018', '2025-08-11 13:00:00+00', 'shipped', 'Bob Wilson', 'bob@stockroom.com', 'member',
 8, NULL),

('org_demo', 'Gamma Retail', 'purchasing@gamma.com', '555-0301', 'Los Angeles', 'enterprise',
 'GADGET-001', 'Gadget Plus', 'Gadgets', 149.99,
 'ORD-019', '2025-08-20 11:00:00+00', 'confirmed', 'Carol Davis', 'carol@stockroom.com', 'member',
 25, 'GADGET-003'),  -- 1NF violation

-- Month 9 (September)
('org_demo', 'Delta Wholesale', 'buying@delta.com', '555-0401', 'Houston', 'standard',
 'WIDGET-001', 'Widget Pro', 'Widgets', 109.99,
 'ORD-020', '2025-09-02 09:00:00+00', 'confirmed', 'Dave Miller', 'dave@stockroom.com', 'member',
 15, NULL),

('org_demo', 'Epsilon Traders', 'orders@epsilon.com', '555-0501', 'Phoenix', 'standard',
 'TOOL-002', 'Drill Press', 'Tools', 449.99,
 'ORD-021', '2025-09-10 12:00:00+00', 'cancelled', 'Eve Brown', 'eve@stockroom.com', 'member',
 3, NULL),

('org_demo', 'Zeta Imports', 'procurement@zeta.com', '555-0601', 'Philadelphia', 'premium',
 'GADGET-003', 'Gadget Ultra', 'Gadgets', 299.99,
 'ORD-022', '2025-09-18 15:00:00+00', 'confirmed', 'Frank Lee', 'frank@stockroom.com', 'member',
 5, NULL),

-- Month 10 (October)
('org_demo', 'Acme Corp', 'orders@acme.com', '555-0101', 'Boston', 'premium',
 'WIDGET-001', 'Widget Pro', 'Widgets', 109.99,
 'ORD-023', '2025-10-05 11:00:00+00', 'confirmed', 'Alice Chen', 'alice@stockroom.com', 'admin',
 30, NULL),

('org_demo', 'Beta Distributors', 'sales@beta.com', '555-0201', 'Chicago', 'standard',
 'WIDGET-002', 'Widget Lite', 'Widgets', 49.99,
 'ORD-024', '2025-10-15 14:00:00+00', 'confirmed', 'Bob Wilson', 'bob@stockroom.com', 'member',
 45, NULL),

('org_demo', 'Gamma Retail', 'purchasing@gamma.com', '555-0301', 'Los Angeles', 'enterprise',
 'TOOL-003', 'Angle Grinder', 'Tools', 89.99,
 'ORD-025', '2025-10-22 16:00:00+00', 'shipped', 'Carol Davis', 'carol@stockroom.com', 'member',
 12, NULL),

-- Month 11 (November)
('org_demo', 'Delta Wholesale', 'buying@delta.com', '555-0401', 'Houston', 'standard',
 'GADGET-002', 'Gadget Max', 'Gadgets', 199.99,
 'ORD-026', '2025-11-03 10:00:00+00', 'confirmed', 'Dave Miller', 'dave@stockroom.com', 'member',
 18, NULL),

('org_demo', 'Epsilon Traders', 'orders@epsilon.com', '555-0501', 'Phoenix', 'standard',
 'WIDGET-001', 'Widget Pro', 'Widgets', 109.99,
 'ORD-027', '2025-11-12 13:00:00+00', 'confirmed', 'Eve Brown', 'eve@stockroom.com', 'member',
 8, NULL),

('org_demo', 'Zeta Imports', 'procurement@zeta.com', '555-0601', 'Philadelphia', 'premium',
 'TOOL-001', 'Power Tool Set', 'Tools', 299.99,
 'ORD-028', '2025-11-20 11:00:00+00', 'confirmed', 'Frank Lee', 'frank@stockroom.com', 'member',
 6, NULL),

-- Month 12 (December) - end of year
('org_demo', 'Acme Corp', 'orders@acme.com', '555-0101', 'Boston', 'premium',
 'GADGET-001', 'Gadget Plus', 'Gadgets', 149.99,
 'ORD-029', '2025-12-01 09:00:00+00', 'confirmed', 'Alice Chen', 'alice@stockroom.com', 'admin',
 20, NULL),

('org_demo', 'Beta Distributors', 'sales@beta.com', '555-0201', 'Chicago', 'standard',
 'WIDGET-001', 'Widget Pro', 'Widgets', 109.99,
 'ORD-030', '2025-12-10 12:00:00+00', 'confirmed', 'Bob Wilson', 'bob@stockroom.com', 'member',
 35, 'WIDGET-002'),  -- 1NF violation

('org_demo', 'Gamma Retail', 'purchasing@gamma.com', '555-0301', 'Los Angeles', 'enterprise',
 'TOOL-002', 'Drill Press', 'Tools', 449.99,
 'ORD-031', '2025-12-18 15:00:00+00', 'confirmed', 'Carol Davis', 'carol@stockroom.com', 'member',
 4, NULL);