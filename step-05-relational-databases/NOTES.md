Live server: https://learn-mcp-step-05.fsheekhi.workers.dev/mcp

# Step 05: Relational Database Normalization

## Deployment verification

- Typecheck: `wrangler types && tsc` ✅
- Vitest: tests passed ✅
- Migrations 0002–0007 applied successfully on Neon branch `step-05` ✅
- Seed script provisions owner ORG_ID with demo data ✅
- Worker deployed as `learn-mcp-step-05` ✅

How `staging.flat_sales` was normalised in three migrations, ending with every business table carrying the tenant in its primary key and every foreign key — so no row can point at another company's row (book lesson 19.7). Migrations 0002–0004 call that column `company_id`; migration 0006 renames it to `org_id` without recreating tables or changing the composite key and foreign-key relationships.

---

## Starting point: `staging.flat_sales` (un-normalised)

`migrations/0000_staging_flat_sales.sql` — one flat table, 36 rows covering 31 orders for `org_demo`, with customer and product details repeated on every order line. It keeps the anomalies on purpose so the tools can demonstrate them:

- `extra_products` holds comma-separated SKUs (`"TOOL-002,TOOL-003"`)
- Acme Corp appears with two cities (New York, then Boston)
- WIDGET-001 appears at two prices (99.99 and 109.99)
- `company_id` has no foreign key, because there is no company table yet

---

## 1NF — atomic values

**Rule:** each cell holds one value; no repeating groups or comma-separated lists.

**Migration:** `migrations/0002_1nf_atomic_values.sql`

| Violation | Fix |
|---|---|
| `extra_products` holds several SKUs | Split into separate `order_item` rows in 2NF |
| Customer fields repeated per order line | New `customer` table, one row per customer |
| Product fields repeated per order line | New `product` table, one row per SKU per company |

New tables: `company`, `app_user`, `customer`, `product`. Each row belongs to a company, and the primary key includes `company_id` (`PRIMARY KEY (company_id, id)`), except `company` itself, whose id *is* the tenant.

Result for `org_demo`: 1 company, 6 sales reps, 6 customers, 8 products.

---

## 2NF — no partial dependencies

**Rule:** with a composite key, every other column must depend on the whole key.

Keeping order data in one table would repeat `customer_name` and `product_price` against only part of the key. Splitting into `"order"` (header) and `order_item` (lines) removes that.

**Migration:** `migrations/0003_2nf_no_partial_dependencies.sql`

- `"order"`: 31 rows, one per distinct order, with `customer_id` and `user_id` as foreign keys that include `company_id`
- `order_item`: one row per line, plus four extra rows from splitting `extra_products`
- `order_item.unit_price` is copied from the order on purpose: it is the price actually charged, which `product.unit_price` may no longer match
- `order.total_amount` is recalculated from the line items

---

## 3NF — no transitive dependencies

**Rule:** non-key columns depend only on the key, not on other non-key columns.

**Migration:** `migrations/0004_3nf_no_transitive_dependencies.sql`

| Dependency | Decision |
|---|---|
| `product.category` → category attributes | New `category` table (3 rows: Widgets, Gadgets, Tools); `product.category_id` points at it |
| `customer.address` → city/state | Kept as JSONB: an address is one value, not a table |
| `order.total_amount` → `order_item` | Kept as a cache, recalculated after writes |

## Tenant column name

The original schema migrations use `company_id`. Migration `0006_seed_demo_data_for_org.sql` renames that column to `org_id` on the staging and business tables, matching the authenticated organization ID used by the tools. PostgreSQL carries the existing primary keys, foreign keys and indexes through a column rename; the migration does not drop or recreate tables.

---

## Final schema

```mermaid
erDiagram
    COMPANY ||--o{ APP_USER : "has"
    COMPANY ||--o{ CUSTOMER : "has"
    COMPANY ||--o{ PRODUCT : "has"
    COMPANY ||--o{ "ORDER" : "has"
    COMPANY ||--o{ CATEGORY : "has"

    CUSTOMER ||--o{ "ORDER" : "places"
    APP_USER ||--o{ "ORDER" : "takes"
    "ORDER" ||--o{ ORDER_ITEM : "contains"
    PRODUCT ||--o{ ORDER_ITEM : "appears in"
    CATEGORY ||--o{ PRODUCT : "categorizes"

    COMPANY {
        text id PK
        text name
        text slug UK
    }
    APP_USER {
        text id PK
        text org_id PK,FK
        text email
        text name
        text role
    }
    CUSTOMER {
        bigserial id PK
        text org_id PK,FK
        text name
        text email
        jsonb address
        text tier
    }
    CATEGORY {
        bigserial id PK
        text org_id PK,FK
        text name
        integer sort_order
    }
    PRODUCT {
        bigserial id PK
        text org_id PK,FK
        text sku
        numeric unit_price
        text category
        bigint category_id FK
        boolean is_active
    }
    ORDER {
        bigserial id PK
        text org_id PK,FK
        bigint customer_id FK
        text user_id FK
        text status
        numeric total_amount
        timestamptz ordered_at
    }
    ORDER_ITEM {
        bigserial id PK
        text org_id PK,FK
        bigint order_id FK
        bigint product_id FK
        integer quantity
        numeric unit_price
    }
```

