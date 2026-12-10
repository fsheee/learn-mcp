https://learn-mcp-step-08.workers.dev/mcp

Retrieval evaluation:
- Similarity threshold: 0.57
- Expected source in top three: 10/10 (100%)
- Correct abstentions: 2/2 (100%)
- Lowest expected-source similarity: 0.666
- Highest off-topic similarity: 0.472

What I learned: How to use pgvector in Neon Postgres alongside Cloudflare Workers AI (bge-m3 embeddings) to enable semantic search with row-level security and threshold-based abstention.
What was hard and how I got past it: Managing vector dimensionality consistency (1024 dims) and ensuring that queries and database passages are strictly scoped to the tenant. I overcame this by validating vector lengths and enforcing tenant isolation at the database layer.
What I will learn next on my own: Building rich interactive Generative UI components with MCP Apps in Step 09.
