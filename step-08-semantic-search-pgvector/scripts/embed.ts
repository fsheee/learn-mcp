#!/usr/bin/env tsx
/**
 * Embeds and loads sales policy documents for both companies.
 *
 * Usage (from the step folder):
 *   npx tsx scripts/embed.ts
 *
 * Reads the companies' policies from this file, splits them into one passage
 * per rule, embeds them through Workers AI, and stores them in Neon.
 *
 * The script requires WORKERS_AI_API_TOKEN in the environment (from a
 * git-ignored .dev.vars or shell). This is NOT CLOUDFLARE_API_TOKEN so it
 * doesn't conflict with Wrangler's deploy token.
 *
 * The company org_ids must exist in the database before running.
 */

import dotenv from "dotenv";
dotenv.config({ path: ".dev.vars" });

import { Pool } from "pg";
import { embedMany } from "../src/embeddings";
import { EMBEDDING_DIMENSIONS } from "../src/embeddings";

const WORKERS_AI_API_TOKEN = process.env.WORKERS_AI_API_TOKEN;
const DATABASE_URL = process.env.DATABASE_URL;
const ENTERPRISE_DATABASE_URL = process.env.ENTERPRISE_DATABASE_URL;

if (!WORKERS_AI_API_TOKEN) {
  console.error("ERROR: WORKERS_AI_API_TOKEN environment variable not set");
  console.error("Create an API token at https://dash.cloudflare.com/profile/api-tokens");
  console.error("Add it to .dev.vars as WORKERS_AI_API_TOKEN=your_token");
  process.exit(1);
}

if (!DATABASE_URL) {
  console.error("ERROR: DATABASE_URL environment variable not set");
  process.exit(1);
}

if (!ENTERPRISE_DATABASE_URL) {
  console.error("ERROR: ENTERPRISE_DATABASE_URL environment variable not set");
  process.exit(1);
}

