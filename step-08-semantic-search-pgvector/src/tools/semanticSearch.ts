/**
 * Semantic search tools for the Stockroom sales server.
 * Uses pgvector with bge-m3 embeddings (1,024 dimensions) via Workers AI.
 * All tools are tenant-scoped: they only return data for the caller's company.
 * Search tools cite the document/line and abstain below a similarity threshold.
 */

import { z } from 'zod';
import type { QueryExecutor } from '../db/query';
import { getEmbedder, getEmbedderMany } from '../embeddings';
import { EMBEDDING_DIMENSIONS } from '../embeddings';

/** Similarity threshold for semantic search — below this, we abstain. */
const SIMILARITY_THRESHOLD = 0.72;

/** Maximum results to return per search. */
const MAX_SEARCH_RESULTS = 10;

/** Input schema for search_policy_passages */
export const searchPolicyPassagesSchema = z.object({
  query: z.string().min(1).max(500).describe('The search query text'),
  limit: z.number().int().positive().max(MAX_SEARCH_RESULTS).default(5).optional(),
  documentId: z.string().max(100).optional().describe('Optional document ID to restrict search to'),
});

export type SearchPolicyPassagesInput = z.infer<typeof searchPolicyPassagesSchema>;

/** Output type for a single passage hit */
export interface PolicyPassageHit {
  documentId: string;
  line: number;
  content: string;
  similarity: number; // cosine similarity, 0-1
}

/** Input schema for search_products_by_description */
export const searchProductsByDescriptionSchema = z.object({
  query: z.string().min(1).max(500).describe('The search query text'),
  limit: z.number().int().positive().max(MAX_SEARCH_RESULTS).default(5).optional(),
  category: z.string().max(50).optional().describe('Optional category filter'),
});

export type SearchProductsByDescriptionInput = z.infer<typeof searchProductsByDescriptionSchema>;

/** Output type for a single product hit */
export interface ProductDescriptionHit {
  productId: string;
  sku: string;
  name: string;
  category: string | null;
  price: number;
  description: string;
  similarity: number; // cosine similarity, 0-1
}

/** Input schema for generate_embeddings */
export const generateEmbeddingsSchema = z.object({
  type: z.enum(['policy_documents', 'products']).describe('Which data to embed'),
  documentId: z.string().max(100).optional().describe('Specific document ID (for policy_documents)'),
  productIds: z.array(z.string().regex(/^\d+$/)).optional().describe('Specific product IDs (for products)'),
});

export type GenerateEmbeddingsInput = z.infer<typeof generateEmbeddingsSchema>;

/** Result of embedding generation */
export interface EmbeddingGenerationResult {
  type: 'policy_documents' | 'products';
  processed: number;
  failed: number;
  errors: string[];
}

/**
 * Searches policy passages using semantic similarity.
 * Returns passages above the similarity threshold with citation (documentId, line).
 * Abstains (returns empty) if no passages meet the threshold.
 */
export async function searchPolicyPassages(
  sql: QueryExecutor,
  orgId: string,
  input: SearchPolicyPassagesInput
): Promise<{ hits: PolicyPassageHit[]; query: string; threshold: number }> {
  const { query: queryText, limit = 5, documentId } = input;

  // Generate embedding for the query
  const embedder = await getEmbedder();
  const queryEmbedding = await embedder(queryText);

  // Convert to pgvector format: '[x1,x2,x3,...]'
  const embeddingLiteral = `[${queryEmbedding.join(',')}]`;

  // Build the query with optional document filter
  const conditions = ['org_id = $1', 'embedding <=> $2::vector > $3'];
  const params: unknown[] = [orgId, embeddingLiteral, SIMILARITY_THRESHOLD];
  let paramIndex = 4;

  if (documentId) {
    conditions.push(`document_id = $${paramIndex}`);
    params.push(documentId);
    paramIndex++;
  }

  params.push(limit);

  const searchQuery = `
    SELECT document_id, line, content, (embedding <=> $2::vector) AS distance
    FROM public.policy_passages
    WHERE ${conditions.join(' AND ')}
    ORDER BY distance ASC
    LIMIT $${paramIndex}
  `;

  const results = await sql(searchQuery, params);

  const hits: PolicyPassageHit[] = results.map((row) => ({
    documentId: row.document_id as string,
    line: Number(row.line),
    content: row.content as string,
    similarity: 1 - Number(row.distance), // Convert distance to similarity
  }));

  return { hits, query: queryText, threshold: SIMILARITY_THRESHOLD };
}

