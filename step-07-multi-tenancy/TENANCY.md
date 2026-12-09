# Tenancy decision record

This is the tenancy decision record for the Stockroom sales server in Step 07. It explains how one deployment serves many companies, which isolation model each kind of company gets, where the company comes from, and how the server proves that one company cannot reach another's data.

The short version:

- **Most companies** use the shared Neon database with shared tables and row-level security (RLS).
- **The enterprise company** uses its own Neon database, reached through its own Hyperdrive config.
- **The company always comes from the verified access token**, never from a tool argument.
- **Every store and message carries the company**: database rows, KV keys, Durable Object names, queue messages, Workflow parameters, tasks and events.
- **The tenant router is the only code that knows the tier.** Tools call one helper and never choose a database.

## 1. The three isolation models

| Model | How it works | Isolation | Cost | Migrations | Noisy neighbours | Backups and compliance |
| --- | --- | --- | --- | --- | --- | --- |
| Shared schema with RLS | Every company's rows live in the same tables. Each row has `org_id`; PostgreSQL policies compare it with `app.tenant_id`, set for one transaction. | Strong at the row level if RLS is forced and the runtime role cannot bypass it. One missed policy or one connection outside the tenant helper is dangerous. | Lowest: one database, one pool, one set of tables. | One migration run reaches every company. | One company's heavy queries can slow the others. Limits and a dedicated tier contain it. | One backup covers everyone; a restore restores every company. Compliance may require more. |
| Schema per company | Each company gets its own PostgreSQL schema (`tenant_acme`, `tenant_globex`, ...). | Stronger separation of objects; a query must still name the right schema. | Medium: many schemas and grants, one database. | A migration must run in every schema. | Still shares one database and compute. | Backups are still shared; per-schema restore is awkward. |
| Database or project per company | Each company gets its own database (or Neon project) and connection string. | Strongest: separate data, separate credentials, separate compute when it is a separate project. | Highest: one database/project per customer, more connections and more operations. | A migration must run against every database. | Isolated: one company's load cannot slow another. | Per-company backups, restore and compliance evidence are straightforward. |

### Why not schema per company?

Schema per company is a useful middle ground, but it does not remove the two hardest problems: migrations still have to reach every schema, and the compute and backups are still shared. It also makes the data layer more complicated without giving the enterprise customer the separate database it asked for. For this server, the choice is between the cheap shared model and the strong dedicated model.

## 2. Decision

**Use shared tables with forced RLS for most companies, and a dedicated Neon database for an enterprise tier.**

This matches Stockroom's customers:

- Many small distributors sign on the shared plan. They need low cost and a simple onboarding path, and their data is small.
- One large retailer insists on its own database and its own sign-in. It pays for isolation.

The router hides the difference from the tools. A tool asks for the current company's data through `forTenant(ctx, ...)`; it does not know whether the rows came from the shared database or the enterprise database.

### The enterprise database in this bootcamp

For the exercise, the enterprise database is a **separate empty database named `stockroom_enterprise` on the Step 07 Neon branch**, reached through a second Hyperdrive config. This makes the router, the migrations and the RLS policies real without creating a second Neon project.

The trade-off is honest: a separate database in the same Neon branch still shares compute and backups. A production compliance tier would use a separate Neon project (or at least a separate branch) so the enterprise customer gets separate compute and a separate backup history. The router code does not change when that upgrade happens; only the Hyperdrive config's connection string changes.

## 3. Where the tenant comes from

The company is chosen **when the user connects**, and it lives in the verified OAuth access token for the life of that token.

1. The user signs in through Better Auth and chooses a company. The choice is stored on the session as `activeOrganizationId`.
2. The MCP client receives an access token. The token's `sid` claim names the session it came from.
3. On every request, the server verifies the token, reads the session named by `sid`, and checks that the session belongs to the token's subject.
4. The server reads the user's memberships from D1 and requires the session's chosen company to be one of them.
5. The server reads the user's **current role** from the membership row, not from the token.
6. The server reads the company's tier from the tenant registry.

If any step fails, the request is refused. It never guesses a company.

The company is read from the **session**, not copied into the token, so a change to `activeOrganizationId` can affect a token that was issued before the change. That is deliberate: it lets a removal or a demotion take effect on the next call rather than when the token expires. The documented workflow is still to choose the company in a browser and then reconnect, because the MCP client caches its connection and its tool list per connection.

### What changed from Step 06

Step 06 created a new personal company whenever a user had no memberships. That is convenient for a first sign-in, but it means a removed member does not lose access: they simply get a new empty company. Step 07 changes the rule:

