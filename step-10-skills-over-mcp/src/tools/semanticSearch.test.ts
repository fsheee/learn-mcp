import { describe, expect, it, vi } from "vitest";
import { embedTexts } from "../../scripts/workersAi";
import {
  EMBEDDING_DIMENSIONS,
  findProductsByVector,
  findProductsInputSchema,
  parseEmbeddingVectors,
  searchPolicyByVector,
  searchSalesPolicyInputSchema,
  serializeVector,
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
