# Step 02: Designing Good Tools - NOTES.md

**Live MCP URL:** https://learn-mcp-step-02.fsheekhi.workers.dev/mcp

## What I Built
A notes toolset (`list_notes`, `get_note`, `create_note`, `delete_note`) stored in Cloudflare Workers KV, with a well-designed interface that follows MCP specification.

## How to Test
- **Claude**: https://claude.com/claude-projects/learn-mcp
- **ChatGPT**: Add this MCP server URL in ChatGPT's custom MCP settings

## Test Results
- ✅ Local testing with MCP Inspector works
- ✅ All tools function correctly (list, get, create, delete)
- ✅ Deployed to production at https://learn-mcp-step-02.fsheekhi.workers.dev/mcp
- ✅ Screenshots saved as claude.png and chatgpt.png

## Key Learnings
- Clear tool names and descriptions are critical for correct tool selection
- Precise input schemas prevent invalid calls and improve UX
- Structured output enables better automation
- Tool annotations (readOnlyHint, destructiveHint) enable safe permissions
- KV is eventually consistent (up to 1 minute), which is fine for notes
- Stateless servers are essential for reliability in serverless environments
KV=Key Value