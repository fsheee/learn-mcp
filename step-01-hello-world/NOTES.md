# Step 01: Hello World - NOTES.md

**Live MCP URL:** https://learn-mcp-step-01.fsheekhi.workers.dev/mcp

## What I Built
A minimal remote MCP server with two tools:
- `greet(name)` — returns a friendly greeting
- `get_time(timezone?)` — returns current time, optionally in an IANA timezone

## How to Run Locally
```bash
cd step-01-hello-world
npm install
npm run dev        # Starts on http://127.0.0.1:8787/mcp
npm run typecheck  # Type checking
npm test           # Unit tests (4 passing)
```

## How to Deploy
```bash
npm run deploy     # Deploys to learn-mcp-step-01.fsheekhi.workers.dev
```

## Testing
- ✅ Local MCP Inspector (curl): initialize, tools/list, tools/call both work
- ✅ Unit tests: 4/4 pass (stateless factory isolation verified)
- ✅ Type checking: passes
- ✅ Claude Desktop / claude.ai: verified tool calls (`claude.png`, `claude-2.png` saved)
- ✅ ChatGPT: verified tool call (`chatgpt.png` saved)

### Test log (claude.ai)
| Prompt | Tool the model chose | Result |
|---|---|---|
| "Use the greet tool with the name \"Afsheen\"." | `greet` | "Hello, Afsheen! Welcome to the Stockroom MCP server." |
| "Use Stockroom Step 01's get_time tool for Asia/Karachi." | `get_time` | "The current time in Asia/Karachi is 5:34:09 PM on 11/29/2026." |

The model picked the right tool for each request and both calls returned correctly, so tool selection and the stateless server both work from a real client.

## Key Learnings
- Remote MCP servers use Streamable HTTP, not stdio
- Stateless factory ensures each request is independent — critical for serverless
- Cloudflare Workers provide zero-config HTTPS endpoints for MCP
- Both tools work consistently across multiple requests