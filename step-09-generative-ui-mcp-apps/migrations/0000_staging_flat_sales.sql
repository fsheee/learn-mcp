-- Step 00: Staging flat_sales table (denormalized)
-- This is the starting point before normalization

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  id SERIAL PRIMARY KEY,
  org_id BIGINT NOT NULL,
  customer_name VARCHAR(255) NOT NULL,
  customer_tier VARCHAR(50),
  product_sku VARCHAR(50) NOT NULL,
  product_name VARCHAR(255) NOT NULL,
  product_category VARCHAR(100),
  quantity INTEGER NOT NULL,
  unit_price NUMERIC(12,2) NOT NULL,
  line_total NUMERIC(12,2) NOT NULL,
  order_date TIMESTAMP NOT NULL,
  order_id BIGINT NOT NULL
);

-- Row-level security policy
ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;

CREATE POLICY " org_id filter " ON staging.flat_sales
  USING (org_id = current_setting('app.tenant_id', true));

-- Index for org_id lookups
CREATE INDEX IF NOT EXISTS idx_flat_sales_org_id ON staging.flat_sales(org_id);
CREATE INDEX IF NOT EXISTS idx_flat_sales_order_date ON staging.flat_sales(order_date);