| Decision | Reason |
|---|---|
| `(org_id, id)` primary keys | The organization in every key, so a row cannot belong to two tenants |
| Composite foreign keys | A row cannot reference another organization's customer, product or order |
| `unit_price` copied to `order_item` | Historical accuracy: invoices must show what was charged |
| `total_amount` cached on `"order"` | Cheap reads; recalculated after line items change |
| `ON DELETE CASCADE` from order to items | An order cannot exist without its lines |

---

## Anomalies the data still demonstrates

| Anomaly | In `flat_sales` | In the normalised tables |
|---|---|---|
| Update (city) | Acme Corp is in New York and Boston | City stored once per customer |
| Update (price) | WIDGET-001 at 99.99 and 109.99 | Price stored once; `order_item` keeps the historical price |
| Insert | A product cannot exist without an order | Insert into `product` any time |
| Delete | Deleting a customer's last order loses their contact details | Customer survives |
| 1NF | `extra_products` lists several SKUs | One row per product per order |

---

## Verification

```sql
-- Every business table has org_id in its primary key
SELECT table_name, column_name
FROM information_schema.key_column_usage
WHERE table_schema = 'public' AND constraint_name LIKE '%pkey'
ORDER BY table_name, ordinal_position;

-- Row counts per table
SELECT 'staging.flat_sales' AS table_name, COUNT(*) FROM staging.flat_sales
UNION ALL SELECT 'company', COUNT(*) FROM company
UNION ALL SELECT 'app_user', COUNT(*) FROM app_user
UNION ALL SELECT 'customer', COUNT(*) FROM customer
UNION ALL SELECT 'category', COUNT(*) FROM category
UNION ALL SELECT 'product', COUNT(*) FROM product
UNION ALL SELECT '"order"', COUNT(*) FROM "order"
UNION ALL SELECT 'order_item', COUNT(*) FROM order_item;
```

---

## Provisioning the owner organization

The tools filter on the caller's `org_id`, and the demo rows in the migrations belong to the separate source company `org_demo`. To let the owner see the dataset (and to let `compare_designs` compare against the flat table), copy it once into the owner's `ORG_ID` with the database-owner connection:

```bash
ORG_ID=<owner org id> npm run seed
```

The owner organization *is* `ORG_ID`: the script uses that value as the company id, creates the owner's company and membership rows only when they are missing, copies the business rows and the `staging.flat_sales` rows from `org_demo`, and prints just `ORG_ID` and the row counts. It never prints the connection string or an email. Running it again is safe.

Migration `0007_owner_org_provisioning.sql` defines the two-argument `seed_demo_data_for_company(p_org_id, p_user_id)` function on the applied `org_id` schema; the earlier body still referred to the removed `company_id` column. Run it only after confirming `ORG_ID` from `get_my_identity` in the MCP client.

---

## Files

| File | Purpose |
|---|---|
| `migrations/0000_staging_flat_sales.sql` | Denormalised table with the planted anomalies |
| `migrations/0002_1nf_atomic_values.sql` | 1NF: company, app_user, customer, product |
| `migrations/0003_2nf_no_partial_dependencies.sql` | 2NF: order, order_item |
| `migrations/0004_3nf_no_transitive_dependencies.sql` | 3NF: category, triggers, seed function |
| `migrations/0005_seed_demo_data_for_company.sql` | Replaces the original demo-seed function |
| `migrations/0006_seed_demo_data_for_org.sql` | Aligns tenant columns and defines the two-argument seed function |
| `migrations/0007_owner_org_provisioning.sql` | Two-argument seed function on `org_id`; owner company id is `ORG_ID` |
| `scripts/seed.ts` | Provisions the owner `ORG_ID`; prints only `ORG_ID` and row counts |
| `docs/relational-concepts.md` | Tables, rows, keys and relationships explained |
| `NOTES.md` | This page |

---

## Reflection

- What I learned in this step: that normalization is about where a fact lives, not about tidiness. Seeing Acme Corp with two different cities in `flat_sales` made it click — the data wasn't wrong, it was copied into too many places.
- What was hard, and how I got past it: the order and order_item split. Copying 31 orders over without losing or duplicating a single line was fiddly, so I stopped trusting the totals and counted rows per table against `flat_sales` until the numbers lined up.
- What I will learn next on my own: row-level security on Neon. Right now every query has to remember to filter on `org_id`; I want the database itself to refuse rows from another company.
