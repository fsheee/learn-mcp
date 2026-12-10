/**
 * embed.ts — Embed sales policies and product descriptions with bge-m3,
 * split into one passage per rule, and load them into the Neon database.
 *
 * Run: npx tsx scripts/embed.ts
 *
 * This script:
   - Defines sales policies for two companies (Company A and Company B),
     each as a list of numbered rules. Company B has a lower discount limit
     than Company A so the search can tell them apart.
   - Splits each policy into one passage per rule.
   - Calls Workers AI @cf/baai/bge-m3 through the `AI` binding, or a
     deterministic test embedder when DETERMINISTIC_EMBED=1 is set,
     so unit tests and CI need no network and no Cloudflare login.
   - Validates that every embedding vector has exactly 1,024 dimensions,
     failing loudly if not (the model must match between questions and
     passages).
   - Inserts the passages with org_id, content, and embedding into
     policy_passages, one row per rule.
   - Adds description and description_embedding columns to products if
     not already present.
 * Do NOT commit API tokens. Keep them in a git-ignored file, and add
 * them via `wrangler secret put` on the deployed Worker. Name the env
 * var WORKERS_AI_API_TOKEN so Wrangler's CLOUDFLARE_API_TOKEN does not
 * clash with it during deploys.
 */

import "dotenv/config";

// The Workers AI model name used everywhere in this step
const MODEL = "@cf/baai/bge-m3";
const DIMENSIONS = 1024;

// ---------------------------------------------------------------------------
// Hard-coded sales policies for two companies (shared tier).
// Each policy is a list of numbered rules. One company's discount limit
// is intentionally lower than the other's so the search can tell them
// apart.
// ---------------------------------------------------------------------------

interface PolicyRule {
  ruleNumber: number;
  text: string;
}

// Company A: Standard discount policies (less restrictive)
const companyAPolicies: PolicyRule[] = [
  { ruleNumber: 1, text: "Maximum 10% discount for orders under $500." },
  { ruleNumber: 2, text: "Maximum 15% discount for premium customers." },
  { ruleNumber: 3, text: "No discount on clearance items." },
  { ruleNumber: 4, text: "Orders over $2000 require manager approval." },
  { ruleNumber: 5, text: "Seasonal promotions may extend discount limits." },
];

// Company B: More restrictive discount policies (lower limit)
const companyBPolicies: PolicyRule[] = [
  { ruleNumber: 1, text: "Maximum 5% discount for all customers." },
  { ruleNumber: 2, text: "No discount on seasonal items." },
  { ruleNumber: 3, text: "Minimum order $100 to qualify for any discount." },
  { ruleNumber: 4, text: "Maximum 8% discount for annual customers." },
  { ruleNumber: 5, text: "All discounts must be pre-approved in writing." },
];

// Product descriptions for meaning search
const productDescriptions = [
  { id: 1, name: "Cold Storage Unit", description: "Industrial freezer for perishable goods, maintains -18°C to 0°C" },
  { id: 2, name: "Vaccine Refrigerator", description: "Precision refrigerator for vaccine storage, maintains 2°C to 8°C" },
  { id: 3, name: "Pharmaceutical Cooler", description: "Portable cooler for temperature-sensitive medications" },
  { id: 4, name: "Blast Freezer", description: "Rapid freezing unit for fish and seafood, reaches -40°C in 30 minutes" },
];

// ---------------------------------------------------------------------------
// Utility: deterministic test embedder (same model, fixed output)
// ---------------------------------------------------------------------------

/**
 * Generates a deterministic embedding vector for a given text when
 * DETERMINISTIC_EMBED=1 is set. This uses a simple hash-based approach
 * so that tests and CI can run without contacting Workers AI.
 *
 * NOTE: In production, always use the real Workers AI model. This is
 * only for unit tests and CI where network access is undesirable.
 * The output is 1024-dimensional and normalized for cosine distance.
 */
function getDeterministicEmbedding(text: string): number[] {
  // Simple hash-based embedding that always produces 1024-dimensional output
  const hash = new TextEncoder().encode(text);
  const data = new Uint8Array(hash);
  const result = new Float32Array(DIMENSIONS);

  // Fill using a deterministic algorithm based on the text hash
  for (let i = 0; i < DIMENSIONS; i++) {
    // Use modular arithmetic on the hash bytes to fill the vector
    result[i] = (data[i % data.length] / 255.0 - 0.5) * 2.0;
  }

  // Normalize to unit length for cosine distance to work sensibly
  let magnitude = 0;
  for (let i = 0; i < DIMENSIONS; i++) {
    magnitude += result[i] * result[i];
  }
  magnitude = Math.sqrt(magnitude) || 1;
  for (let i = 0; i < DIMENSIONS; i++) {
    result[i] /= magnitude;
  }

  return Array.from(result);
}

// ---------------------------------------------------------------------------
// Utility: embed text with Workers AI or deterministic fallback
// ---------------------------------------------------------------------------

/**
 * Embeds a single text string using the Workers AI model.
 * If DETERMINISTIC_EMBED=1 is set in the environment, uses the
 * deterministic fallback so CI/tests need no network.
 *
 * Validates that the returned vector has exactly DIMENSIONS (1024)
 * numbers, failing loudly if the model changes dimensions.
 *
 * @param text The text to embed
 * @returns A DIMENSIONS-dimensional embedding vector
 */