- **No memberships and no chosen company:** create the personal company (a genuinely new user).
- **A chosen company that is no longer a membership:** refuse. This is the removed-member case.
- **Several memberships and no chosen company:** refuse and send the user to the company picker.
- **One membership and no chosen company:** use it, because there is no ambiguity.

The role is re-read on every request, so a demoted admin loses admin tools on the next call. A removed member loses every tool on the next call, even if their token has not expired.

### No tool takes a company or user ID

No tool input schema contains `orgId`, `organizationId`, `userId` or a company name that selects a tenant. The only company a call can touch is the one in the verified token. `list_my_companies` lists the caller's companies, but it cannot change the active one. To switch, the user chooses a company on the server's `/choose-company` page and reconnects from Claude or ChatGPT.

## 4. Where company data is touched

| Place | What it holds | How the company is attached |
| --- | --- | --- |
| D1 `organization`, `member`, `invitation`, `session` | Companies, memberships, invitations, the chosen company | The company is the organization ID. Membership is checked on every request. Invitations are written only for the caller's company. |
| Neon business tables (`company`, `app_user`, `category`, `customer`, `product`, `order`, `order_item`, `staging.flat_sales`) | Sales data | Every row has `org_id`. RLS compares it with `app.tenant_id`, set for one transaction by `forTenant`. |
| Neon `company_settings` | Currency, fiscal year start, sales threshold | Primary key `org_id`; RLS policy on `org_id`; read and written only through the tenant context. |
| Neon `tenants` | Tier and Hyperdrive binding name | The caller may read only its own row. Writes are migrations, not tools. |
| Workers KV `SETTINGS_KV` | Cached company settings | Key `org:<orgId>:settings`, built by `tenantKey`. The cached value is marked `cacheScope: "private"`. |
| Logs and errors | Operational events | Log fields include `orgId` and `requestId`, never row contents or secrets. "Not found" answers are identical whether a row is missing or belongs to another company. |
| Durable Objects (Step 11+) | Drafts, rate limits, quotas | Object name `org:<orgId>:user:<userId>`, built by `tenantObjectName`. |
| Queues, Workflows, Tasks, Events (Steps 12+) | Background work | Every message or parameter carries a `TenantEnvelope` (`orgId`, `userId`, `requestId`), and the handler re-checks membership and role before acting. |

## 5. The tenant registry and the router

The registry lives in **Neon `public.tenants`**, not D1, because D1 is the auth database and the registry is part of the data plane's routing configuration. The shared database is always reachable, so the router can read the caller's own registry row before it chooses a database.

```text
public.tenants
  org_id            text primary key
  tier              text not null check (tier in ('shared', 'enterprise'))
  hyperdrive_binding text not null
  created_at        timestamptz not null default now()
  updated_at        timestamptz not null default now()
```

- A missing row means a new company on the **shared** tier. This is the default for a personal company created at first sign-in.
- An enterprise row names `HYPERDRIVE_ENTERPRISE`.
- A database error while reading the registry **fails the request**. It never falls back to the shared tier for an enterprise company.
- The Worker's connector role may read the registry. Tier changes are made by a migration, not by a tool.

The router maps the tier to a connection pool:

```text
shared      -> HYPERDRIVE
enterprise  -> HYPERDRIVE_ENTERPRISE
```

Each pool points at a different Neon database. The same numbered migrations run against both. `scripts/migrate-all.ts` reads the shared and enterprise migration URLs and applies every pending migration to both, so an enterprise database cannot silently fall behind.

### Roles

The runtime uses a **connector role** with `NOBYPASSRLS`, no schema-changing rights and no `TRUNCATE`. Migrations use the owner role. Step 06's existing Hyperdrive config uses `neondb_owner`, which has `rolbypassrls = true` and therefore bypasses RLS; Step 07 creates new Hyperdrive configs with the connector role and with query caching disabled.

Query caching is disabled because Hyperdrive's cache does not see `app.tenant_id`. Two companies running the same SQL text could otherwise receive each other's cached rows.

## 6. Company settings and the KV cache

Settings are stored in `public.company_settings` with RLS. The tools are:

- `get_company_settings` — any member of the company.
- `update_company_settings` — admins only. Currency must be a three-letter ISO 4217 code, fiscal year start must be a month from 1 to 12, and the sales threshold must be a non-negative number.

The cache key is `org:<orgId>:settings`, built by `tenantKey(ctx, "settings")`. The value is JSON and is marked `cacheScope: "private"` in the tool result so a shared cache cannot hand one company's answer to another. The cache is cleared on update. KV is eventually consistent, so a settings change can take up to a minute to appear everywhere; that is acceptable for configuration, and it is never used for authorization.

## 7. A company's life: invite, switch, remove, close

### Invite

