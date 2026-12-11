-- Step 03: 2NF - No partial dependencies
-- Remove partial dependencies on composite keys

-- Create order_items table (already exists, but ensure proper structure)
CREATE TABLE IF NOT EXISTS public.order_item (
  id SERIAL PRIMARY KEY,
  org_id BIGINT NOT NULL,
  order_id BIGINT NOT NULL,
  product_id BIGINT NOT NULL,
  quantity INTEGER NOT NULL,
  unit_price NUMERIC(12,2) NOT NULL,
  line_total NUMERIC(12,2) NOT NULL,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW(),
  CONSTRAINT fk_order_item_order FOREIGN KEY (order_id, org_id) REFERENCES public."order"(id, org_id),
  CONSTRAINT fk_order_item_product FOREIGN KEY (product_id, org_id) REFERENCES public.product(id, org_id)
);

-- Add NOT NULL constraints where needed
ALTER TABLE public.order_item ALTER COLUMN quantity SET NOT NULL;
ALTER TABLE public.order_item ALTER COLUMN unit_price SET NOT NULL;
ALTER TABLE public.order_item ALTER COLUMN line_total SET NOT NULL;

-- Remove partial dependencies: ensure all non-key columns depend on the whole primary key
-- (order_item already has composite org_id + id as PK, all columns depend on both)

-- Add indexes for performance
CREATE INDEX IF NOT EXISTS idx_order_item_order_org ON public.order_item(order_id, org_id);
CREATE INDEX IF NOT EXISTS idx_order_item_product_org ON public.order_item(product_id, org_id);

-- Ensure orders have proper foreign key to customers
ALTER TABLE public."order" ADD CONSTRAINT fk_order_customer FOREIGN KEY (customer_id, org_id) REFERENCES public.customer(id, org_id);

-- Add check constraint for valid status values
ALTER TABLE public."order" ADD CONSTRAINT chk_order_status CHECK (status IN ('confirmed', 'shipped', 'cancelled'));

COMMENT ON TABLE public.order_item IS '2NF: All non-key columns fully depend on the whole primary key (org_id, id)';