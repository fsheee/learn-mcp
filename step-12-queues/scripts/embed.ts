#!/usr/bin/env tsx
import dotenv from "dotenv";
import { Pool, type PoolClient } from "pg";
import { fileURLToPath } from "node:url";
import { salesPolicyDocuments } from "../src/policyData";
import { safeMigrationErrorMessage } from "./migrateLib";
import { embedTexts } from "./workersAi";

dotenv.config({
  path: fileURLToPath(new URL("../.dev.vars", import.meta.url)),
  override: true,
});

interface ProductForEmbedding {
  id: string;
  sku: string;
  name: string;
  category: string | null;
  description: string;
}

async function inTenantTransaction<T>(
  pool: Pool,
  orgId: string,
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let transactionStarted = false;
  try {
    await client.query("BEGIN");
    transactionStarted = true;
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      orgId,
    ]);
    const result = await run(client);
    await client.query("COMMIT");
    transactionStarted = false;
    return result;
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch {
        throw new AggregateError(
          [error],
          "The embedding transaction failed and could not be rolled back.",
        );
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

function requiredText(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`The database returned an invalid product ${key}.`);
  }
  return value;
}

function optionalText(row: Record<string, unknown>, key: string): string | null {
  const value = row[key];
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new Error(`The database returned an invalid product ${key}.`);
  }
  return value;
}

async function readProducts(
  pool: Pool,
  orgId: string,
): Promise<ProductForEmbedding[]> {
  return inTenantTransaction(pool, orgId, async (client) => {
    const result = await client.query<Record<string, unknown>>(
      `SELECT
         id::text AS id,
         sku,
         name,
         category,
         description
       FROM public.product
       WHERE org_id = $1
       ORDER BY id`,
      [orgId],
    );
    return result.rows.map((row) => {
      const sku = requiredText(row, "sku");
      const name = requiredText(row, "name");
      const category = optionalText(row, "category");
      const description =
        optionalText(row, "description")?.trim() ||
        `${name} (SKU ${sku})${category ? `, category ${category}` : ""}`;
      return {
        id: requiredText(row, "id"),
        sku,
        name,
        category,
        description,
      };
    });
  });
}

async function replacePolicyAndProductEmbeddings(
  pool: Pool,
  orgId: string,
  document: (typeof salesPolicyDocuments)[number],
  products: ProductForEmbedding[],
  vectors: number[][],
): Promise<void> {
  const policyVectors = vectors.slice(0, document.rules.length);
  const productVectors = vectors.slice(document.rules.length);
  if (
    policyVectors.length !== document.rules.length ||
    productVectors.length !== products.length
  ) {
    throw new Error("Workers AI returned an unexpected embedding count.");
  }

  await inTenantTransaction(pool, orgId, async (client) => {
    await client.query(
      `DELETE FROM public.policy_documents
       WHERE org_id = $1 AND path = $2`,
      [orgId, document.path],
    );
    const insertedDocument = await client.query<Record<string, unknown>>(
      `INSERT INTO public.policy_documents (org_id, title, path)
       VALUES ($1, $2, $3)
       RETURNING id::text AS id`,
      [orgId, document.title, document.path],
    );
    const docId = insertedDocument.rows[0]?.id;
    if (typeof docId !== "string") {
      throw new Error("The database did not return the policy document ID.");
    }

    for (const [index, rule] of document.rules.entries()) {
      const vector = policyVectors[index];
      if (!vector) {
        throw new Error("Workers AI returned a missing policy embedding.");
      }
      await client.query(
        `INSERT INTO public.policy_passages
           (doc_id, org_id, line, content, embedding)
         VALUES ($1::uuid, $2, $3, $4, $5::vector)`,
        [
          docId,
          orgId,
          rule.line,
          rule.text,
          `[${vector.join(",")}]`,
        ],
      );
    }

    for (const [index, product] of products.entries()) {
      const vector = productVectors[index];
      if (!vector) {
        throw new Error("Workers AI returned a missing product embedding.");
      }
      const updated = await client.query(
        `UPDATE public.product
         SET description = $1, description_embedding = $2::vector
         WHERE org_id = $3 AND id = $4::bigint`,
        [
          product.description,
          `[${vector.join(",")}]`,
          orgId,
          product.id,
        ],
      );
      if (updated.rowCount !== 1) {
        throw new Error("A product changed while its embedding was being stored.");
      }
    }
  });
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = process.env.WORKERS_AI_API_TOKEN;
  const companyIds = {
    companyA: process.env.COMPANY_A_ORG_ID,
    companyB: process.env.COMPANY_B_ORG_ID,
  };

  if (!databaseUrl || !accountId || !apiToken) {
    throw new Error(
      "Set DATABASE_URL, CLOUDFLARE_ACCOUNT_ID, and WORKERS_AI_API_TOKEN in this step's .dev.vars.",
    );
  }
  if (!/^[0-9a-f]{32}$/i.test(accountId)) {
    throw new Error("CLOUDFLARE_ACCOUNT_ID must be a 32-character account ID.");
  }
  if (
    !companyIds.companyA ||
    !companyIds.companyB ||
    companyIds.companyA === companyIds.companyB
  ) {
    throw new Error(
      "Set distinct COMPANY_A_ORG_ID and COMPANY_B_ORG_ID values in this step's .dev.vars.",
    );
  }

  const pool = new Pool({ connectionString: databaseUrl });
  try {
    for (const document of salesPolicyDocuments) {
      const orgId = companyIds[document.key];
      if (!orgId) {
        throw new Error(`Missing the configured company ID for ${document.key}.`);
      }
      const products = await readProducts(pool, orgId);
      const texts = [
        ...document.rules.map((rule) => `Rule ${rule.line}: ${rule.text}`),
        ...products.map((product) => product.description),
      ];
      const vectors = await embedTexts(texts, { accountId, apiToken });
      await replacePolicyAndProductEmbeddings(
        pool,
        orgId,
        document,
        products,
        vectors,
      );
      console.log(
        `Embedded ${document.rules.length} policy passages and ${products.length} products for ${document.key}.`,
      );
    }
  } finally {
    await pool.end();
  }
}

try {
  await main();
} catch (error) {
  console.error(
    "Embedding failed:",
    safeMigrationErrorMessage(error, [
      process.env.DATABASE_URL ?? "",
      process.env.WORKERS_AI_API_TOKEN ?? "",
    ]),
  );
  process.exitCode = 1;
}
