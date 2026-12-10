https://learn-mcp-step-08.workers.dev/mcp

What I learned: How to use pgvector in Neon Postgres alongside Cloudflare Workers AI (bge-m3 embeddings) to enable semantic search with row-level security and threshold-based abstention.
What was hard and how I got past it: Managing vector dimensionality consistency (1024 dims) and ensuring that queries and database passages are strictly scoped to the tenant. I overcame this by validating vector lengths and enforcing tenant isolation at the database layer.
What I will learn next on my own: Building rich interactive Generative UI components with MCP Apps in Step 09.
