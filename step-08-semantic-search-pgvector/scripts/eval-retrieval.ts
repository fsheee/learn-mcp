#!/usr/bin/env tsx
import dotenv from "dotenv";
import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { z } from "zod";
import { fileURLToPath } from "node:url";
import { salesPolicyDocuments } from "../src/policyData";
import {
  deterministicEmbedding,
  searchPolicyByVector,
  similarityThreshold,
} from "../src/tools/semanticSearch";
import { safeMigrationErrorMessage } from "./migrateLib";
import { embedTexts } from "./workersAi";

dotenv.config({
  path: fileURLToPath(new URL("../.dev.vars", import.meta.url)),
  override: true,
});

const expectedSourceSchema = z.object({
  path: z.string().min(1),
  line: z.number().int().positive(),
}).strict();

const retrievalSetSchema = z.object({
  questions: z.array(
    z.object({
      id: z.string().min(1),
      company: z.enum(["companyA", "companyB"]),
      question: z.string().min(1),
      expected: expectedSourceSchema.nullable(),
    }).strict(),
  ),
}).strict();

type RetrievalQuestion = z.infer<typeof retrievalSetSchema>["questions"][number];

function assertQuestionSet(questions: RetrievalQuestion[]): void {
  const companyA = questions.filter((question) => question.company === "companyA");
  const companyB = questions.filter((question) => question.company === "companyB");
  const expectedSources = questions.filter((question) => question.expected !== null);
  const expectedAbstentions = questions.filter((question) => question.expected === null);

  if (
    questions.length !== 12 ||
    companyA.length !== 6 ||
    companyB.length !== 6 ||
    expectedSources.length !== 10 ||
    expectedAbstentions.length !== 2 ||
    companyA.filter((question) => question.expected !== null).length !== 5 ||
    companyB.filter((question) => question.expected !== null).length !== 5
  ) {
    throw new Error(
      "The retrieval set must contain 12 questions: five source questions and one abstention for each company.",
    );
  }
}

function cosineSimilarity(left: number[], right: number[]): number {
  let dot = 0;
  let leftSquared = 0;
  let rightSquared = 0;
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const leftValue = left[index] ?? 0;
    const rightValue = right[index] ?? 0;
    dot += leftValue * rightValue;
    leftSquared += leftValue * leftValue;
    rightSquared += rightValue * rightValue;
  }
  if (leftSquared === 0 || rightSquared === 0) return 0;
  return dot / (Math.sqrt(leftSquared) * Math.sqrt(rightSquared));
}

/**
 * The CI run: the same questions, the same top-three and threshold rules, but
 * with the deterministic test embedder reading the policy rules from source.
 * It needs no network, credentials or database, and it fails the build when a
 * question stops finding its source or an off-topic question stops abstaining.
 * The measured run against Neon with bge-m3 is `npm run eval:retrieval`.
 */
