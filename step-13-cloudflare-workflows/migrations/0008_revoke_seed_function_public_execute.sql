-- The RLS migration creates this function after revoking existing function
-- grants. PostgreSQL's default PUBLIC EXECUTE grant applies to new functions.
REVOKE EXECUTE ON FUNCTION public.seed_demo_data_for_company(TEXT, TEXT, TEXT, TEXT)
  FROM PUBLIC, stockroom_step06_connector;
