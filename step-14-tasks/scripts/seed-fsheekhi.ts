import { Pool } from 'pg';
import dotenv from 'dotenv';

dotenv.config({ path: '.dev.vars' });

// The Worker reaches Neon through Hyperdrive, so seed through the same
// connection string. When the Hyperdrive binding is not configured (for
// example a bare local run), fall back to DATABASE_URL.
const databaseUrl =
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ||
  process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('No Hyperdrive connection string and no DATABASE_URL set');
  process.exit(1);
}

const pool = new Pool({ connectionString: databaseUrl });

const companyId = 'company-kAWVO2RMCIxqdtEbcg1HqVItzBuSKVgh';
const userId = 'kAWVO2RMCIxqdtEbcg1HqVItzBuSKVgh';

type CustomerSpec = {
  name: string;
  email: string;
  phone: string;
  address: Record<string, string>;
  tier: 'standard' | 'premium' | 'enterprise';
};

type ProductSpec = {
  sku: string;
  name: string;
  description: string;
  unitPrice: string;
  costPrice: string;
  category: string;
};

type OrderSpec = {
  customerEmail: string;
  total: string;
  items: { sku: string; quantity: number; unitPrice: string }[];
  daysAgo: number;
};

const customers: CustomerSpec[] = [
  {
    name: 'Acme Corp',
    email: 'contact@acme.example',
    phone: '555-0100',
    address: { street: '123 Main St', city: 'Karachi', country: 'PK' },
    tier: 'enterprise',
  },
  {
    name: 'Globex Inc',
    email: 'support@globex.example',
    phone: '555-0200',
    address: { street: '456 Market St', city: 'Lahore', country: 'PK' },
    tier: 'standard',
  },
];

const products: ProductSpec[] = [
  {
    sku: 'PROD-001',
    name: 'Widget Alpha',
    description: 'High-performance widget',
    unitPrice: '150.00',
    costPrice: '90.00',
    category: 'Widgets',
  },
  {
    sku: 'PROD-002',
    name: 'Gadget Beta',
    description: 'Advanced portable gadget',
    unitPrice: '250.00',
    costPrice: '150.00',
    category: 'Gadgets',
  },
];

const orders: OrderSpec[] = [
  { customerEmail: 'contact@acme.example', total: '300.00', daysAgo: 3, items: [{ sku: 'PROD-001', quantity: 2, unitPrice: '150.00' }] },
  { customerEmail: 'support@globex.example', total: '500.00', daysAgo: 2, items: [{ sku: 'PROD-002', quantity: 2, unitPrice: '250.00' }] },
  {
    customerEmail: 'contact@acme.example',
    total: '400.00',
    daysAgo: 1,
    items: [
      { sku: 'PROD-001', quantity: 1, unitPrice: '150.00' },
      { sku: 'PROD-002', quantity: 1, unitPrice: '250.00' },
    ],
  },
];

// The seed only adds what is missing, so running it twice does not duplicate
// customers, products, orders or line items. Natural keys (email, sku, and
// customer + total for an order) identify a row; the surrogate ids never matter.
async function ensureCustomer(client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: { id: string }[] }> }, spec: CustomerSpec): Promise<string> {
  const existing = await client.query(
    `SELECT id FROM public.customer WHERE org_id = $1 AND email = $2`,
    [companyId, spec.email]
  );
  if (existing.rows[0]) return existing.rows[0].id;

  const inserted = await client.query<{ id: string }>(
    `INSERT INTO public.customer (org_id, name, email, phone, address, tier)
     VALUES ($1, $2, $3, $4, jsonb_build_object($5, $6, $7, $8, $9, $10), $11)
     RETURNING id`,
    [
      companyId,
      spec.name,
      spec.email,
      spec.phone,
      'street',
      spec.address.street,
      'city',
      spec.address.city,
      'country',
      spec.address.country,
      spec.tier,
    ]
  );
  return inserted.rows[0].id;
}