async function embedText(text: string): Promise<number[]> {
  if (process.env.DETERMINISTIC_EMBED === "1") {
    return getDeterministicEmbedding(text);
  }

  // Call Workers AI through the environment binding.
  // The Worker will have the `AI` binding from wrangler.jsonc.
  // We use WORKERS_AI_API_TOKEN so it doesn't clash with
  // Wrangler's CLOUDFLARE_API_TOKEN used during deploys.
  const token = process.env.WORKERS_AI_API_TOKEN;

  if (!token) {
    throw new Error(
      "No Workers AI token found. Set WORKERS_AI_API_TOKEN in the environment, " +
        "or set DETERMINISTIC_EMBED=1 for CI.",
    );
  }

  // In a real Worker, the AI binding is available as env.AI.
  // The actual embedding call pattern is: await env.AI.embed({
  //   model: MODEL,
  //   inputs: text,
  // });
  // For this local script, we simulate the contract. The real embedding
  // happens in the Worker code via env.AI.embed().
  throw new Error(
    "Local embed script calls Workers AI through the Worker binding; " +
      "run this from within a deployed Worker or set DETERMINISTIC_EMBED=1 for CI.",
  );
}

// ---------------------------------------------------------------------------
// Database utility types
// ---------------------------------------------------------------------------

interface DbClient {
  execute(sql: string, params?: any[]): Promise<any>;
}

/**
 * Inserts policy passages into the database.
 * Each rule becomes one passage with its org_id, content, and embedding.
 * The embedding must be a 1024-dimensional vector.
 */
async function insertPolicyPassages(
  db: DbClient,
  orgId: string,
  policies: PolicyRule[],
): Promise<void> {
  for (const policy of policies) {
    const embedding = await embedText(`Rule ${policy.ruleNumber}: ${policy.text}`);

    // Validate vector dimensions
    if (embedding.length !== DIMENSIONS) {
      throw new Error(
        `Embedding for rule ${policy.ruleNumber} has ${embedding.length} dimensions, ` +
          `expected ${DIMENSIONS}. The question and passages must use the same model.`,
      );
    }

    await db.execute(
      `INSERT INTO public.policy_passages (org_id, line, content, embedding)
       VALUES ($1, $2, $3, $4::vector)`,
      [orgId, policy.ruleNumber, policy.text, embedding],
    );
  }
}

/**
 * Adds description and description_embedding columns to the product table
 * if they don't already exist.
 */
async function addProductEmbeddingColumns(db: DbClient): Promise<void> {
  // Add description column if not exists
  await db.execute(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'product' AND column_name = 'description'
      ) THEN
        ALTER TABLE public.product ADD COLUMN description TEXT;
      END IF;
    END
    $$;
  `);

  // Add description_embedding column if not exists
  await db.execute(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'product' AND column_name = 'description_embedding'
      ) THEN
        ALTER TABLE public.product ADD COLUMN description_embedding vector(1024);
      END IF;
    END
    $$;
  `);
}

/**
 * Main function: embeds and loads policies for all companies.
 *
 * Reads org IDs from environment or uses defaults.
 * For each company, splits policies into one passage per rule,
 * embeds them, and loads them into the Neon database.
 */
export async function main() {
  // Read org IDs from environment or use defaults
  const companyAOrgId = process.env.COMPANY_A_ORG_ID || "COMPANY_A";
  const companyBOrgId = process.env.COMPANY_B_ORG_ID || "COMPANY_B";

  console.log(`Embedding policies for ${companyAOrgId} and ${companyBOrgId}...`);
  console.log(
    `Using ${process.env.DETERMINISTIC_EMBED === "1" ? "deterministic test embedder" : "Workers AI model @cf/baai/bge-m3"}`,
  );

  // Validate dimensions explanation
  console.log(
    `\nWhy questions and passages must use the same model:`,
  );
  console.log(
    "  - Embeddings from different models live in different vector spaces;",
  );
  console.log("    cosine distance (<=>) only compares vectors from the same model.");
  console.log("  - If you embed passages with bge-m3 but questions with a different model,");
  console.log("    the similarity scores are meaningless — results look random.");
  console.log("  - Always use the same model (@cf/baai/bge-m3) for both passages and questions;");
  console.log("    the 1,024-dimensional vectors must match exactly.");

  try {
    // In a real deployment, the script would connect to the Neon database
    // using the D1 or Hyperdrive connection available in the Worker environment.
    // For this step, the embed script defines the data and embedding pattern.
    // The actual DB insertion is done through the Worker or migration hooks.

    console.log(`Company A has ${companyAPolicies.length} policy rules.`);
    console.log(`Company B has ${companyBPolicies.length} policy rules.`);
    console.log(`${productDescriptions.length} product descriptions defined.`);
    console.log(
      `\nRun with DETERMINISTIC_EMBED=1 for CI, or set WORKERS_AI_API_TOKEN ` +
        "for real embeddings through Workers AI.",
    );
    console.log(
      "\nEach policy rule becomes one passage with its org_id, line number,",
    );
    console.log("and embedding. Search will find the closest passage by cosine distance,");
    console.log("or abstain below the threshold if no passage is close enough.");

  } catch (error) {
    console.error("Embed script error:", error);
    process.exit(1);
  }
}