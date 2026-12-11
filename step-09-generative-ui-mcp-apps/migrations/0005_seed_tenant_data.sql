-- Step 05: Seed tenant data
-- Insert sample companies, users, customers, products, and orders

-- Insert sample companies (one shared, one enterprise)
INSERT INTO public.company (id, name, org_id, tier, settings, created_at, updated_at)
VALUES
  ('comp-001', 'Acme Distributors', 'org-acme', 'shared', '{"currency": "USD", "fiscalYearStartMonth": 1, "salesThreshold": 1000}', NOW(), NOW()),
  ('comp-002', 'Beta Retail', 'org-beta', 'enterprise', '{"currency": "EUR", "fiscalYearStartMonth": 4, "salesThreshold": 5000}', NOW(), NOW());

-- Insert sample roles
INSERT INTO public.role (id, name, permissions, created_at, updated_at)
VALUES
  ('role-001', 'admin', '["create_order", "view_reports", "manage_users"]', NOW(), NOW()),
  ('role-002', 'member', '["view_orders", "create_orders"]', NOW(), NOW()),
  ('role-003', 'viewer', '["view_reports"]', NOW(), NOW());

-- Insert sample app users (sales reps)
INSERT INTO public.app_user (id, name, email, orgId, role_id, tier, created_at, updated_at)
VALUES
  ('user-001', 'John Sales', 'john@acme.com', 'org-acme', 'role-001', 'shared', NOW(), NOW()),
  ('user-002', 'Jane Retail', 'jane@beta.com', 'org-beta', 'role-001', 'enterprise', NOW(), NOW());

-- Insert sample customers
INSERT INTO public.customer (id, name, email, phone, address, org_id, tier, created_at, updated_at)
VALUES
  ('cust-001', 'Acme Wholesale', 'wholesale@acme.com', '555-0100', '123 Main St, NYC', 'org-acme', 'enterprise', NOW(), NOW()),
  ('cust-002', 'Beta Store', 'orders@beta.com', '555-0200', '456 Oak Ave, Boston', 'org-beta', 'premium', NOW(), NOW()),
  ('cust-003', 'Gamma Corp', 'sales@gamma.io', '555-0300', '789 Pine Rd, Chicago', 'org-acme', 'standard', NOW(), NOW());

-- Insert sample products
INSERT INTO public.product (id, sku, name, category, unit_price, is_active, org_id, created_at, updated_at)
VALUES
  ('prod-001', 'TOOL-001', 'Hammer', 'tools', 19.99, TRUE, 'org-acme', NOW(), NOW()),
  ('prod-002', 'TOOL-002', 'Screwdriver', 'tools', 9.99, TRUE, 'org-acme', NOW(), NOW()),
  ('prod-003', 'TOOL-003', 'Wrench', 'tools', 14.99, TRUE, 'org-acme', NOW(), NOW()),
  ('prod-004', 'OFFICE-001', 'Notebook', 'office', 5.99, TRUE, 'org-acme', NOW(), NOW()),
  ('prod-005', 'OFFICE-002', 'Pen Set', 'office', 3.49, TRUE, 'org-beta', NOW(), NOW()),
  ('prod-006', 'OFFICE-003', 'Stapler', 'office', 7.99, TRUE, 'org-beta', NOW(), NOW());

-- Insert sample orders
INSERT INTO public."order" (id, customer_id, user_id, status, total_amount, currency, ordered_at, org_id, created_at, updated_at)
VALUES
  ('ord-001', 'cust-001', 'user-001', 'confirmed', 59.97, 'USD', '2024-01-15T10:30:00', 'org-acme', NOW(), NOW()),
  ('ord-002', 'cust-001', 'user-001', 'shipped', 119.94, 'USD', '2024-01-10T14:20:00', 'org-acme', NOW(), NOW()),
  ('ord-003', 'cust-002', 'user-002', 'confirmed', 17.98, 'EUR', '2024-01-20T09:45:00', 'org-beta', NOW(), NOW()),
  ('ord-004', 'cust-003', 'user-001', 'cancelled', 0, 'USD', '2024-01-18T16:10:00', 'org-acme', NOW(), NOW()),

-- Insert order items
INSERT INTO public.order_item (id, order_id, product_id, quantity, unit_price, line_total, org_id, created_at, updated_at)
VALUES
  (1, 'ord-001', 'prod-001', 3, '19.99', '59.97', 'org-acme', NOW(), NOW()),
  (2, 'ord-002', 'prod-002', 5, '19.99', '99.95', 'org-acme', NOW(), NOW()),
  (3, 'ord-003', 'prod-005', 3, '3.99', '11.97', 'org-beta', NOW(), NOW()),
  (4, 'ord-004', 'prod-003', 2, '14.99', '29.98', 'org-acme', NOW(), NOW());

-- Update customer tier counts
UPDATE public.customer_tier
SET customer_count = sub.customer_count, revenue = sub.revenue
FROM (
  SELECT
    c.org_id,
    c.tier,
    COUNT(DISTINCT c.id)::int AS customer_count,
    COALESCE(SUM(oi.quantity * oi.unit_price), 0)::numeric(12,2) AS revenue
  FROM public.customer c
  LEFT JOIN public."order" o ON o.org_id = c.org_id AND o.customer_id = c.id
  LEFT JOIN public.order_item oi ON oi.org_id = o.org_id AND oi.order_id = o.id
  GROUP BY c.org_id, c.tier
) AS sub
WHERE public.customer_tier.org_id = sub.org_id
  AND public.customer_tier.tier = sub.tier;