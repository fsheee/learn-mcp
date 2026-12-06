# Relational Database Concepts — Explained with Stockroom's Schema

This document explains tables, rows, primary keys, and foreign keys using the actual schema we created in Step 05. It is written for learners who are building the Stockroom sales server and want to understand the relational model behind their tools.

---

## What is a Table?

A **table** is a named collection of related data organized in rows and columns. Think of it like a spreadsheet, but with strict rules about what data can go in each column.

In our Stockroom schema, we have these tables:

| Table | Purpose |
|-------|---------|
| `company` | The tenant — each Stockroom customer (distributor/retailer) is a company |
| `app_user` | People who work at a company (sales reps, admins) |
| `customer` | The end customers that Stockroom's customers sell to |
| `product` | Items Stockroom's customers sell (widgets, gadgets, tools) |
| `order` | A purchase order from a customer |
| `order_item` | Individual line items within an order (the junction between order and product) |

Each table lives in the `public` schema (the default in Postgres).

```sql
-- You can see all tables with:
SELECT table_name FROM information_schema.tables WHERE table_schema = 'public';
```

---

## What is a Row?

A **row** (also called a **record** or **tuple**) is a single entry in a table. It represents one "thing" — one company, one customer, one order, etc.

### Example: A row in the `customer` table

```sql
SELECT * FROM customer WHERE id = 1;
```

```
 id | company_id | name           | email              | phone      | address                      | tier      | created_at
----+------------+----------------+--------------------+------------+------------------------------+-----------+--------------------------
  1 | org_demo   | Acme Corp      | orders@acme.com    | 555-0101   | {"city": "Boston", "state": "MA"} | premium   | 2025-01-15 10:00:00+00
```

This one row represents **one customer** (Acme Corp). Every column holds one attribute of that customer.

### Key rule: One row = one entity

- One row in `customer` = one customer
- One row in `product` = one product
- One row in `order` = one order (header only — line items are in `order_item`)
- One row in `order_item` = one line on an order (e.g., "10 × Widget Pro")

---

## What is a Primary Key?

A **primary key (PK)** is a column (or set of columns) that **uniquely identifies each row** in a table. No two rows can have the same primary key value.

### Our primary keys:

| Table | Primary Key | Type | Why this choice? |
|-------|-------------|------|------------------|
| `company` | `id` | `TEXT` | Matches Better Auth's organization ID (UUID string) |
| `app_user` | `id` | `TEXT` | Matches Better Auth's user ID |
| `customer` | `id` | `BIGSERIAL` | Auto-incrementing integer — simple, fast, plenty of range |
| `product` | `id` | `BIGSERIAL` | Same — surrogate key, stable even if SKU changes |
| `order` | `id` | `BIGSERIAL` | Surrogate key; order numbers like `ORD-001` are just display |
| `order_item` | `id` | `BIGSERIAL` | Each line gets its own ID |

### Why use surrogate keys (BIGSERIAL) instead of natural keys?

- **Stability**: A customer's email might change, but their `id` never does
- **Performance**: Integer joins are faster than string joins
- **Simplicity**: Foreign keys just reference `id` — no composite keys needed

### The PRIMARY KEY constraint enforces:
1. **Uniqueness** — no duplicate values
2. **Not null** — every row must have a value
3. **One per table** — a table can have only one primary key

```sql
-- This is what the PRIMARY KEY constraint looks like in our schema:
CREATE TABLE customer (
  id BIGSERIAL PRIMARY KEY,  -- ← This is the PK
  company_id TEXT NOT NULL REFERENCES company(id),
  ...
);
```

---

## What is a Foreign Key?

A **foreign key (FK)** is a column (or columns) in one table that **references the primary key of another table**. It creates a **relationship** between the two tables.

### Our foreign keys:

| Child Table | FK Column | References | Relationship |
|-------------|-----------|------------|--------------|
| `app_user` | `company_id` | `company(id)` | User belongs to a company |
| `customer` | `company_id` | `company(id)` | Customer belongs to a company |
| `product` | `company_id` | `company(id)` | Product belongs to a company |
| `order` | `company_id` | `company(id)` | Order belongs to a company |
| `order` | `customer_id` | `customer(id)` | Order is placed by a customer |
| `order` | `user_id` | `app_user(id)` | Order is taken by a sales rep |
| `order_item` | `order_id` | `order(id)` | Line item belongs to an order |
| `order_item` | `product_id` | `product(id)` | Line item references a product |

### Visual: The relationship graph

```
company (1) ──────< (N) app_user
   │
   ├──< (N) customer
   │
   ├──< (N) product
   │
   └──< (N) order
              │
              ├── (N) order_item >── (1) product
              │
              └── (1) customer
              └── (1) app_user
```

- `(1)` = "one" side (the parent, referenced table)
- `(N)` = "many" side (the child, referencing table)
- `<` = foreign key points from child to parent

### The FOREIGN KEY constraint enforces:

1. **Referential integrity** — you cannot insert an `order` with a `customer_id` that doesn't exist in `customer`
2. **Cascade options** — what happens when the parent is deleted?
   - `ON DELETE CASCADE` (order_item → order): Deleting an order deletes its line items
   - `ON DELETE RESTRICT` (default): Cannot delete a company if it has customers/orders/products

