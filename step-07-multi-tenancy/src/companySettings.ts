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
 */

export interface CompanySettings {
  orgId: string;
  currency: string;
  fiscalYearStartMonth: number;
  salesThreshold: number;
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

const DEFAULTS = {
  currency: "USD",
  fiscalYearStartMonth: 1,
  salesThreshold: 0,
} as const;

// KV rejects an expirationTtl below 60 seconds.
const SETTINGS_CACHE_TTL_SECONDS = 60;

const SETTINGS_COLUMNS = `org_id, currency, fiscal_year_start_month, sales_threshold, updated_at, updated_by`;

function defaultSettings(orgId: string): CompanySettings {
  return {
    orgId,
    ...DEFAULTS,
    updatedAt: null,
    updatedBy: null,
  };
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
 * Admin-only: changes one or more settings and clears the cache.
 *
 * The current row is read inside the same tenant transaction, so a partial
 * update never overwrites fields the caller did not send. `org_id` comes from
 * the verified context and is never an argument.
 */
export async function updateCompanySettings(
  env: Pick<Env, "SETTINGS_KV">,
  ctx: UserContext,
  input: UpdateCompanySettingsInput,
  runner: TenantRunner = forTenant,
): Promise<CompanySettingsResult> {
  assertAdmin(ctx);

  const patch = normalizePatch(input);
  if (Object.keys(patch).length === 0) {
    throw new CompanySettingsValidationError(
      "Provide at least one setting to update: currency, fiscalYearStartMonth or salesThreshold.",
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
         (org_id, currency, fiscal_year_start_month, sales_threshold, updated_at, updated_by)
       VALUES ($1, $2, $3, $4, NOW(), $5)
       ON CONFLICT (org_id) DO UPDATE SET
         currency = EXCLUDED.currency,
         fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
         sales_threshold = EXCLUDED.sales_threshold,
         updated_at = NOW(),
         updated_by = EXCLUDED.updated_by
       RETURNING ${SETTINGS_COLUMNS}`,
      [
        ctx.orgId,
        merged.currency,
        merged.fiscalYearStartMonth,
        merged.salesThreshold,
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
