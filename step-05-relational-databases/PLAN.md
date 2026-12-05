# Step 05 Plan: Add Neon Postgres as Business Database

## Goal
Replace the KV-backed notes tools with a relational sales database on Neon, keeping D1 for auth only. Add read-only schema tools and a project-local migration runner. Tests run against a real test database (local Postgres or ephemeral Neon branch).

---

## 1. Architecture Overview

```
┌─────────────────────────────────────────────────────────────────┐
│                      MCP Server (Worker)                        │
├─────────────────────────────────────────────────────────────────┤
│  Auth (D1)                    │  Business Data (Neon Postgres)  │
│  ────────────────────────     │  ─────────────────────────────  │
│  - Better Auth tables         │  - sales_* tables               │
│  - Organization plugin        │  - pgvector passages (step 8)   │
│  - JWT / MCP / SSO tables     │  - Row-level security (step 6)  │
│  - KV: session cache only     │  - Hyperdrive (step 6)          │
└─────────────────────────────────────────────────────────────────┘
```

**Why separate databases?**
- Auth data is low-volume, high-security, managed by Better Auth's Drizzle adapter
- Business data needs Postgres features: foreign keys, complex queries, pgvector, RLS
- Neon branches give per-step isolation; D1 doesn't branch the same way
- Step 6 adds Hyperdrive in front of Neon; this step uses `pg` directly (Hyperdrive speaks PG protocol)

---

## 2. Neon Setup

### Resources
- **Main branch**: `step-05` (created by user)
- **Dev branch**: `step-05-dev` (for experimentation)
- **Test branches**: Created per test run via Neon API or local Postgres

### Connection
- `DATABASE_URL` secret (owner connection string, from git-ignored file)
- Used only by migration runner, never by the Worker at runtime
- Worker will use Hyperdrive in step 6; for now, dev/local can use direct connection

---

## 3. Database Schema (Sales Domain)

### Design Principles
- **1NF**: Atomic columns, no repeating groups
- **2NF**: No partial dependencies (all non-key attrs depend on whole PK)
- **3NF**: No transitive dependencies (non-key attrs depend only on PK)

### Tables

```sql
-- Companies (tenants) — mirrors org from auth but business-scoped
CREATE TABLE company (
  id            TEXT PRIMARY KEY,           -- same as auth organization.id
  name          TEXT NOT NULL,
  slug          TEXT NOT NULL UNIQUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Users — mirrors auth user but business-scoped
CREATE TABLE app_user (
  id            TEXT PRIMARY KEY,           -- same as auth user.id
  company_id    TEXT NOT NULL REFERENCES company(id),
  email         TEXT NOT NULL,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'member',  -- 'member' | 'admin'
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Customers (Stockroom's customers = distributors/retailers)
CREATE TABLE customer (
  id            BIGSERIAL PRIMARY KEY,
  company_id    TEXT NOT NULL REFERENCES company(id),
  name          TEXT NOT NULL,
  email         TEXT,
  phone         TEXT,
  address       JSONB,                      -- structured address
  tier          TEXT NOT NULL DEFAULT 'standard', -- 'standard' | 'premium' | 'enterprise'
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Products
CREATE TABLE product (
  id            BIGSERIAL PRIMARY KEY,
  company_id    TEXT NOT NULL REFERENCES company(id),
  sku           TEXT NOT NULL,
  name          TEXT NOT NULL,
  description   TEXT,
  unit_price    NUMERIC(12,2) NOT NULL,
  cost_price    NUMERIC(12,2),
  category      TEXT,
  is_active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, sku)
);

-- Orders
CREATE TABLE "order" (
  id            BIGSERIAL PRIMARY KEY,
  company_id    TEXT NOT NULL REFERENCES company(id),
  customer_id   BIGINT NOT NULL REFERENCES customer(id),
  user_id       TEXT NOT NULL REFERENCES app_user(id),  -- sales rep
  status        TEXT NOT NULL DEFAULT 'draft',  -- 'draft' | 'confirmed' | 'shipped' | 'cancelled'
  total_amount  NUMERIC(12,2) NOT NULL DEFAULT 0,
  currency      TEXT NOT NULL DEFAULT 'USD',
  ordered_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Order Items (junction: order ↔ product)
CREATE TABLE order_item (
  id            BIGSERIAL PRIMARY KEY,
  order_id      BIGINT NOT NULL REFERENCES "order"(id) ON DELETE CASCADE,
  product_id    BIGINT NOT NULL REFERENCES product(id),
  quantity      INTEGER NOT NULL CHECK (quantity > 0),
  unit_price    NUMERIC(12,2) NOT NULL,       -- snapshot at order time
  line_total    NUMERIC(12,2) GENERATED ALWAYS AS (quantity * unit_price) STORED,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Indexes for common queries
CREATE INDEX idx_customer_company ON customer(company_id);
CREATE INDEX idx_product_company ON product(company_id);
CREATE INDEX idx_order_company ON "order"(company_id);
CREATE INDEX idx_order_customer ON "order"(customer_id);
CREATE INDEX idx_order_user ON "order"(user_id);
CREATE INDEX idx_order_item_order ON order_item(order_id);
CREATE INDEX idx_order_item_product ON order_item(product_id);
```