async function ensureProduct(client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: { id: string }[] }> }, spec: ProductSpec): Promise<string> {
  // UNIQUE (org_id, sku) makes this safe to re-run.
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO public.product (org_id, sku, name, description, unit_price, cost_price, category, is_active)
     VALUES ($1, $2, $3, $4, $5::numeric, $6::numeric, $7, true)
     ON CONFLICT (org_id, sku) DO NOTHING
     RETURNING id`,
    [companyId, spec.sku, spec.name, spec.description, spec.unitPrice, spec.costPrice, spec.category]
  );
  if (inserted.rows[0]) return inserted.rows[0].id;

  const existing = await client.query<{ id: string }>(
    `SELECT id FROM public.product WHERE org_id = $1 AND sku = $2`,
    [companyId, spec.sku]
  );
  if (!existing.rows[0]) throw new Error(`Product ${spec.sku} exists but its id was not readable`);
  return existing.rows[0].id;
}

async function ensureOrder(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: { id: string }[] }> },
  spec: OrderSpec,
  customerId: string,
  productIds: Map<string, string>
): Promise<string> {
  const existing = await client.query<{ id: string }>(
    `SELECT id FROM public."order"
     WHERE org_id = $1 AND customer_id = $2 AND status = 'confirmed' AND total_amount = $3::numeric
     LIMIT 1`,
    [companyId, customerId, spec.total]
  );
  if (existing.rows[0]) return existing.rows[0].id;

  const inserted = await client.query<{ id: string }>(
    `INSERT INTO public."order" (org_id, customer_id, user_id, status, total_amount, currency, ordered_at)
     VALUES ($1, $2, $3, 'confirmed', $4::numeric, 'USD', NOW() - ($5 || ' days')::interval)
     RETURNING id`,
    [companyId, customerId, userId, spec.total, String(spec.daysAgo)]
  );
  const orderId = inserted.rows[0].id;

  // Line items are what the order is made of. Add any that are missing so the
  // order header total and the items stay in step.
  for (const item of spec.items) {
    const productId = productIds.get(item.sku);
    if (!productId) throw new Error(`Order ${orderId} references unknown product ${item.sku}`);

    const present = await client.query(
      `SELECT 1 FROM public.order_item
       WHERE org_id = $1 AND order_id = $2 AND product_id = $3 AND quantity = $4 AND unit_price = $5::numeric`,
      [companyId, orderId, productId, item.quantity, item.unitPrice]
    );
    if (present.rows[0]) continue;

    await client.query(
      `INSERT INTO public.order_item (org_id, order_id, product_id, quantity, unit_price)
       VALUES ($1, $2, $3, $4, $5::numeric)`,
      [companyId, orderId, productId, item.quantity, item.unitPrice]
    );
  }

  return orderId;
}

async function seedDirectly() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Tenant context for RLS
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [companyId]);

    // Ensure company row exists
    await client.query(
      `INSERT INTO public.company (id, name, slug)
       VALUES ($1, $2, $1)
       ON CONFLICT (id) DO NOTHING`,
      [companyId, "fsheekhi's company"]
    );

    // Ensure the app user
    await client.query(
      `INSERT INTO public.app_user (id, org_id, email, name, role)
       VALUES ($1, $2, $3, 'sara', 'admin')
       ON CONFLICT (org_id, id) DO NOTHING`,
      [userId, companyId, 'fsheekhi@abcgmail.com']
    );

    const customerIds = new Map<string, string>();
    for (const spec of customers) {
      customerIds.set(spec.email, await ensureCustomer(client, spec));
    }

    const productIds = new Map<string, string>();
    for (const spec of products) {
      productIds.set(spec.sku, await ensureProduct(client, spec));
    }

    for (const spec of orders) {
      const customerId = customerIds.get(spec.customerEmail);
      if (!customerId) throw new Error(`Order references unknown customer ${spec.customerEmail}`);
      await ensureOrder(client, spec, customerId, productIds);
    }

    await client.query('COMMIT');

    // Assert the shape the step documents, rather than trusting the inserts.
    const counts = await client.query(
      `SELECT
        (SELECT COUNT(*)::int FROM public.customer WHERE org_id = $1) AS customers,
        (SELECT COUNT(*)::int FROM public.product WHERE org_id = $1) AS products,
        (SELECT COUNT(*)::int FROM public."order" WHERE org_id = $1 AND status = 'confirmed') AS confirmed_orders,
        (SELECT COUNT(*)::int FROM public.order_item WHERE org_id = $1) AS order_items`,
      [companyId]
    );
    const row = counts.rows[0];
    if (row.customers !== 2 || row.products !== 2 || row.confirmed_orders !== 3 || row.order_items !== 4) {
      throw new Error(`Seeded counts are not the expected shape: ${JSON.stringify(row)}`);
    }

    console.log('Seeded fsheekhi company with 2 customers, 2 products, and 3 confirmed orders (skipping anything already present).');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

seedDirectly().catch((err) => {
  console.error('Seeding failed:', err);
  process.exit(1);
});