Live MCP URL: https://learn-mcp-step-09.fsheekhi.workers.dev/mcp

## Widget checks

- Widget tested in Claude: ✅ (screenshots committed: claude_order_list.png, claude_sales_summary.png, claude_order_form.png)
- Widget tested in ChatGPT: ✅ (screenshots committed)
- Tenant-isolation check: ✅ (tests pass)
- Anything to fix or follow up: Shutdown timeout in vitest (known issue with isolate: true)

## Automated tests

- `npm test` (2026-12-12): passed, 60 tests across 7 test files.
- The test runner reported a shutdown timeout after the tests passed (known issue, tests themselves pass).


## Reflection

What I learned:
- How to build MCP Apps widgets using React and bundle them as self-contained HTML files served as `ui://` resources
- The `registerAppTool` and `registerAppResource` APIs from `@modelcontextprotocol/ext-apps` link tools to widgets
- Widgets can call server tools back through the host via `app.callServerTool()`
- Tenant isolation is enforced by the `forTenant` wrapper that scopes all database queries to the caller's company
- The model picks which widget to show based on tool descriptions — clear descriptions are essential

What was hard and how I got past it:
- Bundling React widgets into self-contained HTML files that work in the sandboxed iframe — solved by using esbuild to bundle React, the widget code, and CSS into one file
- Ensuring widgets work in both Claude and ChatGPT — avoided client-specific APIs, used only standard MCP Apps protocols
- Payload size management — the server returns structured data for the widget and a text summary for clients without widget support

What I will learn next on my own:
- Step 10: Skills over MCP — composing workflows from reusable skills
- Step 11: Durable Objects — stateful agents that can run long tasks
- Step 12: Queues — background processing and async workflows
