import { z } from "zod";
import type { QueryExecutor } from "../db/query";

export const EMBEDDING_DIMENSIONS = 1024;
export const DEFAULT_SIMILARITY_THRESHOLD = 0.35;
const MAX_POLICY_DOCUMENT_LENGTH = 20_000;
const MAX_POLICY_PASSAGES = 100;
const MAX_POLICY_PASSAGE_LENGTH = 2_000;

export interface PolicyDocumentInput {
  title: string;
  path: string;
  content: string;
}

export interface PolicyPassageInput {
  line: number;
  content: string;
}

export class PolicyDocumentValidationError extends Error {
  readonly code = "invalid_policy_document";

  constructor(message: string) {
    super(message);
    this.name = "PolicyDocumentValidationError";
  }
}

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

export const addPolicyDocumentInputSchema = z.object({
  title: z.string().trim().min(1).max(120),
  path: z.string().trim().min(1).max(512)
    .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), "Path cannot contain control characters."),
  content: z.string().trim().min(1).max(MAX_POLICY_DOCUMENT_LENGTH)
    .describe("The document text. Put one policy rule on each non-empty line; up to 100 rules."),
}).strict();

export const addPolicyDocumentOutputSchema = z.object({
  title: z.string(),
  path: z.string(),
  passageCount: z.number().int().positive().max(MAX_POLICY_PASSAGES),
  replaced: z.boolean(),
}).strict();

export type SearchSalesPolicyInput = z.infer<typeof searchSalesPolicyInputSchema>;
export type SearchSalesPolicyResult = z.infer<typeof searchSalesPolicyOutputSchema>;
export type FindProductsInput = z.infer<typeof findProductsInputSchema>;
export type FindProductsResult = z.infer<typeof findProductsOutputSchema>;
export type AddPolicyDocumentInput = z.infer<typeof addPolicyDocumentInputSchema>;
export type AddPolicyDocumentResult = z.infer<typeof addPolicyDocumentOutputSchema>;

export async function embedWithWorkerBinding(
  ai: Ai,
  text: string,
): Promise<number[]> {
  const vectors = await embedManyWithWorkerBinding(ai, [text]);
  const vector = vectors[0];
  if (!vector) {
    throw new Error("The embedding service returned no vector for the text.");
  }
  return vector;
}

export async function embedManyWithWorkerBinding(
  ai: Ai,
  texts: string[],
): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let offset = 0; offset < texts.length; offset += 32) {
    const batch = texts.slice(offset, offset + 32);
    const batchVectors = parseEmbeddingVectors(
      await ai.run("@cf/baai/bge-m3", { text: batch }),
    );
    if (batchVectors.length !== batch.length) {
      throw new Error("The embedding service returned an unexpected number of vectors.");
    }
    vectors.push(...batchVectors);
  }
  return vectors;
}

export interface EmbedderEnvironment {
  AI: Ai;
  USE_TEST_EMBEDDER?: string;
}

function finiteHash(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * A deterministic stand-in for bge-m3, selected by `USE_TEST_EMBEDDER=true`.
 *
 * It hashes whole words and their three-character pieces into 1,024
 * dimensions, then normalises the result. Words that share a stem ("approve"
 * and "approval") therefore share dimensions, as do texts that share words.
 * That is enough to exercise the retrieval plumbing and to keep the question
 * set in CI: no network, no credentials, and the same text always gives the
 * same vector. It is a lexical stand-in, not a replacement for the real model.
 */
export function deterministicEmbedding(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];

  for (const word of words) {
    const features = [`w:${word}`];
    const padded = `#${word}#`;
    for (let index = 0; index + 3 <= padded.length; index++) {
      features.push(`t:${padded.slice(index, index + 3)}`);
    }
    for (const feature of features) {
      const hash = finiteHash(feature);
      vector[hash % EMBEDDING_DIMENSIONS] +=
        (hash & 0x80000000) === 0 ? 1 : -1;
    }
  }

  let squared = 0;
  for (const component of vector) squared += component * component;
  const norm = Math.sqrt(squared);
  if (norm === 0) {
    vector[0] = 1;
    return vector;
  }
  return vector.map((component) => component / norm);
}

function usesTestEmbedder(env: { USE_TEST_EMBEDDER?: string }): boolean {
  return env.USE_TEST_EMBEDDER === "true";
}

/** Embeds one text with the real model, or with the offline test embedder. */
export async function embedText(
  env: EmbedderEnvironment,
  text: string,
): Promise<number[]> {
  return usesTestEmbedder(env)
    ? deterministicEmbedding(text)
    : embedWithWorkerBinding(env.AI, text);
}

/** Embeds many texts with the real model, or with the offline test embedder. */
export async function embedTexts(
  env: EmbedderEnvironment,
  texts: string[],
): Promise<number[][]> {
  return usesTestEmbedder(env)
    ? texts.map(deterministicEmbedding)
    : embedManyWithWorkerBinding(env.AI, texts);
}

export function splitPolicyDocument(content: string): PolicyPassageInput[] {
  const passages = content
    .split(/\r?\n/)
    .map((line, index) => ({ line: index + 1, content: line.trim() }))
    .filter((passage) => passage.content.length > 0);

  if (passages.length === 0) {
    throw new PolicyDocumentValidationError("Add at least one non-empty policy rule.");
  }
  if (passages.length > MAX_POLICY_PASSAGES) {
    throw new PolicyDocumentValidationError(
      `A policy document may contain at most ${MAX_POLICY_PASSAGES} non-empty rules.`,
    );
  }
  if (passages.some((passage) => passage.content.length > MAX_POLICY_PASSAGE_LENGTH)) {
    throw new PolicyDocumentValidationError(
      `Each policy rule must be ${MAX_POLICY_PASSAGE_LENGTH} characters or fewer.`,
    );
  }
  return passages;
}

export async function replacePolicyDocument(
  sql: QueryExecutor,
  orgId: string,
  input: Pick<PolicyDocumentInput, "title" | "path">,
  passages: PolicyPassageInput[],
  vectors: number[][],
): Promise<AddPolicyDocumentResult> {
  if (!orgId) {
    throw new Error("Missing verified company context.");
  }
  if (passages.length === 0 || vectors.length !== passages.length) {
    throw new Error("The document passages and embeddings do not match.");
  }

  const serializedVectors = vectors.map(serializeVector);
  await sql(
    `DELETE FROM public.policy_documents
     WHERE org_id = $1 AND path = $2`,
    [orgId, input.path],
  );
  const inserted = await sql(
    `INSERT INTO public.policy_documents (org_id, title, path)
     VALUES ($1, $2, $3)
     RETURNING id::text AS id`,
    [orgId, input.title, input.path],
  );
  const documentId = inserted[0]?.id;
  if (typeof documentId !== "string") {
    throw new Error("The database did not return the policy document ID.");
  }

  for (const [index, passage] of passages.entries()) {
    const vector = serializedVectors[index];
    if (!vector) {
      throw new Error("The document is missing an embedding.");
    }
    await sql(
      `INSERT INTO public.policy_passages
         (doc_id, org_id, line, content, embedding)
       VALUES ($1::uuid, $2, $3, $4, $5::vector)`,
      [documentId, orgId, passage.line, passage.content, vector],
    );
  }

  return addPolicyDocumentOutputSchema.parse({
    title: input.title,
    path: input.path,
    passageCount: passages.length,
    replaced: true,
  });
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