### Row-Level Security (prep for step 6)
```sql
-- Enable RLS on all business tables
ALTER TABLE customer ENABLE ROW LEVEL SECURITY;
ALTER TABLE product ENABLE ROW LEVEL SECURITY;
ALTER TABLE "order" ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_item ENABLE ROW LEVEL SECURITY;

-- Policies use current_setting('app.tenant_id', true) set per transaction
CREATE POLICY customer_tenant_isolation ON customer
  USING (company_id = current_setting('app.tenant_id', true))
  WITH CHECK (company_id = current_setting('app.tenant_id', true));
-- Repeat for product, "order", order_item
```

---

## 4. Migration Runner

### Why a Project-Local Runner?
- **No external CLI dependency** — runs in the Worker's TypeScript environment
- **Version-controlled** — migrations are `.sql` files in `migrations/`
- **Testable** — same runner used in CI against test database
- **Idempotent** — tracks applied migrations in a `_migrations` table
- **Rollback-ready** — down migrations optional but structured for it

### Structure
```
migrations/
  0001_initial_schema.sql
  0002_add_rls_policies.sql
  0003_add_indexes.sql
  _migrations.sql          -- creates _migrations tracking table
```

### Runner Code (`scripts/migrate.ts`)
```typescript
import { neon } from '@neondatabase/serverless';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';

const sql = neon(process.env.DATABASE_URL!);

async function ensureMigrationsTable() {
  await sql`
    CREATE TABLE IF NOT EXISTS _migrations (
      id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
}

async function getApplied() {
  const rows = await sql`SELECT id FROM _migrations ORDER BY id`;
  return new Set(rows.map(r => r.id));
}

async function runMigrations() {
  await ensureMigrationsTable();
  const applied = await getApplied();
  const files = readdirSync(join(__dirname, '../migrations'))
    .filter(f => f.endsWith('.sql') && f !== '_migrations.sql')
    .sort();

  for (const file of files) {
    const id = file.replace('.sql', '');
    if (applied.has(id)) continue;

    const content = readFileSync(join(__dirname, '../migrations', file), 'utf-8');
    // Split on semicolon + newline (naive but works for our files)
    const statements = content.split(';\n').map(s => s.trim()).filter(Boolean);

    await sql.begin(async (tx) => {
      for (const stmt of statements) {
        await tx.unsafe(stmt);
      }
      await tx`INSERT INTO _migrations (id) VALUES (${id})`;
    });
    console.log(`Applied ${file}`);
  }
}