`invite_member` is admin-only. It writes an invitation row through Better Auth's database adapter, because the organization plugin's HTTP endpoints expect a signed-in browser session rather than the connector's OAuth token. The tool checks the caller's admin role itself.

The server **sends no email**. The tool returns an acceptance link to the admin, who passes it to the invitee by whatever channel they already use. The invitee opens the link on the server's `/accept-invitation` page while signed in. Acceptance is allowed only when the signed-in user's verified email matches the invitation email. This is a deliberate limitation: without an email delivery step, the link itself is the secret, so it must be treated as sensitive and never posted in a shared channel.

### Switch

There is no `switch_company` tool. A token speaks for one company for its whole life. The `/choose-company` page lists the caller's memberships and sets the session's active company; the user then reconnects from Claude or ChatGPT so a new token is issued for the new company. `list_my_companies` returns the page URL and the instruction to reconnect.

### Remove

`remove_member` is admin-only and takes the member's **email**, not a user ID. It refuses to remove the caller, refuses to remove the company's **owner** (ownership must be transferred or the company closed first), and refuses to remove the last admin. The next request from the removed member fails because the membership check no longer finds them. Their existing token is not trusted just because it has not expired.

### Close

Closing a company is not a tool in this step. It is an administrative operation: remove the memberships, mark the organization inactive, and keep the data according to the client's retention agreement. A later step can add a confirmed, audited close operation.

## 8. Per-company sign-in (optional)

The SSO plugin is already installed in Step 06. Per-company SSO links one company's OIDC identity provider to its organization, so staff who sign in through that provider land in that company with the member role. This is different from Step 04's single SSO setup, which was not tied to a company's organization.

If a person belongs to two companies, the identity provider only proves who they are. They still choose a company on `/choose-company` (or the provider's organization mapping chooses it for them), and the token then speaks for that one company.

Per-company SSO is documented here as the optional extension in the Step 07 README. It is not required for the core tenancy guarantees.

## 9. Proving isolation

Two layers of tests:

1. **`npm test`** runs the offline cross-tenant suite in `test/tenancy/`. It uses two companies, one shared and one enterprise, and a tenant-aware fake query layer. It tries guessed order IDs, resource URIs, KV keys, a query with its `WHERE` clause removed, switching to a company the caller does not belong to, and access after removal. Every attempt must fail. This suite proves the application guards and the router.
2. **`npm run test:tenant-isolation:live`** runs the real RLS matrix against the shared and enterprise Neon databases. It acts as company A and tries to read company B's rows through every table and tool, then plants a write for another tenant and requires PostgreSQL to reject it with `42501`. This suite proves the database policies, not just the application code.

The live script needs the migration owner connection strings and the connector credentials. Its results are recorded below. It is not part of `npm test` because a unit test run should not depend on a live Neon database.

### Planted bugs

A cross-tenant test that has never failed proves little. Before the suite is accepted, plant these bugs and confirm the suite catches them:

- Remove `org_id` from one tool's `WHERE` clause. The offline suite must catch the missing tenant filter; the live RLS matrix must still return no other company's rows, showing that RLS is a second line of defence.
- Change one RLS policy's `WITH CHECK` to `true`. The live matrix must catch the write that crosses the tenant boundary.
- Remove `forTenant(ctx, ...)` from one tool. The architecture check must fail, because every business tool must use the tenant helper.

The results go in the next section.

## 10. Test results

- [x] Offline cross-tenant suite passes for a shared-tier company and an enterprise-tier company.
- [x] Live RLS matrix passes on the shared database.
- [x] Live RLS matrix passes on the enterprise database.
- [x] The planted `WHERE`-less query is caught by the offline query check; RLS still hides the other company's rows.
- [x] The planted `WITH CHECK (true)` policy is caught by the live matrix.
- [x] A tool without `forTenant` is caught by the architecture check.
- [x] A removed member's token is refused on the next call.
- [x] A demoted admin is refused by an admin tool on the next call.
- [x] No tool input schema contains a company or user ID.

## 11. Known gaps and follow-ups

- **Enterprise compute isolation:** the exercise uses a separate database in the same Neon branch. A production compliance tier should use a separate Neon project or branch for compute, backups and noisy-neighbour isolation.
- **Invitation delivery:** the server sends no email. The acceptance link is returned to the admin and must be passed on securely. Acceptance requires the signed-in user's verified email to match the invitation.
- **KV consistency:** settings can be up to the cache TTL stale. Authorization never depends on the cache.
- **Step 06's runtime role:** the existing Step 06 Hyperdrive config uses `neondb_owner` (`BYPASSRLS`) and has query caching enabled. Step 07 does not reuse it. The Step 06 deployment should be corrected separately if it is kept live.
- **Per-company SSO:** documented as optional; not required for the core tenancy guarantees.