/**
 * Searches product descriptions using semantic similarity.
 * Returns products above the similarity threshold with full product details.
 * Abstains (returns empty) if no products meet the threshold.
 */
export async function searchProductsByDescription(
  sql: QueryExecutor,
  orgId: string,
  input: SearchProductsByDescriptionInput
): Promise<{ hits: ProductDescriptionHit[]; query: string; threshold: number }> {
  const { query: queryText, limit = 5, category } = input;

  // Generate embedding for the query
  const embedder = await getEmbedder();
  const queryEmbedding = await embedder(queryText);

  const embeddingLiteral = `[${queryEmbedding.join(',')}]`;

  const conditions = [
    'org_id = $1',
    'description_embedding IS NOT NULL',
    'description_embedding <=> $2::vector > $3',
  ];
  const params: unknown[] = [orgId, embeddingLiteral, SIMILARITY_THRESHOLD];
  let paramIndex = 4;

  if (category) {
    conditions.push(`category = $${paramIndex}`);
    params.push(category);
    paramIndex++;
  }

  params.push(limit);

  const searchQuery = `
    SELECT id, sku, name, category, unit_price AS price, description, (description_embedding <=> $2::vector) AS distance
    FROM public.product
    WHERE ${conditions.join(' AND ')}
    ORDER BY distance ASC
    LIMIT $${paramIndex}
  `;

  const results = await sql(searchQuery, params);

  const hits: ProductDescriptionHit[] = results.map((row) => ({
    productId: row.id as string,
    sku: row.sku as string,
    name: row.name as string,
    category: row.category as string | null,
    price: Number(row.price),
    description: row.description as string,
    similarity: 1 - Number(row.distance), // Convert distance to similarity
  }));

  return { hits, query: queryText, threshold: SIMILARITY_THRESHOLD };
}

/**
 * Generates embeddings for policy documents or product descriptions.
 * Uses Workers AI bge-m3 model (or test embedder in CI).
 * Returns a summary of processed/failed items.
 */
