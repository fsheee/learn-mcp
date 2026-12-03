$ErrorActionPreference = "Stop"
Set-Location (Split-Path -Parent $MyInvocation.MyCommand.Path)

$base = "http://127.0.0.1:8787"
$verifier = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._"
$sha = [System.Security.Cryptography.SHA256]::Create()
$challenge = [Convert]::ToBase64String($sha.ComputeHash([Text.Encoding]::ASCII.GetBytes($verifier))).TrimEnd('=').Replace('+','-').Replace('/','_')
$suffix = [guid]::NewGuid().ToString("N").Substring(0, 8)

Remove-Item cookies.txt -ErrorAction SilentlyContinue

$authUrl = "$base/api/auth/oauth2/authorize?client_id=test-client&redirect_uri=http%3A%2F%2Flocalhost%3A9999%2Fcallback&response_type=code&scope=openid%20profile%20email&state=$suffix&code_challenge=$challenge&code_challenge_method=S256&resource=http%3A%2F%2Flocalhost%3A8787%2Fmcp"
$headers = curl.exe -s -i -c cookies.txt $authUrl
$location = ($headers | Select-String -Pattern '^Location: ' | ForEach-Object { $_.ToString().Substring(10).Trim() })
"1) authorize -> $($location.Substring(0, 40))..."
$signed = $location.Substring($location.IndexOf('?') + 1)

$responseHeaders = curl.exe -s -i -c cookies.txt -b cookies.txt -X POST "$base/sign-in" `
  -H "content-type: application/x-www-form-urlencoded" `
  -H "origin: $base" -H "accept: text/html" `
  --data-urlencode "email=test2@example.com" `
  --data-urlencode "password=password1234" `
  --data-urlencode "oauth_query=$signed"
$next = ($responseHeaders | Select-String -Pattern '^Location: ' | ForEach-Object { $_.ToString().Substring(10).Trim() })
"2) sign-in -> $next"

if ($next -like "*/consent?*") {
  $consentQuery = $next.Substring($next.IndexOf('?') + 1)
  $consentPage = curl.exe -s -b cookies.txt "$base/consent?$consentQuery"
  "3) consent page rendered: $([bool]($consentPage -match 'Allow access'))"

  $consentResponse = curl.exe -s -i -b cookies.txt -X POST "$base/consent" `
    -H "content-type: application/x-www-form-urlencoded" `
    -H "origin: $base" -H "accept: text/html" `
    --data-urlencode "accept=yes" `
    --data-urlencode "oauth_query=$consentQuery"
  $next = ($consentResponse | Select-String -Pattern '^Location: ' | ForEach-Object { $_.ToString().Substring(10).Trim() })
  "4) consent -> $next"
}

$code = ([uri]$next).Query.TrimStart('?').Split('&') | Where-Object { $_ -like 'code=*' } | ForEach-Object { $_.Substring(5) }
"5) code: $code"

$tokenJson = curl.exe -s -X POST "$base/api/auth/oauth2/token" `
  -H "content-type: application/x-www-form-urlencoded" `
  --data-urlencode "grant_type=authorization_code" `
  --data-urlencode "code=$code" `
  --data-urlencode "redirect_uri=http://localhost:9999/callback" `
  --data-urlencode "client_id=test-client" `
  --data-urlencode "code_verifier=$verifier" `
  --data-urlencode "resource=http://localhost:8787/mcp"
$token = ($tokenJson | ConvertFrom-Json).access_token
if (-not $token) { "token error: $tokenJson"; exit 1 }
"6) token acquired"
Set-Content -Encoding ascii token.txt $token

'{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | Set-Content -Encoding ascii mcp-list.json
"7) tools/list:"
curl.exe -s -X POST "$base/mcp" `
  -H "content-type: application/json" `
  -H "accept: application/json, text/event-stream" `
  -H "authorization: Bearer $token" `
  --data-binary "@mcp-list.json"
""