runMigrations().catch(e => { console.error(e); process.exit(1); });
```

### Package.json Scripts
```json
{
  "scripts": {
    "migrate": "tsx scripts/migrate.ts",
    "migrate:test": "DATABASE_URL=$TEST_DATABASE_URL tsx scripts/migrate.ts"
  }
}
```

---

## 5. MCP Tools (Replace Notes → Sales)

### Remove
- `list_notes`, `get_note`, `create_note`, `delete_note` (KV-backed)
- `NOTES` KV binding from wrangler.jsonc

### Add (read-only for step 05; write tools in later steps)
| Tool | Purpose | Zod Input | Output |
|------|---------|-----------|--------|
| `describe_schema` | List tables, columns, FKs, indexes | `{}` | `{ tables: TableInfo[] }` |
| `list_tables` | Simple table names | `{}` | `{ tables: string[] }` |
| `list_customers` | Paginated customers for current company | `{ limit?, cursor? }` | `{ customers: Customer[], nextCursor? }` |
| `get_customer` | Single customer by ID | `{ id: number }` | `Customer \| null` |
| `list_products` | Paginated products | `{ limit?, cursor?, category? }` | `{ products: Product[], nextCursor? }` |
| `list_orders` | Paginated orders | `{ limit?, cursor?, status? }` | `{ orders: Order[], nextCursor? }` |
| `get_order` | Order with items | `{ id: number }` | `OrderWithItems \| null` |

### Tenant Scoping
Every query adds `WHERE company_id = $tenantId` (from `userContext.orgId`).
The tenant module (step 07) will set `app.tenant_id` for RLS; for now, explicit WHERE.

---

## 6. Database Client Setup

### Runtime (dev/local)
```typescript
// src/db/client.ts
import { neon } from '@neondatabase/serverless';

export const sql = neon(process.env.DATABASE_URL!);
```

### Why `@neondatabase/serverless` over `pg`?
- Works in Cloudflare Workers (no TCP sockets)
- Same API as `pg` for queries
- Step 6 swaps to Hyperdrive (same PG protocol, zero code change)
- Lightweight, no connection pool management needed

---

## 7. Testing Strategy

### Test Database per Run
**Option A: Local Postgres (preferred for speed)**
- `docker run --rm -e POSTGRES_PASSWORD=test -p 5432:5432 postgres:16`
- Test runner creates `test_<random>` database, runs migrations, drops after

**Option B: Neon Branch (for CI parity)**
- Neon API: `POST /projects/{id}/branches` with `parent_branch: "step-05"`
- Unique name per run: `test-<runId>`
- Delete after via API

### Vitest Setup (`vitest.config.ts`)
```typescript
import { defineConfig } from 'vitest/config';
import { cloudflare } from '@cloudflare/vitest-plugin';

export default defineConfig({
  plugins: [cloudflare()],
  test: {
    setupFiles: ['./test/setup.ts'],
    poolOptions: {
      workers: { singleThread: true }  // sequential DB tests
    }
  }
});
```

### Test Setup (`test/setup.ts`)
```typescript
import { beforeAll, afterAll, beforeEach } from 'vitest';
import { neon } from '@neondatabase/serverless';

let testDbUrl: string;
let sql: ReturnType<typeof neon>;

beforeAll(async () => {
  // Option A: Create test database on local Postgres
  // Option B: Create Neon branch via API
  testDbUrl = process.env.TEST_DATABASE_URL!;
  sql = neon(testDbUrl);
  // Run migrations
  await runMigrations(sql);
});

beforeEach(async () => {
  // Truncate all business tables (preserve _migrations)
  await sql`TRUNCATE customer, product, "order", order_item RESTART IDENTITY CASCADE`;
});

afterAll(async () => {
  // Option A: Drop test database
  // Option B: Delete Neon branch
});
```

### Example Test (`test/sales.test.ts`)
```typescript
import { test, expect } from 'vitest';
import { sql } from '../src/db/client';

