import { Pool } from 'pg';
import dotenv from 'dotenv';
dotenv.config({ path: '.dev.vars' });

const databaseUrl = process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE || process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('No database URL');
  process.exit(1);
}

const pool = new Pool({ connectionString: databaseUrl });
const companyId = 'company-zbU79dOIORuo959pllXVjgObYUtKNNv9';
// Need a userId for this user. I don't have it, but usually the user ID is linked to the session.
// I will try to use the company ID as a placeholder or fetch it if possible. 
// For now, let's just seed assuming a generic admin user for that company.
const userId = 'user-placeholder'; 

async function seed() {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [companyId]);
        
        await client.query(
            `INSERT INTO public.company (id, name, slug) VALUES ($1, 'User Company', $1) ON CONFLICT (id) DO NOTHING`,
            [companyId]
        );
        
        // Ensure some products
        await client.query(
            `INSERT INTO public.product (org_id, sku, name, description, unit_price, cost_price, category, is_active)
             VALUES ($1, 'PROD-001', 'Widget Alpha', 'High-performance widget', 150.00, 90.00, 'Widgets', true)
             ON CONFLICT (org_id, sku) DO NOTHING`,
            [companyId]
        );
        
        console.log('Seeded for company', companyId);
        await client.query('COMMIT');
    } catch (e) {
        await client.query('ROLLBACK');
        throw e;
    } finally {
        client.release();
        await pool.end();
    }
}
seed().catch(console.error);
