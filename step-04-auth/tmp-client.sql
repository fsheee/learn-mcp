INSERT OR REPLACE INTO oauth_client
  (id, client_id, redirect_uris, token_endpoint_auth_method, grant_types, response_types, name, created_at)
VALUES
  ('c_test', 'test-client', '["http://localhost:9999/callback"]', 'none',
   '["authorization_code","refresh_token"]', '["code"]', 'Test client', unixepoch());
