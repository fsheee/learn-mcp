CREATE TABLE IF NOT EXISTS public.reports (
  id UUID PRIMARY KEY,
  org_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  report_year SMALLINT NOT NULL CHECK (report_year BETWEEN 2000 AND 2100),
  source_max_order_id BIGINT NOT NULL CHECK (source_max_order_id >= 0),
  status TEXT NOT NULL CHECK (
    status IN (
      'queued',
      'processing',
      'awaiting_approval',
      'approval_received',
      'published',
      'refused',
      'failed',
      'expired',
      'cancelled'
    )
  ),
  current_step TEXT NOT NULL,
  current_page INTEGER NOT NULL DEFAULT 0 CHECK (current_page >= 0),
  summary JSONB,
  approver_user_id TEXT,
  failed_step TEXT,
  error_reason TEXT,
  next_action TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ,
  UNIQUE (org_id, id)
);

CREATE TABLE IF NOT EXISTS public.report_source_orders (
  org_id TEXT NOT NULL,
  report_id UUID NOT NULL,
  order_id BIGINT NOT NULL,
  page_index INTEGER NOT NULL CHECK (page_index >= 0),
  customer_id BIGINT NOT NULL,
  customer_name TEXT NOT NULL,
  ordered_at TIMESTAMPTZ NOT NULL,
  total_amount NUMERIC(12, 2) NOT NULL,
  items JSONB NOT NULL,
  PRIMARY KEY (org_id, report_id, order_id),
  FOREIGN KEY (org_id, report_id)
    REFERENCES public.reports (org_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.report_page_totals (
  org_id TEXT NOT NULL,
  report_id UUID NOT NULL,
  page_index INTEGER NOT NULL CHECK (page_index >= 0),
  dimension TEXT NOT NULL CHECK (dimension IN ('month', 'product', 'customer')),
  dimension_key TEXT NOT NULL,
  dimension_label TEXT NOT NULL,
  order_count BIGINT NOT NULL CHECK (order_count >= 0),
  quantity BIGINT NOT NULL CHECK (quantity >= 0),
  total_amount NUMERIC(18, 2) NOT NULL,
  PRIMARY KEY (org_id, report_id, page_index, dimension, dimension_key),
  FOREIGN KEY (org_id, report_id)
    REFERENCES public.reports (org_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.report_totals (
  org_id TEXT NOT NULL,
  report_id UUID NOT NULL,
  dimension TEXT NOT NULL CHECK (dimension IN ('month', 'product', 'customer')),
  dimension_key TEXT NOT NULL,
  dimension_label TEXT NOT NULL,
  order_count BIGINT NOT NULL CHECK (order_count >= 0),
  quantity BIGINT NOT NULL CHECK (quantity >= 0),
  total_amount NUMERIC(18, 2) NOT NULL,
  PRIMARY KEY (org_id, report_id, dimension, dimension_key),
  FOREIGN KEY (org_id, report_id)
    REFERENCES public.reports (org_id, id) ON DELETE CASCADE
);

DO $$
DECLARE
  table_name TEXT;
  report_tables TEXT[] := ARRAY[
    'public.reports',
    'public.report_source_orders',
    'public.report_page_totals',
    'public.report_totals'
  ];
BEGIN
  FOREACH table_name IN ARRAY report_tables LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format(
      'DROP POLICY IF EXISTS tenant_isolation ON %s',
      table_name
    );
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s
       USING (org_id = current_setting(''app.tenant_id'', true))
       WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      table_name
    );
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE ON TABLE public.reports
  TO stockroom_step07_connector;
GRANT SELECT, INSERT ON TABLE public.report_source_orders
  TO stockroom_step07_connector;
GRANT SELECT, INSERT, UPDATE ON TABLE
  public.report_page_totals,
  public.report_totals
  TO stockroom_step07_connector;

CREATE INDEX IF NOT EXISTS reports_org_created_at
  ON public.reports (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS report_source_orders_by_page
  ON public.report_source_orders (org_id, report_id, page_index);
