import { parseEmbeddingVectors } from "../src/tools/semanticSearch";

export interface WorkersAiCredentials {
  accountId: string;
  apiToken: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export async function embedTexts(
  texts: string[],
  credentials: WorkersAiCredentials,
): Promise<number[][]> {
  if (texts.length === 0) return [];

  const vectors: number[][] = [];
  for (let offset = 0; offset < texts.length; offset += 32) {
    const batch = texts.slice(offset, offset + 32);
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${credentials.accountId}/ai/run/@cf/baai/bge-m3`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${credentials.apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text: batch }),
      },
    );
    if (!response.ok) {
      throw new Error(`Workers AI request failed with HTTP ${response.status}.`);
    }

    const payload: unknown = await response.json();
    if (
      !isRecord(payload) ||
      payload.success !== true ||
      !("result" in payload)
    ) {
      throw new Error("Workers AI returned an unsuccessful embedding response.");
    }
    const batchVectors = parseEmbeddingVectors(payload.result);
    if (batchVectors.length !== batch.length) {
      throw new Error("Workers AI returned a different number of vectors than requested.");
    }
    vectors.push(...batchVectors);
  }
  return vectors;
}
