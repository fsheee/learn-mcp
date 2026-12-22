import { Pool } from 'pg';
import dotenv from 'dotenv';

dotenv.config({ path: '.dev.vars' });

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('DATABASE_URL is not set');
  process.exit(1);
}

const pool = new Pool({ connectionString: databaseUrl });

async function check() {
  const companyId = 'company-kAWVO2RMCIxqdtEbcg1HqVItzBuSKVgh';
  const client = await pool.connect();
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [companyId]);

    const customers = await client.query('SELECT * FROM customer WHERE org_id = $1', [companyId]);
    const products = await client.query('SELECT * FROM product WHERE org_id = $1', [companyId]);
    const orders = await client.query('SELECT * FROM "order" WHERE org_id = $1', [companyId]);
    const orderItems = await client.query('SELECT * FROM order_item WHERE org_id = $1', [companyId]);

    console.log('--- Current Data for fsheekhi company ---');
    console.log(`Company ID: ${companyId}`);
    console.log(`Customers (${customers.rows.length}):`, customers.rows);
    console.log(`Products (${products.rows.length}):`, products.rows);
    console.log(`Orders (${orders.rows.length}):`, orders.rows);
    console.log(`Order Items (${orderItems.rows.length}):`, orderItems.rows);
  } finally {
    client.release();
    await pool.end();
  }
}

check().catch((err) => {
  console.error(err);
  process.exit(1);
});