test('list_customers returns only current company customers', async () => {
  const companyId = 'test-company';
  await sql`INSERT INTO company (id, name, slug) VALUES (${companyId}, 'Test', 'test')`;
  await sql`INSERT INTO app_user (id, company_id, email, name, role) VALUES ('u1', ${companyId}, 'a@b.com', 'A', 'admin')`;
  await sql`INSERT INTO customer (company_id, name) VALUES (${companyId}, 'Cust 1')`;
  await sql`INSERT INTO customer (company_id, name) VALUES ('other-company', 'Cust 2')`;

  const result = await listCustomers(sql, companyId, 10);
  expect(result.customers).toHaveLength(1);
  expect(result.customers[0].name).toBe('Cust 1');
});
```

---

## 8. Files to Create/Modify

### New Files
| File | Purpose |
|------|---------|
| `migrations/0001_initial_schema.sql` | Core sales schema |
| `migrations/0002_add_rls_policies.sql` | RLS policies (prep for step 6) |
| `migrations/_migrations.sql` | Creates `_migrations` tracking table |
| `scripts/migrate.ts` | Migration runner |
| `src/db/client.ts` | Neon client export |
| `src/db/schema.ts` | Zod schemas for sales tables (mirror DB) |
| `src/tools/sales.ts` | Sales tool implementations |
| `src/tools/schema.ts` | `describe_schema`, `list_tables` tools |
| `test/setup.ts` | Test database setup/teardown |
| `test/sales.test.ts` | Sales tool tests |
| `test/schema.test.ts` | Schema tool tests |

### Modified Files
| File | Change |
|------|--------|
| `wrangler.jsonc` | Remove `NOTES` KV binding; add `DATABASE_URL` secret |
| `package.json` | Add `@neondatabase/serverless`, `tsx`; scripts for migrate/test |
| `src/index.ts` | Remove notes imports; add sales/db imports |
| `src/server.ts` | Replace notes tools with sales + schema tools |
| `src/tenant.ts` | Ensure `orgId` available for tenant scoping |
| `tsconfig.json` | Ensure `scripts/` included for migrate runner |

---

## 9. Step-by-Step Implementation Order

1. **Neon client & migration runner** — `src/db/client.ts`, `scripts/migrate.ts`, `migrations/0001_initial_schema.sql`
2. **Run migrations locally** — `npm run migrate` against dev branch
3. **Schema tools** — `describe_schema`, `list_tables` (read-only, no tenant data)
4. **Sales Zod schemas** — `src/db/schema.ts` (mirrors DB for type safety)
5. **Sales tools** — `list_customers`, `get_customer`, `list_products`, `list_orders`, `get_order`
6. **Wire into server** — Replace notes tools in `src/server.ts`
7. **Tests** — `test/setup.ts`, `test/sales.test.ts`, `test/schema.test.ts`
8. **Typecheck & test** — `npm run typecheck && npm test`
9. **Deploy** — `npm run deploy` (secrets: `DATABASE_URL` on Cloudflare)

---

## 10. Why This Design?

| Decision | Rationale |
|----------|-----------|
| Separate Neon from D1 | Auth managed by Better Auth; business data needs PG features |
| `@neondatabase/serverless` | Works in Workers today; Hyperdrive drop-in later |
| Project-local migrations | No CLI dependency; version controlled; testable |
| Real test DB (not mock) | Catches wrong SQL, FK violations, RLS, type mismatches |
| Per-run test DB | Parallel CI runs; no pollution; deterministic |
| Read-only tools first | Step 05 scope; write tools need elicitation (step 16) |
| Explicit `company_id` WHERE | Works before step 07's RLS; same semantics |
| Zod schemas mirror DB | Single source of truth; runtime validation = compile-time types |

---

## 11. Open Questions for Learner

1. **Local Postgres or Neon branch for tests?** Local is faster; Neon matches production.
2. **Migration runner: `tsx` or `wrangler`?** `tsx` runs anywhere; `wrangler` needs Worker context.
3. **Seed data for manual testing?** Add `migrations/0004_seed.sql` (optional, not in CI).
4. **Hyperdrive in this step?** No — step 6. Use direct Neon connection for dev.

---

## 12. Acceptance Criteria

- [ ] `npm run migrate` applies all migrations to Neon dev branch
- [ ] `describe_schema` returns all tables, columns, FKs, indexes
- [ ] `list_tables` returns table names
- [ ] Sales tools return tenant-scoped data (company_id filtered)
- [ ] All 32 old tests updated/removed; new tests pass against test DB
- [ ] `npm run typecheck` passes
- [ ] Worker deploys with `DATABASE_URL` secret
- [ ] No KV `NOTES` binding in wrangler.jsonc