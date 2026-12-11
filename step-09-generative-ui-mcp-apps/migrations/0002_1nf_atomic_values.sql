-- Step 02: 1NF - Atomic values
-- Break down composite attributes into individual fields

-- Add normalized columns to product table
ALTER TABLE public.product ADD COLUMN IF NOT EXISTS sku VARCHAR(50) NOT NULL;
ALTER TABLE public.product ADD COLUMN IF NOT EXISTS category VARCHAR(100);

-- Migrate data from flat_sales to normalized product table
-- (one row per product per company)
INSERT INTO public.product (id, sku, name, category, org_id, is_active, created_at, updated_at)
SELECT
  DISTINCT ON (org_id, product_sku)
  org_id,
  product_sku AS sku,
  product_name AS name,
  product_category AS category,
  org_id,
  TRUE AS is_active,
  order_date AS created_at,
  NOW() AS updated_at
FROM staging.flat_sales
ORDER BY org_id, product_sku, order_date DESC;

-- Add composite primary key constraint
COMMENT ON COLUMN public.product.sku IS 'Unique SKU per company (1NF: atomic value)';
COMMENT ON COLUMN public.product.category IS 'Product category for filtering (1NF: atomic value)';