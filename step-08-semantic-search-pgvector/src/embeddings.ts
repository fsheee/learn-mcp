/**
 * Embeddings helper for the Stockroom sales server.
 *
 * Uses Cloudflare Workers AI `@cf/baai/bge-m3` (1,024 dimensions) for production.
 * Uses a deterministic test embedder for unit tests and CI (selected by env var).
 */

import { env } from "cloudflare:workers";

/** The expected dimension for the bge-m3 model. */
export const EMBEDDING_DIMENSIONS = 1024;

/**
 * Embeds text using the Workers AI binding.
 * Fails loudly if the returned vector doesn't have the expected dimensions.
 */
export async function embed(text: string): Promise<number[]> {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error("Cannot embed empty text");
  }

  // Type assertion for Workers AI binding - the AI binding is provided
  // by Cloudflare's typegen but may need runtime type compatibility
  const ai = (globalThis as any).AI;
  const result = await ai.run("@cf/baai/bge-m3", {
    text: [trimmed],
  });

  const vector = result.data?.[0];
  if (!Array.isArray(vector)) {
    throw new Error("Workers AI did not return an embedding array");
  }

  if (vector.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Embedding dimension mismatch: expected ${EMBEDDING_DIMENSIONS}, got ${vector.length}`
    );
  }

  return vector;
}

/**
 * Embeds multiple texts in a single call for efficiency.
 * Returns an array of vectors, one per input text.
 */
export async function embedMany(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];

  const trimmed = texts.map((t) => t.trim());
  if (trimmed.some((t) => !t)) {
    throw new Error("Cannot embed empty text");
  }

  const result = await env.AI.run("@cf/baai/bge-m3", {
    text: trimmed,
  });

  const vectors = result.data;
  if (!Array.isArray(vectors) || vectors.length !== texts.length) {
    throw new Error("Workers AI did not return the expected number of embeddings");
  }

  for (let i = 0; i < vectors.length; i++) {
    const vector = vectors[i];
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Embedding ${i} dimension mismatch: expected ${EMBEDDING_DIMENSIONS}, got ${vector?.length ?? "invalid"}`
      );
    }
  }

  return vectors;
}

/**
 * Deterministic test embedder for unit tests and CI.
 *
 * Returns a pseudo-random but deterministic vector for each unique input text.
 * The same text always produces the same vector, so tests are repeatable
 * without network calls or Cloudflare credentials.
 *
 * NOT for production use — vectors from different models are not comparable.
 */
export function createTestEmbedder(): (text: string) => Promise<number[]> {
  const cache = new Map<string, number[]>();

  return async (text: string): Promise<number[]> => {
    const trimmed = text.trim();
    if (!trimmed) {
      throw new Error("Cannot embed empty text");
    }

    if (cache.has(trimmed)) {
      return cache.get(trimmed)!;
    }

    // Deterministic pseudo-random vector from a simple hash of the text
    let hash = 0;
    for (let i = 0; i < trimmed.length; i++) {
      hash = ((hash << 5) - hash + trimmed.charCodeAt(i)) | 0;
    }

    const vector = new Array<number>(EMBEDDING_DIMENSIONS);
    let seed = hash;
    for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
      // Simple LCG for deterministic pseudo-random values
      seed = (seed * 1664525 + 1013904223) >>> 0;
      // Normalize to [-1, 1] range, similar to real embeddings
      vector[i] = (seed / 0xffffffff) * 2 - 1;
    }

    // Normalize to unit length (cosine similarity works on unit vectors)
    const magnitude = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
    for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
      vector[i] /= magnitude || 1;
    }

    cache.set(trimmed, vector);
    return vector;
  };
}

/**
 * Test embedder for multiple texts at once.
 */
export function createTestEmbedderMany(): (texts: string[]) => Promise<number[][]> {
  const embedder = createTestEmbedder();
  return async (texts: string[]): Promise<number[][]> => {
    return Promise.all(texts.map((t) => embedder(t)));
  };
}

/**
 * Selects the embedder based on environment.
 *
 * - If `USE_TEST_EMBEDDER=1` is set, uses the deterministic test embedder.
 * - Otherwise uses the real Workers AI binding.
 *
 * The test config sets `remoteBindings: false` so CI runs without network.
 */
export async function getEmbedder(): Promise<(text: string) => Promise<number[]>> {
  if (process.env.USE_TEST_EMBEDDER === "1") {
    return createTestEmbedder();
  }
  return embed;
}

export async function getEmbedderMany(): Promise<(texts: string[]) => Promise<number[][]>> {
  if (process.env.USE_TEST_EMBEDDER === "1") {
    return createTestEmbedderMany();
  }
  return embedMany;
}