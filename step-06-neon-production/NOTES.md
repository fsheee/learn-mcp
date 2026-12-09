# Step 06 notes

Live MCP URL: https://learn-mcp-step-06.fsheekhi.workers.dev/mcp

## Deployment verification

- Production migrations: all Step 06 migration files were already applied successfully.
- Connector role check: passed. `stockroom_step06_connector` cannot bypass RLS, truncate business tables, or execute `SECURITY DEFINER` functions.
- Typecheck: `wrangler types && tsc` ✅
- Vitest: 7 files, 50 tests passed ✅
- Connector role check: `npm run check:connector-role` ✅
- Tenant isolation matrix: `npm run test:tenant-isolation` ✅
- Worker deployment: `learn-mcp-step-06` deployed successfully.
- Hyperdrive binding: `HYPERDRIVE` uses config `5871c508d341427e88c6f5ffb29a4d11`.
- Hyperdrive query caching: disabled for this database.

The `/mcp` endpoint responds with `401 Unauthorized` to an unauthenticated request, which confirms that the deployed route exists and is protected. Use the OAuth sign-in flow in Claude or ChatGPT before calling tools.### 2. Database Permission Issue – list_tables

**Error:** `list_tables` failed with the message: "Table list could not be loaded."

**Reason:** The connector user did not have `SELECT` permission on the `customer` table.

**Fix:** Run the following SQL command:

```sql
GRANT SELECT ON ALL TABLES IN SCHEMA public TO stockroom_step06_connector;

## Verification results
MCP
 tool	        Expected	Returned	Result
get_my_identity	 1 identity	1	        Pass
list_customers	 7	        7	        Pass
list_products	 8	        8	        Pass
list_orders	    31	        31	        Pass

Your tenant ID is consistent:

company-6SElIjygRfKbRUBn6ouWTxjODVQcjxQF
What I have fixed
1. Identified the mismatch between your authenticated organization and seeded demo organizations.
2. Created demo data for my own organization.
3. Verified 7 customers, 8 products, 31 orders, and 40 order items in Neon.
4. Confirmed the MCP tools can retrieve those records under your authenticated identity.



## Prompts

Use these prompts after connecting the live `/mcp` URL:

```text
List the first page of orders, with at most 20 items. Then use the next cursor to show the next page.
```

```text
Show a monthly sales summary for my company.
```

```text
Show total sales by product, then by customer.
```

```text
Create a confirmed order for a customer and product returned by the list tools. Use only IDs from the current company.
```

In Cloudflare's logs, successful MCP requests can be confirmed as Worker invocations with binding `HYPERDRIVE` and no direct `DATABASE_URL` binding in the deployed configuration. In Neon, the Hyperdrive dashboard can confirm the connection pool and recent connections for config `5871c508d341427e88c6f5ffb29a4d11`.


## Reflection

**What I learned:** Hyperdrive pools Neon connections for a Worker, while tenant context and row-level security keep database reads and writes scoped to the verified company.

**What was hard and how I got past it:** The Vitest pool needed the local Postgres connection string for the Hyperdrive binding; I loaded `.dev.vars` in `vitest.config.ts` and mapped `DATABASE_URL` to Cloudflare's local Hyperdrive environment variable.

**What I will learn next on my own:** How to separate shared and dedicated tenant databases while preserving the same tool contracts.