// Patch the global fetch for Workers AI
const originalFetch = global.fetch;
global.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  if (typeof input === "string" && input.includes("api.cloudflare.com/client/v4/accounts/")) {
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${WORKERS_AI_API_TOKEN}`);
    return originalFetch(input, { ...init, headers });
  }
  return originalFetch(input, init);
};

// Company policies - each rule is one passage
const COMPANY_A_POLICIES = {
  orgId: "org_a",
  documents: {
    discounts: {
      title: "Discount Policy",
      passages: [
        "Rule 1: Maximum discount for any customer is 15%.",
        "Rule 2: New customers (first order) may receive up to 10% discount.",
        "Rule 3: Premium tier customers may receive up to 15% discount on orders over $5,000.",
        "Rule 4: Volume discount of 5% applies automatically on orders over 100 units of a single SKU.",
        "Rule 5: No discount may be combined with another discount or promotion.",
        "Rule 6: All discounts require manager approval and must be documented on the order.",
      ],
    },
    returns: {
      title: "Returns Policy",
      passages: [
        "Rule 1: Returns accepted within 30 days of delivery with original packaging.",
        "Rule 2: Opened items may be returned only if defective or damaged in transit.",
        "Rule 3: Restocking fee of 15% applies to non-defective returns of opened items.",
        "Rule 4: Custom or cut-to-size items are not returnable.",
        "Rule 5: Refunds issued to original payment method within 10 business days.",
        "Rule 6: Return shipping paid by customer unless the item was defective.",
      ],
    },
    credit: {
      title: "Credit Terms Policy",
      passages: [
        "Rule 1: Standard payment terms are Net 30 for all approved customers.",
        "Rule 2: New customers must pay COD for first three orders.",
        "Rule 3: Credit limit of $10,000 for standard tier, $25,000 for premium tier.",
        "Rule 4: Late payments incur 1.5% monthly interest after 30 days past due.",
        "Rule 5: Orders held if account is 60 days past due until balance is paid.",
        "Rule 6: Credit applications require trade references and take 5 business days.",
      ],
    },
  },
};

const COMPANY_B_POLICIES = {
  orgId: "org_b",
  documents: {
    discounts: {
      title: "Discount Policy",
      passages: [
        "Rule 1: Maximum discount for any customer is 20%.",
        "Rule 2: New customers (first order) may receive up to 15% discount.",
        "Rule 3: Enterprise tier customers may receive up to 20% discount on orders over $10,000.",
        "Rule 4: Volume discount of 10% applies automatically on orders over 50 units of a single SKU.",
        "Rule 5: Seasonal promotions may stack with volume discount up to 25% total.",
        "Rule 6: All discounts require director approval for orders over $25,000.",
      ],
    },
    returns: {
      title: "Returns Policy",
      passages: [
        "Rule 1: Returns accepted within 60 days of delivery with original packaging.",
        "Rule 2: Opened items may be returned for any reason within 30 days.",
        "Rule 3: No restocking fee for returns within 30 days; 10% after 30 days.",
        "Rule 4: Custom items returnable within 14 days if not yet manufactured.",
        "Rule 5: Refunds issued to original payment method within 5 business days.",
        "Rule 6: Return shipping paid by company for defective items; customer otherwise.",
      ],
    },
    credit: {
      title: "Credit Terms Policy",
      passages: [
        "Rule 1: Standard payment terms are Net 45 for all approved customers.",
        "Rule 2: New customers may request Net 15 for first order with deposit.",
        "Rule 3: Credit limit of $25,000 for standard tier, $100,000 for enterprise tier.",
        "Rule 4: Late payments incur 1% monthly interest after 45 days past due.",
        "Rule 5: Orders held if account is 90 days past due until balance is paid.",
        "Rule 6: Credit applications require financial statements and take 3 business days.",
      ],
    },
  },
};

async function embedAndLoadPolicies(pool: Pool, company: typeof COMPANY_A_POLICIES) {
  const { orgId, documents } = company;

  console.log(`\n📄 Processing policies for ${orgId}...`);

  for (const [docId, doc] of Object.entries(documents)) {
    console.log(`  📑 ${doc.title} (${doc.passages.length} passages)`);

    // Embed all passages at once
    const embeddings = await embedMany(doc.passages);
    console.log(`     Embedded ${embeddings.length} passages (${EMBEDDING_DIMENSIONS} dims each)`);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // Set tenant context
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

      // Upsert policy document
      await client.query(
        `INSERT INTO public.policy_documents (org_id, document_id, title, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (org_id, document_id)
         DO UPDATE SET title = $3, updated_at = NOW()`,
        [orgId, docId, doc.title],
      );

      // Delete existing passages for this document
      await client.query(
        `DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2`,
        [orgId, docId],
      );

      // Insert new passages with embeddings
      for (let i = 0; i < doc.passages.length; i++) {
        const line = i + 1;
        const content = doc.passages[i];
        const embedding = embeddings[i];

        await client.query(
          `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
           VALUES ($1, $2, $3, $4, $5)`,
          [orgId, docId, line, content, `[${embedding.join(",")}]`],
        );
      }

      await client.query("COMMIT");
      console.log(`     ✅ Loaded ${doc.passages.length} passages`);
    } catch (error) {
      await client.query("ROLLBACK");
      console.error(`     ❌ Failed:`, error);
      throw error;
    } finally {
      client.release();
    }
  }
}

async function updateProductEmbeddings(pool: Pool, orgId: string) {
  console.log(`\n🔄 Updating product description embeddings for ${orgId}...`);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

    const products = await client.query(
      `SELECT id, description FROM public.product WHERE org_id = $1 AND description IS NOT NULL`,
      [orgId],
    );

    if (products.rows.length === 0) {
      console.log(`     No products with descriptions found`);
      await client.query("COMMIT");
      return;
    }

    const descriptions = products.rows.map((r) => r.description as string);
    const embeddings = await embedMany(descriptions);
    console.log(`     Embedded ${embeddings.length} product descriptions`);

    for (let i = 0; i < products.rows.length; i++) {
      const product = products.rows[i];
      const embedding = embeddings[i];
      await client.query(
        `UPDATE public.product SET description_embedding = $1 WHERE org_id = $2 AND id = $3`,
        [`[${embedding.join(",")}]`, orgId, product.id],
      );
    }

    await client.query("COMMIT");
    console.log(`     ✅ Updated ${products.rows.length} product embeddings`);
  } catch (error) {
    await client.query("ROLLBACK");
    console.error(`     ❌ Failed:`, error);
    throw error;
  } finally {
    client.release();
  }
}

async function main() {
  console.log("🚀 Starting policy embedding and loading...");

  // Use the real embedder (not test embedder)
  process.env.USE_TEST_EMBEDDER = "0";

  // Process shared database
  console.log("\n📊 Connecting to shared database...");
  const sharedPool = new Pool({ connectionString: DATABASE_URL });

  try {
    await embedAndLoadPolicies(sharedPool, COMPANY_A_POLICIES);
    await embedAndLoadPolicies(sharedPool, COMPANY_B_POLICIES);
    await updateProductEmbeddings(sharedPool, "org_a");
    await updateProductEmbeddings(sharedPool, "org_b");
    await updateProductEmbeddings(sharedPool, "org_demo");
  } finally {
    await sharedPool.end();
  }

  // Process enterprise database (org_c)
  console.log("\n🏢 Connecting to enterprise database...");
  const enterprisePool = new Pool({ connectionString: ENTERPRISE_DATABASE_URL });

  try {
    // For enterprise, we need to check what companies exist
    const companies = await enterprisePool.query(
      `SELECT org_id FROM public.company WHERE org_id IN ('org_c', 'org_demo')`,
    );

    for (const row of companies.rows) {
      const orgId = row.org_id;
      if (orgId === "org_c") {
        // Use Company A policies for org_c as an example
        await embedAndLoadPolicies(enterprisePool, { ...COMPANY_A_POLICIES, orgId });
        await updateProductEmbeddings(enterprisePool, orgId);
      } else if (orgId === "org_demo") {
        await updateProductEmbeddings(enterprisePool, orgId);
      }
    }
  } finally {
    await enterprisePool.end();
  }

  console.log("\n🎉 All policies embedded and loaded successfully!");
}

main().catch((error) => {
  console.error("\n💥 Script failed:", error);
  process.exit(1);
});