-- Step 04: 3NF - No transitive dependencies
-- Ensure all non-key columns depend only on the primary key, not on other non-key columns

-- Add customer tier breakdown table (derived data, but properly normalized)
CREATE TABLE IF NOT EXISTS public.customer_tier (
  id SERIAL PRIMARY KEY,
  org_id BIGINT NOT NULL,
  tier VARCHAR(50) NOT NULL,
  customer_count INTEGER DEFAULT 0,
  revenue NUMERIC(12,2) DEFAULT 0,
  last_calculated TIMESTAMP DEFAULT NOW(),
  CONSTRAINT uq_org_tier UNIQUE (org_id, tier),
  CONSTRAINT fk_customer_tier_org FOREIGN KEY (org_id) REFERENCES public.company(org_id)
);

-- Add check constraint for valid tiers
ALTER TABLE public.customer_tier ADD CONSTRAINT chk_customer_tier CHECK (tier IN ('standard', 'premium', 'enterprise'));

-- Ensure products have proper foreign key to categories (if category table exists)
-- Create categories table if needed
CREATE TABLE IF NOT EXISTS public.category (
  id SERIAL PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  description TEXT,
  org_id BIGINT NOT NULL,
  CONSTRAINT uq_org_category UNIQUE (org_id, name),
  CONSTRAINT fk_category_org FOREIGN KEY (org_id) REFERENCES public.company(org_id)
);

-- Add check constraint for active products
ALTER TABLE public.product ADD CONSTRAINT chk_product_active CHECK (is_active IN (TRUE, FALSE));

-- Migrate category data from flat_sales
INSERT INTO public.category (id, name, description, org_id)
SELECT
  ROW_NUMBER() OVER(),
  product_category,
  'Category: ' || product_category,
  org_id
FROM staging.flat_sales
ON CONFLICT (org_id, product_category) DO NOTHING;

-- Ensure customers have proper indexes for lookups
CREATE INDEX IF NOT EXISTS idx_customer_org_id ON public.customer(org_id);
CREATE INDEX IF NOT EXISTS idx_customer_tier ON public.customer(tier);

-- Add revenue calculation view (materialized for performance, but based on normalized data)
CREATE OR REPLACE VIEW public.revenue_by_month AS
SELECT
  DATE_TRUNC('month', o.ordered_at)::date AS month,
  o.org_id,
  COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS total_revenue,
  COUNT(DISTINCT o.id) AS order_count
FROM public."order" o
JOIN public.order_item oi ON oi.org_id = o.org_id AND oi.order_id = o.id
GROUP BY o.org_id, DATE_TRUNC('month', o.ordered_at)
ORDER BY month DESC;

COMMENT ON TABLE public.customer_tier IS '3NF: Derived data stored separately, depends only on org_id and tier (not on other non-key columns)';
COMMENT ON TABLE public.category IS '3NF: Category lookup table, depends only on org_id';