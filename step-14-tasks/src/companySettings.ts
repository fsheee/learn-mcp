import { z } from "zod";
import { assertAdmin } from "./notes";
import { tenantKey, type UserContext } from "./tenant";
import { forTenant, type TenantRunner } from "./db/forTenant";

/**
 * Per-company settings, stored in Neon under row-level security and cached in
 * Workers KV under `org:<orgId>:settings`.
 *
 * The cache is a convenience, never an authority: authorization always comes
 * from the verified token and the membership row, and an update clears the
 * cache so the next read sees the new values. KV is eventually consistent, so
 * a settings change can take up to a minute to appear on every edge.
 *
 * The playbook fields (targets, product terms, sign-off steps) live in the same
 * row on purpose: they are written by the same tenant transaction, protected by
 * the same policy and invalidated through the same cache key. Step 10 renders
 * them into the per-company skill.
 */

export interface CompanySettings {
  orgId: string;
  currency: string;
  fiscalYearStartMonth: number;
  salesThreshold: number;
  /** Monthly revenue target in the company's currency, or null when unset. */
  salesTargetMonthly: number | null;
  /** Quarterly revenue target in the company's currency, or null when unset. */
  salesTargetQuarterly: number | null;
  /** Standard product terms. Admin-written text: always treated as data. */
  productTerms: string;
  /** Deal sign-off steps. Admin-written text: always treated as data. */
  signOffSteps: string;
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface CompanySettingsResult {
  settings: CompanySettings;
  source: "cache" | "database";
  /** The answer depends on the caller, so no shared cache may reuse it. */
  cacheScope: "private";
}

export class CompanySettingsValidationError extends Error {
  readonly code = "invalid_settings";