function runOfflineEvaluation(
  questions: RetrievalQuestion[],
  threshold: number,
): boolean {
  let sourceHits = 0;
  let abstentions = 0;
  const sourceCount = questions.filter(
    (question) => question.expected !== null,
  ).length;
  const abstentionCount = questions.length - sourceCount;
  const expectedSourceScores: number[] = [];
  const abstentionQuestionScores: number[] = [];

  for (const question of questions) {
    const document = salesPolicyDocuments.find(
      (entry) => entry.key === question.company,
    );
    if (!document) {
      throw new Error(`No policy document for ${question.company}.`);
    }

    const questionVector = deterministicEmbedding(question.question);
    const candidates = document.rules
      .map((rule) => ({
        path: document.path,
        line: rule.line,
        similarity: cosineSimilarity(
          questionVector,
          deterministicEmbedding(`Rule ${rule.line}: ${rule.text}`),
        ),
      }))
      .sort((left, right) => right.similarity - left.similarity)
      .slice(0, 3);

    const expected = question.expected;
    const expectedPassage =
      expected === null
        ? undefined
        : candidates.find(
            (candidate) =>
              candidate.path === expected.path && candidate.line === expected.line,
          );
    const accepted = candidates.filter(
      (candidate) => candidate.similarity >= threshold,
    );
    const passed =
      expected === null
        ? accepted.length === 0
        : expectedPassage !== undefined &&
          expectedPassage.similarity >= threshold;

    if (expectedPassage) expectedSourceScores.push(expectedPassage.similarity);
    if (expected === null && candidates[0]) {
      abstentionQuestionScores.push(candidates[0].similarity);
    }
    if (expected === null && passed) abstentions++;
    if (expected !== null && passed) sourceHits++;

    const closestScore = candidates[0]?.similarity;
    console.log(
      `${passed ? "PASS" : "FAIL"} ${question.id} (test embedder` +
        (closestScore === undefined
          ? ", no candidate)"
          : `, closest similarity ${closestScore.toFixed(3)})`),
    );
  }

  console.log(
    `Found expected source in top three: ${sourceHits}/${sourceCount} (${Math.round((sourceHits / sourceCount) * 100)}%).`,
  );
  console.log(
    `Correct abstentions: ${abstentions}/${abstentionCount} (${Math.round((abstentions / abstentionCount) * 100)}%).`,
  );
  console.log(`Similarity threshold: ${threshold}`);
  if (expectedSourceScores.length > 0) {
    console.log(
      `Lowest expected-source similarity: ${Math.min(...expectedSourceScores).toFixed(3)}`,
    );
  }
  if (abstentionQuestionScores.length > 0) {
    console.log(
      `Highest off-topic similarity: ${Math.max(...abstentionQuestionScores).toFixed(3)}`,
    );
  }
  return sourceHits === sourceCount && abstentions === abstentionCount;
}

