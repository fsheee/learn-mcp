-- Step 01: Reconcile with step 06 baseline
-- Compare flat_sales with normalized tables to identify discrepancies

-- Monthly revenue reconciliation
SELECT
  DATE_TRUNC('month', o.ordered_at)::date AS month,
  COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS flat_revenue,
  COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS normalized_revenue
FROM staging.flat_sales o
JOIN public."order" o ON o.org_id = staging.flat_sales.org_id
JOIN public.order_item oi ON oi.org_id = o.org_id AND oi.order_id = o.id
WHERE o.org_id = current_setting('app.tenant_id', true)
GROUP BY DATE_TRUNC('month', o.ordered_at)
ORDER BY month;

-- Top customers reconciliation
SELECT
  c.name AS customer_name,
  COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS flat_revenue,
  COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS normalized_revenue
FROM staging.flat_sales o
JOIN public.customer c ON c.org_id = staging.flat_sales.org_id
JOIN public."order" o ON o.org_id = c.org_id AND o.customer_id = c.id
JOIN public.order_item oi ON oi.org_id = o.org_id AND oi.order_id = o.id
WHERE c.org_id = current_setting('app.tenant_id', true)
GROUP BY c.name
ORDER BY flat_revenue DESC
LIMIT 10;