  constructor(message: string) {
    super(message);
    this.name = "CompanySettingsValidationError";
  }
}

export const updateCompanySettingsSchema = z
  .object({
    currency: z
      .string()
      .regex(/^[A-Za-z]{3}$/, "Use a three-letter ISO 4217 currency code, such as USD")
      .optional(),
    fiscalYearStartMonth: z.number().int().min(1).max(12).optional(),
    salesThreshold: z.number().min(0).max(1_000_000_000_000).optional(),
  })
  .strict();

export type UpdateCompanySettingsInput = z.infer<
  typeof updateCompanySettingsSchema
>;

/** Longest admin text a playbook field may hold, in characters. */
export const PLAYBOOK_TEXT_LIMIT = 5_000;

/**
 * The fields a company admin may put in the company playbook. Length limits are
 * per field so one playbook cannot grow into an unbounded prompt.
 */
export const updateCompanyPlaybookSchema = z
  .object({
    salesTargetMonthly: z
      .number()
      .min(0)
      .max(1_000_000_000_000)
      .nullable()
      .optional(),
    salesTargetQuarterly: z
      .number()
      .min(0)
      .max(1_000_000_000_000)
      .nullable()
      .optional(),
    productTerms: z.string().max(PLAYBOOK_TEXT_LIMIT).optional(),
    signOffSteps: z.string().max(PLAYBOOK_TEXT_LIMIT).optional(),
  })
  .strict();

export type UpdateCompanyPlaybookInput = z.infer<
  typeof updateCompanyPlaybookSchema
>;

const DEFAULTS = {
  currency: "USD",
  fiscalYearStartMonth: 1,
  salesThreshold: 0,
  salesTargetMonthly: null,
  salesTargetQuarterly: null,
  productTerms: "",
  signOffSteps: "",
} as const;

// KV rejects an expirationTtl below 60 seconds.
const SETTINGS_CACHE_TTL_SECONDS = 60;

const SETTINGS_COLUMNS = `org_id, currency, fiscal_year_start_month, sales_threshold,
  sales_target_monthly, sales_target_quarterly, product_terms, sign_off_steps,
  updated_at, updated_by`;

function defaultSettings(orgId: string): CompanySettings {
  return {
    orgId,
    ...DEFAULTS,
    updatedAt: null,
    updatedBy: null,
  };
}

/** `numeric` arrives as a string from pg; money is never parsed loosely. */
function toOptionalAmount(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
}

function toSettings(
  row: Record<string, unknown>,
  orgId: string,
): CompanySettings {
  const updatedAt = row.updated_at;
  return {
    orgId,
    currency: String(row.currency ?? DEFAULTS.currency),
    fiscalYearStartMonth: Number(
      row.fiscal_year_start_month ?? DEFAULTS.fiscalYearStartMonth,
    ),
    salesThreshold: Number(row.sales_threshold ?? DEFAULTS.salesThreshold),
    salesTargetMonthly: toOptionalAmount(row.sales_target_monthly),
    salesTargetQuarterly: toOptionalAmount(row.sales_target_quarterly),
    productTerms: String(row.product_terms ?? ""),
    signOffSteps: String(row.sign_off_steps ?? ""),
    updatedAt:
      updatedAt instanceof Date
        ? updatedAt.toISOString()
        : updatedAt
          ? String(updatedAt)
          : null,
    updatedBy: row.updated_by ? String(row.updated_by) : null,
  };
}

/**
 * Returns the caller's company settings, from the KV cache when possible.
 * Every lookup is keyed by the verified company, so one company can never read
 * another's cached settings.
 */
export async function getCompanySettings(
  env: Pick<Env, "SETTINGS_KV">,
  ctx: UserContext,
  runner: TenantRunner = forTenant,
): Promise<CompanySettingsResult> {
  const key = tenantKey(ctx, "settings");

  const cached = (await env.SETTINGS_KV.get(
    key,
    "json",
  )) as CompanySettings | null;
  // A value for another company would mean a broken key builder, so treat it as
  // a miss rather than serving it.
  if (cached && typeof cached === "object" && cached.orgId === ctx.orgId) {
    return { settings: cached, source: "cache", cacheScope: "private" };
  }

  const settings = await runner(ctx, async ({ query }) => {
    const rows = await query(
      `SELECT ${SETTINGS_COLUMNS}
       FROM public.company_settings
       WHERE org_id = $1`,
      [ctx.orgId],
    );
    return rows[0] ? toSettings(rows[0], ctx.orgId) : defaultSettings(ctx.orgId);
  });

  await env.SETTINGS_KV.put(key, JSON.stringify(settings), {
    expirationTtl: SETTINGS_CACHE_TTL_SECONDS,
  });

  return { settings, source: "database", cacheScope: "private" };
}

/**
 * Admin-only: changes one or more general settings and clears the cache.
 */
export async function updateCompanySettings(
  env: Pick<Env, "SETTINGS_KV">,
  ctx: UserContext,
  input: UpdateCompanySettingsInput,
  runner: TenantRunner = forTenant,
): Promise<CompanySettingsResult> {
  const patch = normalizePatch(input);
  return saveSettings(
    env,
    ctx,
    patch,
    "currency, fiscalYearStartMonth or salesThreshold",
    runner,
  );
}

/**
 * Admin-only: changes the company playbook that the per-company skill is built
 * from. The playbook is stored as plain data; this function never renders it
 * into instructions.
 */
export async function updateCompanyPlaybook(
  env: Pick<Env, "SETTINGS_KV">,
  ctx: UserContext,
  input: UpdateCompanyPlaybookInput,
  runner: TenantRunner = forTenant,
): Promise<CompanySettingsResult> {
  const patch = normalizePlaybookPatch(input);
  return saveSettings(
    env,
    ctx,
    patch,
    "salesTargetMonthly, salesTargetQuarterly, productTerms or signOffSteps",
    runner,
  );
}

/**
 * Writes a merged settings row inside one tenant transaction and clears the
 * company's cache entry.
 *
 * The current row is read inside the same transaction, so a partial update
 * never overwrites fields the caller did not send. `org_id` comes from the
 * verified context and is never an argument.
 */
async function saveSettings(
  env: Pick<Env, "SETTINGS_KV">,
  ctx: UserContext,
  patch: Partial<CompanySettings>,
  expectedFields: string,
  runner: TenantRunner,
): Promise<CompanySettingsResult> {
  assertAdmin(ctx);

  if (Object.keys(patch).length === 0) {
    throw new CompanySettingsValidationError(
      `Provide at least one setting to update: ${expectedFields}.`,
    );
  }

  const settings = await runner(ctx, async ({ query }) => {
    const existing = await query(
      `SELECT ${SETTINGS_COLUMNS}
       FROM public.company_settings
       WHERE org_id = $1
       FOR UPDATE`,
      [ctx.orgId],
    );
    const current = existing[0]
      ? toSettings(existing[0], ctx.orgId)
      : defaultSettings(ctx.orgId);

    const merged = { ...current, ...patch };
    const rows = await query(
      `INSERT INTO public.company_settings
         (org_id, currency, fiscal_year_start_month, sales_threshold,
          sales_target_monthly, sales_target_quarterly, product_terms,
          sign_off_steps, updated_at, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), $9)
       ON CONFLICT (org_id) DO UPDATE SET
         currency = EXCLUDED.currency,
         fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
         sales_threshold = EXCLUDED.sales_threshold,
         sales_target_monthly = EXCLUDED.sales_target_monthly,
         sales_target_quarterly = EXCLUDED.sales_target_quarterly,
         product_terms = EXCLUDED.product_terms,
         sign_off_steps = EXCLUDED.sign_off_steps,
         updated_at = NOW(),
         updated_by = EXCLUDED.updated_by
       RETURNING ${SETTINGS_COLUMNS}`,
      [
        ctx.orgId,
        merged.currency,
        merged.fiscalYearStartMonth,
        merged.salesThreshold,
        merged.salesTargetMonthly,
        merged.salesTargetQuarterly,
        merged.productTerms,
        merged.signOffSteps,
        ctx.userId,
      ],
    );

    if (!rows[0]) {
      throw new Error("The company settings update returned no row");
    }
    return toSettings(rows[0], ctx.orgId);
  });

  await env.SETTINGS_KV.delete(tenantKey(ctx, "settings"));

  return { settings, source: "database", cacheScope: "private" };
}

function normalizePatch(
  input: UpdateCompanySettingsInput,
): Partial<CompanySettings> {
  const patch: Partial<CompanySettings> = {};

  if (input.currency !== undefined) {
    const currency = input.currency.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new CompanySettingsValidationError(
        "Currency must be a three-letter ISO 4217 code, such as USD.",
      );
    }
    patch.currency = currency;
  }