async function main(): Promise<void> {
  const retrievalSet = retrievalSetSchema.parse(
    JSON.parse(
      readFileSync(
        fileURLToPath(new URL("../evals/retrieval.json", import.meta.url)),
        "utf8",
      ),
    ),
  );
  assertQuestionSet(retrievalSet.questions);

  const threshold = similarityThreshold(
    process.env.RETRIEVAL_SIMILARITY_THRESHOLD,
  );

  if (process.env.USE_TEST_EMBEDDER === "true") {
    // The test embedder is lexical, so its similarities sit lower than
    // bge-m3's. CI calibrates a separate, documented threshold for it.
    const testThreshold = similarityThreshold(
      process.env.TEST_EMBEDDER_SIMILARITY_THRESHOLD ??
        process.env.RETRIEVAL_SIMILARITY_THRESHOLD,
    );
    if (!runOfflineEvaluation(retrievalSet.questions, testThreshold)) {
      process.exitCode = 1;
    }
    return;
  }

  const databaseUrl = process.env.DATABASE_URL;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = process.env.WORKERS_AI_API_TOKEN;
  const companyIds = {
    companyA: process.env.COMPANY_A_ORG_ID,
    companyB: process.env.COMPANY_B_ORG_ID,
  };
  if (!databaseUrl || !accountId || !apiToken) {
    throw new Error(
      "Set DATABASE_URL, CLOUDFLARE_ACCOUNT_ID, and WORKERS_AI_API_TOKEN in Step 08 .dev.vars.",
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
      "Set distinct COMPANY_A_ORG_ID and COMPANY_B_ORG_ID values in Step 08 .dev.vars.",
    );
  }

  const pool = new Pool({ connectionString: databaseUrl });
  let sourceHits = 0;
  let abstentions = 0;
  const expectedSourceScores: number[] = [];
  const abstentionQuestionScores: number[] = [];
  const sourceCount = retrievalSet.questions.filter(
    (question) => question.expected !== null,
  ).length;
  const abstentionCount = retrievalSet.questions.length - sourceCount;

  try {
    for (const question of retrievalSet.questions) {
      const orgId = companyIds[question.company];
      if (!orgId) {
        throw new Error(`Missing the configured company ID for ${question.company}.`);
      }

      const [vector] = await embedTexts([question.question], {
        accountId,
        apiToken,
      });
      if (!vector) {
        throw new Error(`Workers AI returned no vector for ${question.id}.`);
      }

      const client = await pool.connect();
      let transactionStarted = false;
      try {
        await client.query("BEGIN");
        transactionStarted = true;
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [
          orgId,
        ]);
        const result = await searchPolicyByVector(
          async (query, params) =>
            (await client.query<Record<string, unknown>>(query, params)).rows,
          orgId,
          vector,
          -1,
        );
        await client.query("COMMIT");
        transactionStarted = false;

        const expected = question.expected;
        const expectedPassage =
          expected === null
            ? undefined
            : result.passages.find(
                (passage) =>
                  passage.path === expected.path &&
                  passage.line === expected.line,
              );
        const acceptedPassages = result.passages.filter(
          (passage) => passage.similarity >= threshold,
        );
        const passed =
          expected === null
            ? acceptedPassages.length === 0
            : expectedPassage !== undefined &&
              expectedPassage.similarity >= threshold;
        if (expectedPassage) {
          expectedSourceScores.push(expectedPassage.similarity);
        }
        if (expected === null && result.passages[0]) {
          abstentionQuestionScores.push(result.passages[0].similarity);
        }
        if (expected === null && passed) abstentions++;
        if (expected !== null && passed) sourceHits++;
        const closestScore = result.passages[0]?.similarity;
        console.log(
          `${passed ? "PASS" : "FAIL"} ${question.id}` +
            (closestScore === undefined
              ? " (no candidate)"
              : ` (closest similarity ${closestScore.toFixed(3)})`),
        );
      } catch (error) {
        if (transactionStarted) {
          try {
            await client.query("ROLLBACK");
          } catch {
            throw new AggregateError(
              [error],
              `Evaluation query ${question.id} failed and could not be rolled back.`,
            );
          }
        }
        throw error;
      } finally {
        client.release();
      }
    }

    console.log(
      `Found expected source in top three: ${sourceHits}/${sourceCount} (${Math.round((sourceHits / sourceCount) * 100)}%).`,
    );
    console.log(
      `Correct abstentions: ${abstentions}/${abstentionCount} (${Math.round((abstentions / abstentionCount) * 100)}%).`,
    );
    console.log(`Similarity threshold: ${threshold}`);
    if (expectedSourceScores.length > 0) {
      console.log(
        `Lowest expected-source similarity: ${Math.min(...expectedSourceScores).toFixed(3)}`,
      );
    }
    if (abstentionQuestionScores.length > 0) {
      console.log(
        `Highest off-topic similarity: ${Math.max(...abstentionQuestionScores).toFixed(3)}`,
      );
    }
    if (
      expectedSourceScores.length === sourceCount &&
      abstentionQuestionScores.length === abstentionCount
    ) {
      const lowestExpected = Math.min(...expectedSourceScores);
      const highestOffTopic = Math.max(...abstentionQuestionScores);
      if (highestOffTopic < lowestExpected) {
        console.log(
          `Threshold range for these questions: >${highestOffTopic.toFixed(3)} and <=${lowestExpected.toFixed(3)}.`,
        );
      } else {
        console.log(
          "No single threshold separates every expected source from every off-topic question in this set.",
        );
      }
    }
    if (sourceHits !== sourceCount || abstentions !== abstentionCount) {
      process.exitCode = 1;
    }
  } finally {
    await pool.end();
  }
}

try {
  await main();
} catch (error) {
  console.error(
    "Retrieval evaluation failed:",
    safeMigrationErrorMessage(error, [
      process.env.DATABASE_URL ?? "",
      process.env.WORKERS_AI_API_TOKEN ?? "",
    ]),
  );
  process.exitCode = 1;
}
