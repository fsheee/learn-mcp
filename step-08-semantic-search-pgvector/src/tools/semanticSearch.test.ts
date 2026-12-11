import { describe, expect, it, vi } from "vitest";
import { embedTexts } from "../../scripts/workersAi";
import {
  EMBEDDING_DIMENSIONS,
  addPolicyDocumentInputSchema,
  deterministicEmbedding,
  embedText,
  findProductsByVector,
  findProductsInputSchema,
  parseEmbeddingVectors,
  PolicyDocumentValidationError,
  replacePolicyDocument,
  searchPolicyByVector,
  searchSalesPolicyInputSchema,
  serializeVector,
  splitPolicyDocument,
  similarityThreshold,
} from "./semanticSearch";

const vector = Array.from({ length: EMBEDDING_DIMENSIONS }, (_, index) =>
  index === 0 ? 1 : 0,
);

describe("semantic search", () => {
  it("uses the verified company filter and returns cited passages above threshold", async () => {
    let receivedSql = "";
    let receivedParams: unknown[] = [];
    const result = await searchPolicyByVector(
      async (sql, params = []) => {
        receivedSql = sql;
        receivedParams = params;
        return [
          {
            document: "Sales policy",
            path: "stockroom://step-08/company-a/sales-policy",
            line: 2,
            content: "Maximum 15% discount for premium customers.",
            distance: "0.08",
          },
        ];
      },
      "org_alpha",
      vector,
      0.5,
    );

    expect(receivedSql).toContain("WHERE passage.org_id = $2");
    expect(receivedParams[1]).toBe("org_alpha");
    expect(result.abstained).toBe(false);
    expect(result.passages[0]?.line).toBe(2);
    expect(result.passages[0]?.similarity).toBeCloseTo(0.92);
  });

  it("abstains when no passage clears the similarity threshold", async () => {
    const result = await searchPolicyByVector(
      async () => [
        {
          document: "Sales policy",
          path: "stockroom://step-08/company-a/sales-policy",
          line: 2,
          content: "Maximum 15% discount for premium customers.",
          distance: "0.8",
        },
      ],
      "org_alpha",
      vector,
      0.5,
    );

    expect(result).toMatchObject({
      passages: [],
      abstained: true,
    });
    expect(result.message).toContain("does not support an answer");
  });

  it("scopes product search to the supplied tenant", async () => {
    let receivedSql = "";
    let receivedParams: unknown[] = [];
    const result = await findProductsByVector(
      async (sql, params = []) => {
        receivedSql = sql;
        receivedParams = params;
        return [
          {
            id: "42",
            sku: "COLD-1",
            name: "Cold Storage Unit",
            category: "refrigeration",
            description: "Industrial freezer for perishable goods.",
            price: "99.5",
            distance: "0.12",
          },
        ];
      },
      "org_beta",
      vector,
      0.5,
    );

    expect(receivedSql).toContain("WHERE org_id = $2");
    expect(receivedParams[1]).toBe("org_beta");
    expect(result.products[0]).toMatchObject({
      id: "42",
      sku: "COLD-1",
      similarity: 0.88,
    });
  });

  it("uses the deterministic test embedder without calling Workers AI", async () => {
    const run = vi.fn(async () => {
      throw new Error("Workers AI must not be called by the test embedder.");
    });
    const env = {
      AI: { run } as unknown as Ai,
      USE_TEST_EMBEDDER: "true",
    };

    const first = await embedText(env, "Can I give a 15% discount?");
    const second = await embedText(env, "Can I give a 15% discount?");

    expect(first).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(first).toEqual(second);
    expect(run).not.toHaveBeenCalled();
  });

  it("makes texts that share words more similar than unrelated texts", () => {
    const question = deterministicEmbedding(
      "maximum discount for premium customers",
    );
    const related = deterministicEmbedding(
      "Maximum 15% discount for premium customers.",
    );
    const unrelated = deterministicEmbedding(
      "What time does the warehouse close on Fridays?",
    );
    const cosineSimilarity = (left: number[], right: number[]) =>
      left.reduce(
        (total, value, index) => total + value * (right[index] ?? 0),
        0,
      );

    expect(cosineSimilarity(question, related)).toBeGreaterThan(
      cosineSimilarity(question, unrelated),
    );
  });

  it("rejects malformed or wrong-dimension embeddings and thresholds", () => {
    expect(() => parseEmbeddingVectors({ data: [[1, 2]] })).toThrow(
      "1024-dimension",
    );
    expect(() => serializeVector([1])).toThrow("1024-dimension");
    expect(() => similarityThreshold("1.2")).toThrow("between -1 and 1");
    expect(similarityThreshold(undefined)).toBe(0.35);
  });

  it("does not accept tenant identifiers in search tool arguments", () => {
    expect(
      searchSalesPolicyInputSchema.safeParse({
        question: "What is the discount limit?",
        orgId: "org_beta",
      }).success,
    ).toBe(false);
    expect(
      findProductsInputSchema.safeParse({
        query: "cold storage",
        companyId: "org_beta",
      }).success,
    ).toBe(false);
  });

  it("validates and splits policy documents while preserving source line numbers", () => {
    const input = {
      title: "Sales policy",
      path: "stockroom://company-a/sales-policy",
      content: "1. Maximum 10% discount.\n\n2. No clearance discounts.",
    };
    expect(addPolicyDocumentInputSchema.safeParse(input).success).toBe(true);
    expect(
      addPolicyDocumentInputSchema.safeParse({ ...input, orgId: "org_beta" })
        .success,
    ).toBe(false);
    expect(splitPolicyDocument(input.content)).toEqual([
      { line: 1, content: "1. Maximum 10% discount." },
      { line: 3, content: "2. No clearance discounts." },
    ]);
    expect(() => splitPolicyDocument("x".repeat(2_001))).toThrow(
      PolicyDocumentValidationError,
    );
  });

  it("replaces a document and stores each passage with its tenant and embedding", async () => {
    const statements: Array<{ sql: string; params: unknown[] }> = [];
    const result = await replacePolicyDocument(
      async (sql, params = []) => {
        statements.push({ sql, params });
        return sql.includes("RETURNING id::text AS id")
          ? [{ id: "document-1" }]
          : [];
      },
      "org_alpha",
      {
        title: "Sales policy",
        path: "stockroom://company-a/sales-policy",
      },
      [{ line: 4, content: "Maximum 10% discount." }],
      [vector],
    );

    expect(result).toMatchObject({
      title: "Sales policy",
      passageCount: 1,
      replaced: true,
    });
    expect(statements).toHaveLength(3);
    expect(statements[0]?.sql).toContain("DELETE FROM public.policy_documents");
    expect(statements[0]?.params).toEqual([
      "org_alpha",
      "stockroom://company-a/sales-policy",
    ]);
    expect(statements[2]?.params).toEqual([
      "document-1",
      "org_alpha",
      4,
      "Maximum 10% discount.",
      serializeVector(vector),
    ]);
  });

  it("validates the Workers AI REST response shape without exposing credentials", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          success: true,
          result: { data: [vector] },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const embeddings = await embedTexts(["policy question"], {
        accountId: "a".repeat(32),
        apiToken: "test-token",
      });
      expect(embeddings).toEqual([vector]);
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
