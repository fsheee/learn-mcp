import { z } from "zod";
import type { QueryExecutor } from "../db/query";

export const EMBEDDING_DIMENSIONS = 1024;
export const DEFAULT_SIMILARITY_THRESHOLD = 0.35;

const policyPassageSchema = z.object({
  document: z.string(),
  path: z.string(),
  line: z.number().int().positive(),
  content: z.string(),
  similarity: z.number().min(-1).max(1),
}).strict();

export const searchSalesPolicyInputSchema = z.object({
  question: z.string().trim().min(3).max(500),
}).strict();

export const searchSalesPolicyOutputSchema = z.object({
  passages: z.array(policyPassageSchema).max(3),
  abstained: z.boolean(),
  message: z.string(),
}).strict();

export const findProductsInputSchema = z.object({
  query: z.string().trim().min(2).max(200),
}).strict();

const productMatchSchema = z.object({
  id: z.string(),
  sku: z.string(),
  name: z.string(),
  category: z.string().nullable(),
  description: z.string(),
  price: z.number().nonnegative(),
  similarity: z.number().min(-1).max(1),
}).strict();

export const findProductsOutputSchema = z.object({
  products: z.array(productMatchSchema).max(3),
  abstained: z.boolean(),
  message: z.string(),
}).strict();

export type SearchSalesPolicyInput = z.infer<typeof searchSalesPolicyInputSchema>;
export type SearchSalesPolicyResult = z.infer<typeof searchSalesPolicyOutputSchema>;
export type FindProductsInput = z.infer<typeof findProductsInputSchema>;
export type FindProductsResult = z.infer<typeof findProductsOutputSchema>;

export async function embedWithWorkerBinding(
  ai: Ai,
  text: string,
): Promise<number[]> {
  const vectors = parseEmbeddingVectors(
    await ai.run("@cf/baai/bge-m3", { text: [text] }),
  );
  const vector = vectors[0];
  if (!vector) {
    throw new Error("The embedding service returned no vector for the text.");
  }
  return vector;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNumberVector(value: unknown): value is number[] {
  if (!Array.isArray(value) || value.length !== EMBEDDING_DIMENSIONS) {
    return false;
  }
  const components: unknown[] = value;
  return components.every(
    (component) => typeof component === "number" && Number.isFinite(component),
  );
}

export function parseEmbeddingVectors(result: unknown): number[][] {
  if (!isRecord(result) || !Array.isArray(result.data)) {
    throw new Error("The embedding service returned no vectors.");
  }

  const rawVectors: unknown[] = result.data;
  const vectors: number[][] = [];
  for (const vector of rawVectors) {
    if (!isNumberVector(vector)) {
      throw new Error(
        `The embedding service must return ${EMBEDDING_DIMENSIONS}-dimension vectors.`,
      );
    }
    vectors.push(vector);
  }
  return vectors;
}

export function serializeVector(vector: number[]): string {
  if (!isNumberVector(vector)) {
    throw new Error(
      `Expected a finite ${EMBEDDING_DIMENSIONS}-dimension embedding.`,
    );
  }
  return `[${vector.join(",")}]`;
}

export function similarityThreshold(value: string | undefined): number {
  if (value === undefined || value.trim() === "") {
    return DEFAULT_SIMILARITY_THRESHOLD;
  }
  const threshold = Number(value);
  if (!Number.isFinite(threshold) || threshold < -1 || threshold > 1) {
    throw new Error("RETRIEVAL_SIMILARITY_THRESHOLD must be between -1 and 1.");
  }
  return threshold;
}

function toSimilarity(value: unknown): number {
  const similarity = 1 - Number(value);
  if (!Number.isFinite(similarity)) {
    throw new Error("The database returned an invalid vector distance.");
  }
  return Math.max(-1, Math.min(1, similarity));
}

function requiredString(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  if (typeof value !== "string") {
    throw new Error(`The database returned an invalid ${key} value.`);
  }
  return value;
}

function abstentionMessage(): string {
  return "The available company data does not support an answer to this question.";
}

export async function searchPolicyByVector(
  sql: QueryExecutor,
  orgId: string,
  vector: number[],
  threshold = DEFAULT_SIMILARITY_THRESHOLD,
): Promise<SearchSalesPolicyResult> {
  const serializedVector = serializeVector(vector);
  const rows = await sql(
    `SELECT
       document.title AS document,
       document.path,
       passage.line,
       passage.content,
       passage.embedding <=> $1::vector AS distance
     FROM public.policy_passages AS passage
     JOIN public.policy_documents AS document
       ON document.id = passage.doc_id
      AND document.org_id = passage.org_id
     WHERE passage.org_id = $2
       AND document.path IS NOT NULL
     ORDER BY passage.embedding <=> $1::vector
     LIMIT 3`,
    [serializedVector, orgId],
  );

  const passages = rows
    .map((row) => ({
      document: requiredString(row, "document"),
      path: requiredString(row, "path"),
      line: Number(row.line),
      content: requiredString(row, "content"),
      similarity: toSimilarity(row.distance),
    }))
    .filter((passage) => passage.similarity >= threshold);
  const result = {
    passages,
    abstained: passages.length === 0,
    message: passages.length === 0 ? abstentionMessage() : "",
  };
  return searchSalesPolicyOutputSchema.parse(result);
}

export async function findProductsByVector(
  sql: QueryExecutor,
  orgId: string,
  vector: number[],
  threshold = DEFAULT_SIMILARITY_THRESHOLD,
): Promise<FindProductsResult> {
  const serializedVector = serializeVector(vector);
  const rows = await sql(
    `SELECT
       id::text AS id,
       sku,
       name,
       category,
       description,
       unit_price::float8 AS price,
       description_embedding <=> $1::vector AS distance
     FROM public.product
     WHERE org_id = $2
       AND description_embedding IS NOT NULL
       AND description IS NOT NULL
     ORDER BY description_embedding <=> $1::vector
     LIMIT 3`,
    [serializedVector, orgId],
  );

  const products = rows
    .map((row) => ({
      id: requiredString(row, "id"),
      sku: requiredString(row, "sku"),
      name: requiredString(row, "name"),
      category: typeof row.category === "string" ? row.category : null,
      description: requiredString(row, "description"),
      price: Number(row.price),
      similarity: toSimilarity(row.distance),
    }))
    .filter((product) => product.similarity >= threshold);
  const result = {
    products,
    abstained: products.length === 0,
    message: products.length === 0 ? abstentionMessage() : "",
  };
  return findProductsOutputSchema.parse(result);
}
