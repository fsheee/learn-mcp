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
| `category` | Product categories, extracted in 3NF so a category's facts live once |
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
 id | org_id     | name           | email              | phone      | address          | tier      | created_at
----+------------+----------------+--------------------+------------+------------------+-----------+--------------------------
  1 | org_demo   | Acme Corp      | orders@acme.com    | 555-0101   | {"city":"Boston"} | premium   | 2025-01-15 10:00:00+00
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
| `company` | `id` | `TEXT` | The tenant itself; its `id` is the organization id |
| `app_user` | `(org_id, id)` | `TEXT, TEXT` | The company is in every key (book lesson 19.7) |
| `customer` | `(org_id, id)` | `TEXT, BIGSERIAL` | Surrogate id, plus the company so rows cannot mix tenants |
| `category` | `(org_id, id)` | `TEXT, BIGSERIAL` | Same pattern |
| `product` | `(org_id, id)` | `TEXT, BIGSERIAL` | Same pattern; `UNIQUE (org_id, sku)` keeps SKUs unique per company |
| `order` | `(org_id, id)` | `TEXT, BIGSERIAL` | Same pattern; order numbers like `ORD-001` are just display |
| `order_item` | `(org_id, id)` | `TEXT, BIGSERIAL` | Each line gets its own id, scoped to the company |

### Why a surrogate id *and* the organization in the key?

A surrogate key (`BIGSERIAL`) alone would let a row be addressed without saying which company it belongs to. Putting `org_id` in the composite primary key, and in every foreign key, is what makes a cross-tenant reference impossible: a row physically cannot point at another organization's customer, product or order. The numeric `id` still gives a stable, fast join key; the company is simply part of the address.

### The PRIMARY KEY constraint enforces:
1. **Uniqueness** — no duplicate values
2. **Not null** — every row must have a value
3. **One per table** — a table can have only one primary key

```sql
-- This is what the PRIMARY KEY constraint looks like in our schema:
CREATE TABLE customer (
  id BIGSERIAL,                              -- surrogate id
  org_id TEXT NOT NULL REFERENCES company(id), -- the tenant
  ...
  PRIMARY KEY (org_id, id)                   -- the company is part of the key
);
```

---

## What is a Foreign Key?

A **foreign key (FK)** is a column (or columns) in one table that **references the primary key of another table**. It creates a **relationship** between the two tables.

### Our foreign keys:

| Child Table | FK Columns | References | Relationship |
|-------------|-----------|------------|--------------|
| `app_user` | `org_id` | `company(id)` | User belongs to a company |
| `customer` | `org_id` | `company(id)` | Customer belongs to a company |
| `category` | `org_id` | `company(id)` | Category belongs to a company |
| `product` | `org_id` | `company(id)` | Product belongs to a company |
| `product` | `(org_id, category_id)` | `category(org_id, id)` | Product has a category in the same company |
| `order` | `org_id` | `company(id)` | Order belongs to a company |
| `order` | `(org_id, customer_id)` | `customer(org_id, id)` | Order is placed by a same-company customer |
| `order` | `(org_id, user_id)` | `app_user(org_id, id)` | Order is taken by a same-company sales rep |
| `order_item` | `(org_id, order_id)` | `order(org_id, id)` | Line item belongs to a same-company order |
| `order_item` | `(org_id, product_id)` | `product(org_id, id)` | Line item references a same-company product |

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
  id BIGSERIAL,
  org_id TEXT NOT NULL REFERENCES company(id),
  customer_id BIGINT NOT NULL,
  user_id TEXT NOT NULL,
  ...
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customer(org_id, id),
  FOREIGN KEY (org_id, user_id) REFERENCES app_user(org_id, id)
);

CREATE TABLE order_item (
  id BIGSERIAL,
  org_id TEXT NOT NULL,
  order_id BIGINT NOT NULL,
  product_id BIGINT NOT NULL,
  ...
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, order_id) REFERENCES "order"(org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES product(org_id, id)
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
  o.ordered_at AS order_date,
  u.name AS sales_rep,          -- ← Joined via order.user_id = app_user.id
  COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS total_amount,
  COUNT(oi.id) AS item_count
FROM public."order" o
JOIN public.customer c ON c.org_id = o.org_id AND c.id = o.customer_id
JOIN public.app_user u ON u.org_id = o.org_id AND u.id = o.user_id
LEFT JOIN public.order_item oi ON oi.org_id = o.org_id AND oi.order_id = o.id
WHERE o.org_id = $1
GROUP BY o.org_id, o.id, o.customer_id, c.name, o.status, o.ordered_at, u.name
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

Every business table has an `org_id` column that references `company(id)`, and the company is part of every primary and foreign key. This is how we enforce **tenant isolation**:

```sql
-- Every query adds this filter, using the org id from the verified token:
WHERE org_id = 'org_demo'
```

Because `org_id` is a **foreign key to `company(id)`** and part of every composite key, the database guarantees:
- You can never insert a customer for a company that doesn't exist
- You can never point a row at another company's customer, product or order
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
│ PK id       │◄──────│ FK org_id   │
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
│ FK org_id   │               │ FK org_id   │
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
│ FK org_id   │               │ FK org_id   │
│ FK customer │──────────────┘│ FK order_id │──┐
│ FK user_id  │               │ FK product  │─┘
│ status      │               │ quantity    │
│ total_amount│               │ unit_price  │
└─────────────┘               └─────────────┘
```

Every business table's real primary key is `(org_id, id)`, and every foreign key includes `org_id` (for example `FOREIGN KEY (org_id, customer_id) REFERENCES customer(org_id, id)`). The diagram shows the id columns only, to stay readable.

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