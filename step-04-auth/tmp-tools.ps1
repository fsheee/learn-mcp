$ErrorActionPreference = "Stop"
Set-Location (Split-Path -Parent $MyInvocation.MyCommand.Path)
$base = "http://127.0.0.1:8787"
$token = (Get-Content -Raw token.txt).Trim()

function CallTool($id, $name, $arguments) {
  $body = @{
    jsonrpc = "2.0"
    id = $id
    method = "tools/call"
    params = @{
      name = $name
      arguments = $arguments
      _meta = @{
        "io.modelcontextprotocol/protocolVersion" = "2026-07-28"
        "io.modelcontextprotocol/clientInfo" = @{ name = "curl"; version = "0.0.0" }
        "io.modelcontextprotocol/clientCapabilities" = @{}
      }
    }
  } | ConvertTo-Json -Depth 8 -Compress
  Set-Content -Encoding utf8 mcp-call.json $body
  curl.exe -s -X POST "$base/mcp" `
    -H "content-type: application/json" `
    -H "accept: application/json, text/event-stream" `
    -H "mcp-protocol-version: 2026-07-28" `
    -H "mcp-method: tools/call" `
    -H "mcp-name: $name" `
    -H "authorization: Bearer $token" `
    --data-binary "@mcp-call.json"
}

"create_note:"
CallTool 2 "create_note" @{ title = "Pricing for Acme"; body = "Acme asked for 12% off the first order." }
""
"list_notes:"
CallTool 3 "list_notes" @{}
""
"list_company_members:"
CallTool 4 "list_company_members" @{}
""