```sql
-- Example from our schema:
CREATE TABLE "order" (
  id BIGSERIAL PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES company(id),
  customer_id BIGINT NOT NULL REFERENCES customer(id),
  user_id TEXT NOT NULL REFERENCES app_user(id),
  ...
);

CREATE TABLE order_item (
  id BIGSERIAL PRIMARY KEY,
  order_id BIGINT NOT NULL REFERENCES "order"(id) ON DELETE CASCADE,
  product_id BIGINT NOT NULL REFERENCES product(id),
  ...
);
```

---

## How These Concepts Work Together in Our Tools

When you call `list_orders`, the tool runs a query that **joins** tables using their foreign keys:

```sql
SELECT
  o.id,
  o.customer_id,
  c.name AS customer_name,      -- ← Joined via order.customer_id = customer.id
  o.status,
  o.order_date,
  o.sales_rep,
  COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS total_amount,
  COUNT(oi.id) AS item_count
FROM public."order" o
JOIN public.customer c ON c.id = o.customer_id    -- FK: order.customer_id → customer.id
LEFT JOIN public.order_item oi ON oi.order_id = o.id  -- FK: order_item.order_id → order.id
WHERE o.org_id = $1
GROUP BY o.id, o.customer_id, c.name, o.status, o.order_date, o.sales_rep
```

### What the JOINs do:

1. **`JOIN customer c ON c.id = o.customer_id`**
   - For each order, find the ONE customer row with matching `id`
   - This works because `customer_id` in `order` is a FK to `customer.id` (PK)

2. **`LEFT JOIN order_item oi ON oi.order_id = o.id`**
   - For each order, find ALL line items with matching `order_id`
   - This works because `order_id` in `order_item` is a FK to `order.id` (PK)
   - `LEFT` JOIN keeps orders that have zero items (shows NULL for item columns)

---

## Why This Matters for Multi-Tenancy

Every business table has a `company_id` column that references `company(id)`. This is how we enforce **tenant isolation**:

```sql
-- Every query adds this filter:
WHERE company_id = 'org_demo'  -- The caller's company from their auth token
```

Because `company_id` is a **foreign key to `company(id)`**, the database guarantees:
- You can never insert a customer for a company that doesn't exist
- You can never accidentally read another company's data (when combined with RLS in Step 6)

---

## Normalization: Why We Split Data Across Tables

Our schema is in **Third Normal Form (3NF)**. This means:

1. **1NF**: No repeating groups — each cell holds one value (no comma-separated lists like `extra_products` in the staging table)
2. **2NF**: No partial dependencies — every non-key column depends on the *whole* primary key
3. **3NF**: No transitive dependencies — non-key columns depend only on the primary key, not on other non-key columns

### The `compare_designs` tool demonstrates anomalies in the denormalized `staging.flat_sales`:

| Anomaly Type | In `flat_sales` (bad) | In Normalized Tables (good) |
|--------------|----------------------|----------------------------|
| **Update** | Acme Corp's city appears as both "New York" and "Boston" | City stored once in `customer` table |
| **Update** | Widget Pro price is 99.99 in some rows, 109.99 in others | Price stored once in `product` table |
| **Insert** | Can't add a product without an order | Insert into `product` anytime |
| **Delete** | Deleting last order for Acme Corp loses their contact info | Customer stays in `customer` table |
| **1NF violation** | `extra_products` = "TOOL-002,TOOL-003" | Each product gets its own `order_item` row |

---

## Quick Reference: Our Schema Diagram

```
┌─────────────┐       ┌─────────────┐
│   company   │       │  app_user   │
├─────────────┤       ├─────────────┤
│ PK id       │◄──────│ FK company_id│
│ name        │       │ PK id       │
│ slug        │       │ email       │
│ created_at  │       │ name        │
└─────────────┘       │ role        │
      │               └─────────────┘
      │
      ├───┬───────────────────────────┐
      │   │                           │
      ▼   ▼                           ▼
┌─────────────┐               ┌─────────────┐
│  customer   │               │  product    │
├─────────────┤               ├─────────────┤
│ PK id       │               │ PK id       │
│ FK company_i│               │ FK company_i│
│ name        │               │ sku         │
│ email       │               │ name        │
│ tier        │               │ unit_price  │
└─────────────┘               │ category    │
      │                       └─────────────┘
      │                                 │
      ▼                                 ▼
┌─────────────┐               ┌─────────────┐
│   order     │               │ order_item  │
├─────────────┤               ├─────────────┤
│ PK id       │               │ PK id       │
│ FK company_i│               │ FK order_id │──┐
│ FK customer_i│──────────────┘│ FK product_i│─┘
│ FK user_id  │               │ quantity    │
│ status      │               │ unit_price  │
│ total_amount│               │ line_total  │
└─────────────┘               └─────────────┘
```

---

## Try It Yourself

Use the MCP tools to explore:

1. **`describe_schema`** — See all tables, columns, FKs, indexes
2. **`list_tables`** — Just the table names
3. **`answer_business_question` with `monthly_revenue`** — See how JOINs aggregate data
4. **`compare_designs` with `top_products_by_units`** — See normalization anomalies side-by-side

```json
// In Claude Desktop or ChatGPT, call:
{
  "tool": "describe_schema",
  "arguments": {}
}
```

You'll get back the full schema with every foreign key relationship — the same relationships documented above, but live from your database.