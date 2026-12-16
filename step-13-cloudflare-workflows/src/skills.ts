/**
 * Skills over MCP for Stockroom.
 *
 * Two skills are served to every caller:
 *
 * - `monthly-sales-review` is shared: the same build-time text for everyone.
 * - `company-playbook` is built per request from the caller's company settings,
 *   so it is listed and readable only by that company's members.
 *
 * The extension (`@modelcontextprotocol/server/ext/skills`) registers
 * `skills/list`, `skills/get` and the `skill://` resource template for us. What
 * this module decides is which skills a caller may see, what their text says,
 * and the cache scope. Because the text depends on the caller, the extension is
 * created with `cacheScope: "private"`: no shared cache may hand one company's
 * list or playbook to another.
 */
import {
  SkillsExtension,
  skillEntry,
  type Skill,
  type SkillSource,
} from "@modelcontextprotocol/server/ext/skills";
import companyPlaybookTemplate from "../skills/company-playbook/SKILL.md";
import monthlySalesReviewSkill from "../skills/monthly-sales-review/SKILL.md";
import {
  getCompanySettings,
  type CompanySettings,
} from "./companySettings";
import type { UserContext } from "./tenant";

const BASE_URI = "skill://";

/** The shared skill's URI: identical for every caller, and it holds no tenant data. */
export const SHARED_SKILL_URI = `${BASE_URI}monthly-sales-review/SKILL.md`;

/**
 * Tools the shared skill names. A test checks that each one is still registered
 * on the server, so renaming a tool without updating the skill fails the build.
 */
export const SKILL_TOOLS = [
  "get_sales_summary",
  "answer_business_question",
  "list_orders",
  "get_order",
  "search_sales_policy",
  "create_order",
  "update_company_playbook",
] as const;

const DATA_MARKER = "<!-- COMPANY_PLAYBOOK_DATA -->";

/** Company IDs are already safe, but a URI must never be built from raw input. */
const SAFE_ORG_ID = /^[A-Za-z0-9._-]+$/;

/**
 * The company skill's URI. It carries the verified company ID so two companies
 * can never share an identity in any cache, even if a client ignores the cache
 * scope. The ID comes from the token, never from tool input.
 */
export function companySkillUri(orgId: string): string {
  if (!SAFE_ORG_ID.test(orgId)) {
    throw new Error("The company ID is not safe to use in a skill URI");
  }
  return `${BASE_URI}companies/${orgId}/company-playbook/SKILL.md`;
}

export type SettingsLoader = (ctx: UserContext) => Promise<CompanySettings>;

/**
 * Builds the extension for one caller. Call `.attach(server)` before the server
 * connects; `createMcpHandler` builds a fresh server per request, so each
 * request gets the skills of the company that token speaks for.
 */
export function createSkillsExtension(
  env: Pick<Env, "SETTINGS_KV">,
  ctx: UserContext,
  loadSettings: SettingsLoader = async (user) =>
    (await getCompanySettings(env, user)).settings,
): SkillsExtension {
  return new SkillsExtension({
    source: createSkillSource(ctx, loadSettings),
    baseUri: BASE_URI,
    cacheHint: { ttlMs: 0, cacheScope: "private" },
  });
}

/**
 * The catalog for one caller: the shared skill plus their company's playbook.
 *
 * `get` and `read` answer only for the two URIs this caller may see. Anything
 * else - another company's URI, a guessed path, a traversal attempt - is
 * undefined, which the extension turns into "no such skill" or "not found".
 */
export function createSkillSource(
  user: UserContext,
  loadSettings: SettingsLoader,
): SkillSource {
  const ownPlaybookUri = companySkillUri(user.orgId);

  let playbook: Promise<{ skill: Skill; markdown: string }> | undefined;
  const companySkill = () =>
    (playbook ??= buildCompanySkill(user, ownPlaybookUri, loadSettings));

  return {
    async list() {
      const [shared, company] = await Promise.all([sharedSkill(), companySkill()]);
      return { skills: [shared, company.skill] };
    },

    async get(uri: string) {
      if (uri === SHARED_SKILL_URI) return sharedSkill();
      if (uri === ownPlaybookUri) return (await companySkill()).skill;
      return undefined;
    },

    async read(uri: string) {
      if (uri === SHARED_SKILL_URI) {
        return { text: monthlySalesReviewSkill, mimeType: "text/markdown" };
      }
      if (uri === ownPlaybookUri) {
        return { text: (await companySkill()).markdown, mimeType: "text/markdown" };
      }
      return undefined;
    },
  };
}

/**
 * The shared entry, built once per isolate from build-time text. It is a
 * constant, not request data, so reusing it between requests leaks nothing.
 */
let sharedEntry: Promise<Skill> | undefined;

function sharedSkill(): Promise<Skill> {
  sharedEntry ??= skillEntry(
    "monthly-sales-review",
    { "SKILL.md": monthlySalesReviewSkill },
    { baseUri: BASE_URI },
  );
  return sharedEntry;
}

/**
 * Builds the company entry from the caller's settings. `skillEntry` hashes every
 * file, so the entry's digest changes whenever the admin's text changes. The
 * extension has no version field; the digest is how a client notices new
 * content and asks the user to approve the skill again.
 */
async function buildCompanySkill(
  user: UserContext,
  uri: string,
  loadSettings: SettingsLoader,
): Promise<{ skill: Skill; markdown: string }> {
  const settings = await loadSettings(user);
  const markdown = renderCompanyPlaybook(settings);
  const skill = await skillEntry(
    `companies/${user.orgId}/company-playbook`,
    { "SKILL.md": markdown },
    { baseUri: BASE_URI },
  );

  if (skill.uri !== uri) {
    throw new Error("The company skill URI did not match the one served");
  }

  return { skill, markdown };
}

/**
 * Renders the playbook: a fixed, versioned template plus the company's values
 * inside one fenced block. The fence is longer than any backtick run in the
 * admin's text, so the text cannot close it and start writing markdown, and the
 * heading above it says plainly that everything inside is data.
 */
export function renderCompanyPlaybook(settings: CompanySettings): string {
  const data = playbookData(settings);
  const longestFence = Math.max(
    0,
    ...Array.from(data.matchAll(/`+/g), (match) => match[0].length),
  );
  const fence = "`".repeat(Math.max(3, longestFence + 1));
  const block = `${fence}text\n${data}\n${fence}`;

  return companyPlaybookTemplate.replace(DATA_MARKER, () => block);
}

function playbookData(settings: CompanySettings): string {
  const amount = new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const target = (value: number | null) =>
    value === null ? "not set" : `${settings.currency} ${amount.format(value)}`;
  const text = (value: string) => (value.trim() === "" ? "not set" : value);

  return [
    `Company: ${settings.orgId}`,
    `Monthly revenue target: ${target(settings.salesTargetMonthly)}`,
    `Quarterly revenue target: ${target(settings.salesTargetQuarterly)}`,
    `Last updated: ${settings.updatedAt ?? "unknown"}`,
    "",
    "Product terms:",
    text(settings.productTerms),
    "",
    "Sign-off steps:",
    text(settings.signOffSteps),
  ].join("\n");
}