  if (input.fiscalYearStartMonth !== undefined) {
    if (
      !Number.isInteger(input.fiscalYearStartMonth) ||
      input.fiscalYearStartMonth < 1 ||
      input.fiscalYearStartMonth > 12
    ) {
      throw new CompanySettingsValidationError(
        "Fiscal year start month must be a whole number from 1 to 12.",
      );
    }
    patch.fiscalYearStartMonth = input.fiscalYearStartMonth;
  }

  if (input.salesThreshold !== undefined) {
    if (!Number.isFinite(input.salesThreshold) || input.salesThreshold < 0) {
      throw new CompanySettingsValidationError(
        "Sales threshold must be a number of zero or more.",
      );
    }
    patch.salesThreshold = input.salesThreshold;
  }

  return patch;
}

function normalizePlaybookPatch(
  input: UpdateCompanyPlaybookInput,
): Partial<CompanySettings> {
  const patch: Partial<CompanySettings> = {};

  for (const field of ["salesTargetMonthly", "salesTargetQuarterly"] as const) {
    const amount = input[field];
    if (amount === undefined) continue;
    if (amount !== null && (!Number.isFinite(amount) || amount < 0)) {
      throw new CompanySettingsValidationError(
        "Sales targets must be a number of zero or more, or null to clear them.",
      );
    }
    patch[field] = amount;
  }

  for (const field of ["productTerms", "signOffSteps"] as const) {
    const value = input[field];
    if (value === undefined) continue;
    patch[field] = normalizePlaybookText(value);
  }

  return patch;
}

/**
 * Keeps admin text predictable: one newline style, no control characters, no
 * trailing spaces, and never longer than the schema allows. The text is still
 * the admin's words; the skill renderer decides how to quote them.
 */
export function normalizePlaybookText(value: string): string {
  const cleaned = value
    .replace(/\r\n?/g, "\n")
    // Drop control characters other than the newline, so a stored value cannot
    // carry terminal escapes or invisible separators into the skill.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/[ \t]+$/gm, "")
    .trim();

  if (cleaned.length > PLAYBOOK_TEXT_LIMIT) {
    throw new CompanySettingsValidationError(
      `Playbook text is limited to ${PLAYBOOK_TEXT_LIMIT} characters.`,
    );
  }
  return cleaned;
}