export async function generateEmbeddings(
  runInTransaction: (callback: (client: { query: QueryExecutor }) => Promise<void>) => Promise<void>,
  orgId: string,
  input: GenerateEmbeddingsInput
): Promise<EmbeddingGenerationResult> {
  const { type, documentId, productIds } = input;
  const embedderMany = await getEmbedderMany();

  let processed = 0;
  let failed = 0;
  const errors: string[] = [];

  if (type === 'policy_documents') {
    // Fetch passages needing embeddings
    let fetchQuery = `
      SELECT document_id, line, content
      FROM public.policy_passages
      WHERE org_id = $1 AND embedding IS NULL
    `;
    const fetchParams: unknown[] = [orgId];

    if (documentId) {
      fetchQuery += ' AND document_id = $2';
      fetchParams.push(documentId);
    }

    fetchQuery += ' ORDER BY document_id, line';

    const passages = await runInTransaction(async (client) => {
      const rows = await client.query(fetchQuery, fetchParams);
      return rows.rows;
    });

    if (passages.length === 0) {
      return { type, processed: 0, failed: 0, errors: ['No passages found needing embeddings'] };
    }

    // Process in batches
    const batchSize = 10;
    for (let i = 0; i < passages.length; i += batchSize) {
      const batch = passages.slice(i, i + batchSize);
      const texts = batch.map((p) => p.content as string);

      try {
        const vectors = await embedderMany(texts);

        // Update each passage
        for (let j = 0; j < batch.length; j++) {
          const passage = batch[j];
          const vector = vectors[j];
          const embeddingLiteral = `[${vector.join(',')}]`;

          await runInTransaction(async (client) => {
            await client.query<void>(
              `UPDATE public.policy_passages
               SET embedding = $1::vector
               WHERE org_id = $2 AND document_id = $3 AND line = $4`,
              [embeddingLiteral, orgId, passage.document_id, passage.line],
            );
          });

          processed++;
        }
      } catch (error) {
        failed += batch.length;
        errors.push(`Batch ${Math.floor(i / batchSize) + 1}: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }
    }
  } else if (type === 'products') {
    // Fetch products needing description embeddings
    let fetchQuery = `
      SELECT id, sku, name, description
      FROM public.product
      WHERE org_id = $1 AND description IS NOT NULL AND description_embedding IS NULL
    `;
    const fetchParams: unknown[] = [orgId];

    if (productIds && productIds.length > 0) {
      fetchQuery += ` AND id = ANY($2::bigint[])`;
      fetchParams.push(productIds);
    }

    fetchQuery += ' ORDER BY id';

    const products = await runInTransaction(async (client) => {
      const rows = await client.query(fetchQuery, fetchParams);
      return rows.rows;
    });

    if (products.length === 0) {
      return { type, processed: 0, failed: 0, errors: ['No products found needing embeddings'] };
    }

    // Process in batches
    const batchSize = 10;
    for (let i = 0; i < products.length; i += batchSize) {
      const batch = products.slice(i, i + batchSize);
      const texts = batch.map((p) => p.description as string);

      try {
        const vectors = await embedderMany(texts);

        // Update each product
        for (let j = 0; j < batch.length; j++) {
          const product = batch[j];
          const vector = vectors[j];
          const embeddingLiteral = `[${vector.join(',')}]`;

          await runInTransaction(async (client) => {
            await client.query<void>(
              `UPDATE public.product
               SET description_embedding = $1::vector
               WHERE org_id = $2 AND id = $3::bigint`,
              [embeddingLiteral, orgId, product.id],
            );
          });

          processed++;
        }
      } catch (error) {
        failed += batch.length;
        errors.push(`Batch ${Math.floor(i / batchSize) + 1}: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }
    }
  }

  return { type, processed, failed, errors };
}

/**
 * Retrieval evaluation question.
 * Used to measure semantic search quality in CI.
 */
export interface RetrievalQuestion {
  id: string;
  query: string;
  expectedDocumentIds?: string[]; // For policy passages
  expectedProductSkus?: string[]; // For products
  expectedCategories?: string[]; // For category-filtered product searches
  minRecallAtK: number; // e.g., 0.8 means at least 80% of expected results in top-K
  k: number;
}

/**
 * Retrieval question set for policy passages.
 * These questions test that the search finds the right policy passages.
 */
export const POLICY_RETRIEVAL_QUESTIONS: RetrievalQuestion[] = [
  {
    id: 'discount_policy',
    query: 'What is the discount policy for bulk orders?',
    expectedDocumentIds: ['discounts'],
    minRecallAtK: 0.8,
    k: 3,
  },
  {
    id: 'return_window',
    query: 'How many days do I have to return a product?',
    expectedDocumentIds: ['returns'],
    minRecallAtK: 0.8,
    k: 3,
  },
  {
    id: 'shipping_rates',
    query: 'What are the shipping rates for international orders?',
    expectedDocumentIds: ['shipping'],
    minRecallAtK: 0.8,
    k: 3,
  },
  {
    id: 'warranty_terms',
    query: 'What does the warranty cover for industrial equipment?',
    expectedDocumentIds: ['warranty'],
    minRecallAtK: 0.8,
    k: 3,
  },
  {
    id: 'payment_terms',
    query: 'What are the payment terms for net 30 accounts?',
    expectedDocumentIds: ['payment-terms'],
    minRecallAtK: 0.8,
    k: 3,
  },
];

/**
 * Retrieval question set for product descriptions.
 * These questions test that the search finds the right products.
 */
export const PRODUCT_RETRIEVAL_QUESTIONS: RetrievalQuestion[] = [
  {
    id: 'warehouse_shelving',
    query: 'Steel shelving for warehouse storage',
    expectedProductSkus: ['SHLF-001'],
    minRecallAtK: 1.0,
    k: 3,
  },
  {
    id: 'plastic_bins',
    query: 'Plastic bins for organizing small parts',
    expectedProductSkus: ['BIN-002'],
    minRecallAtK: 1.0,
    k: 3,
  },
  {
    id: 'pallet_rack',
    query: 'Adjustable pallet rack beams',
    expectedProductSkus: ['RACK-003'],
    minRecallAtK: 1.0,
    k: 3,
  },
  {
    id: 'cold_storage',
    query: 'Cold storage shelving for vaccines',
    expectedProductSkus: ['COLD-007'],
    minRecallAtK: 1.0,
    k: 3,
  },
  {
    id: 'freezer_boxes',
    query: 'Temperature monitored freezer boxes for pharmaceuticals',
    expectedProductSkus: ['FREEZE-008'],
    minRecallAtK: 1.0,
    k: 3,
  },
  {
    id: 'cold_chain_shipping',
    query: 'Insulated shipping containers for cold chain',
    expectedProductSkus: ['SHIP-009'],
    minRecallAtK: 1.0,
    k: 3,
  },
  {
    id: 'dry_ice',
    query: 'Dry ice packs for ultra low temperature',
    expectedProductSkus: ['ICE-010'],
    minRecallAtK: 1.0,
    k: 3,
  },
  {
    id: 'label_printer',
    query: 'Industrial label printer for barcodes',
    expectedProductSkus: ['LBL-005'],
    minRecallAtK: 1.0,
    k: 3,
  },
  {
    id: 'magnetic_holders',
    query: 'Magnetic label holders for metal shelving',
    expectedProductSkus: ['MAG-006'],
    minRecallAtK: 1.0,
    k: 3,
  },
  {
    id: 'wire_decking',
    query: 'Forklift safe wire mesh decking',
    expectedProductSkus: ['DECK-004'],
    minRecallAtK: 1.0,
    k: 3,
  },
];

/**
 * Evaluates retrieval quality against the question sets.
 * Returns pass/fail and detailed metrics.
 */
export async function evaluateRetrieval(
  sql: QueryExecutor,
  orgId: string
): Promise<{
  policy: { passed: boolean; results: Array<{ question: string; recall: number; hits: number; passed: boolean }> };
  products: { passed: boolean; results: Array<{ question: string; recall: number; hits: number; passed: boolean }> };
  overallPassed: boolean;
}> {
  // Evaluate policy passages
  const policyResults = [];
  let policyPassed = true;

  for (const q of POLICY_RETRIEVAL_QUESTIONS) {
    const result = await searchPolicyPassages(sql, orgId, { query: q.query, limit: q.k });
    const foundDocIds = new Set(result.hits.map((h) => h.documentId));
    const expectedFound = q.expectedDocumentIds?.filter((id) => foundDocIds.has(id)).length ?? 0;
    const expectedTotal = q.expectedDocumentIds?.length ?? 0;
    const recall = expectedTotal > 0 ? expectedFound / expectedTotal : 1;
    const passed = recall >= q.minRecallAtK;

    policyResults.push({
      question: q.id,
      recall,
      hits: result.hits.length,
      passed,
    });

    if (!passed) policyPassed = false;
  }

  // Evaluate products
  const productResults = [];
  let productPassed = true;

  for (const q of PRODUCT_RETRIEVAL_QUESTIONS) {
    const result = await searchProductsByDescription(sql, orgId, { query: q.query, limit: q.k });
    const foundSkus = new Set(result.hits.map((h) => h.sku));
    const expectedFound = q.expectedProductSkus?.filter((sku) => foundSkus.has(sku)).length ?? 0;
    const expectedTotal = q.expectedProductSkus?.length ?? 0;
    const recall = expectedTotal > 0 ? expectedFound / expectedTotal : 1;
    const passed = recall >= q.minRecallAtK;

    productResults.push({
      question: q.id,
      recall,
      hits: result.hits.length,
      passed,
    });

    if (!passed) productPassed = false;
  }

  return {
    policy: { passed: policyPassed, results: policyResults },
    products: { passed: productPassed, results: productResults },
    overallPassed: policyPassed && productPassed,
  };
}