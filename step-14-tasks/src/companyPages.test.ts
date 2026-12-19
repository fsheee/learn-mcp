import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { asc, eq } from "drizzle-orm";
import schema0000 from "../migrations/d1/0000_bored_justin_hammer.sql?raw";
import schema0001 from "../migrations/d1/0001_luxuriant_johnny_blaze.sql?raw";
import schema0002 from "../migrations/d1/0002_rename_sso_provider_table.sql?raw";
import { createAuth } from "./auth";
import { handleChooseCompany, handleCreateCompany } from "./companyPages";
import { createDb } from "./db";
import { member, organization, session } from "./db/schema";
import { toCompanyRole } from "./tenant";

/**
 * End-to-end tests for the browser pages that create and choose a company.
 *
 * They run against a real D1 database (the auth migrations are applied below)
 * and the real Better Auth instance, so the organization and membership rows are
 * the ones the organization plugin writes. Nothing touches Neon: these pages
 * only use the auth database.
 */

const BASE_URL = "http://localhost:8787";
const EMAIL = "afsheen@example.com";
const PASSWORD = "correct-horse-battery-staple";
const NEW_COMPANY = "Stockroom Company B";

/** The Worker bindings this suite needs, plus test-only auth settings. */
const testEnv = {
  AUTH_D1: env.AUTH_D1,
  BETTER_AUTH_URL: BASE_URL,
  BETTER_AUTH_SECRET: "test-secret-0123456789abcdef0123456789abcdef",
  RESEND_API_KEY: "test-key-not-used",
} as unknown as Env;

const auth = createAuth(testEnv);
const db = createDb(testEnv.AUTH_D1);

/**
 * Applies the D1 auth migrations to the test database, the same files Wrangler
 * applies. They are split into single statements because D1 runs one statement
 * at a time; `PRAGMA` lines are skipped because D1 does not allow them.
 */
async function applyAuthMigrations(): Promise<void> {
  for (const file of [schema0000, schema0001, schema0002]) {
    const statements = file
      .split("--> statement-breakpoint")
      .flatMap((chunk) => chunk.split(";"))
      .map((statement) =>
        statement
          .replace(/^\s*--.*$/gm, "")
          .trim(),
      )
      .filter(
        (statement) =>
          statement.length > 0 && !/^PRAGMA\b/i.test(statement),
      );

    for (const statement of statements) {
      await testEnv.AUTH_D1.prepare(statement).run();
    }
  }
}

/** Posts a sign-up to Better Auth exactly as the Worker's form handler does. */
async function attemptSignUp(email: string, name: string): Promise<Response> {
  return auth.handler(
    new Request(new URL("/api/auth/sign-up/email", BASE_URL), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        origin: BASE_URL,
      },
      body: JSON.stringify({ name, email, password: PASSWORD }),
    }),
  );
}

/** Signs a user up through Better Auth and returns that browser's cookie. */
async function signUp(email: string = EMAIL): Promise<string> {
  return (await signUpAs(email)).cookie;
}

/** Signs a user up and returns their cookie and the ID Better Auth gave them. */
async function signUpAs(
  email: string,
  name: string = "Afsheen",
): Promise<{ cookie: string; userId: string }> {
  const response = await attemptSignUp(email, name);

  if (!response.ok) {
    throw new Error(`Sign-up failed: ${response.status} ${await response.text()}`);
  }

  const data = (await response.json()) as { user: { id: string } };
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  if (!cookie) throw new Error("Sign-up set no session cookie");
  return { cookie, userId: data.user.id };
}

/** Posts the create-company form as the signed-in browser would. */
function createCompanyRequest(
  cookie: string,
  name: string,
  origin: string = BASE_URL,
): Request {
  return new Request(new URL("/create-company", BASE_URL), {
    method: "POST",
    headers: {
      cookie,
      origin,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ name }).toString(),
  });
}

async function companiesOf(userId: string) {
  return db
    .select({
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
      role: member.role,
    })
    .from(member)
    .innerJoin(organization, eq(member.organizationId, organization.id))
    .where(eq(member.userId, userId))
    .orderBy(asc(organization.name));
}

// The schema is created once for the whole file; every test below shares this
// database, the same way one deployed Worker shares its D1 database.
beforeAll(applyAuthMigrations);

describe("company creation and the picker", () => {
  let cookie: string;
  let userId: string;
  let companyAId: string;
  let companyBId: string;

  beforeAll(async () => {
    cookie = await signUp();

    // The sign-up hook also created the user's personal company, which is
    // company A for this test.
    const users = await db.query.user.findMany();
    expect(users).toHaveLength(1);
    userId = users[0]!.id;

    const created = await handleCreateCompany(
      createCompanyRequest(cookie, NEW_COMPANY),
      auth,
      testEnv,
    );
    expect(created.status).toBe(303);
    expect(created.headers.get("location")).toBe(
      new URL("/choose-company?created=1", BASE_URL).toString(),
    );

    const companies = await companiesOf(userId);
    expect(companies).toHaveLength(2);
    companyAId = companies.find((c) => c.name !== NEW_COMPANY)?.id ?? "";
    companyBId = companies.find((c) => c.name === NEW_COMPANY)?.id ?? "";
  });

  it("creates a second company with a different organization ID", () => {
    expect(companyAId).not.toBe("");
    expect(companyBId).not.toBe("");
    expect(companyBId).not.toBe(companyAId);
  });

  it("makes the signed-in user the new company's owner, which counts as admin", async () => {
    const companies = await companiesOf(userId);
    const companyB = companies.find((c) => c.id === companyBId);
    expect(companyB?.role).toBe("owner");
    expect(toCompanyRole(companyB?.role)).toBe("admin");
  });

  it("lists both companies on /choose-company", async () => {
    const response = await handleChooseCompany(
      new Request(new URL("/choose-company", BASE_URL), {
        headers: { cookie },
      }),
      auth,
      testEnv,
    );
    expect(response.status).toBe(200);
    const page = await response.text();
    expect(page).toContain(NEW_COMPANY);
    expect(page).toContain(companyAId);
    expect(page).toContain(companyBId);
  });

  it("leaves the first company untouched", async () => {
    const companies = await companiesOf(userId);
    const companyA = companies.find((c) => c.id === companyAId);
    expect(companyA?.name).toBe("afsheen's company");
    expect(companyA?.role).toBe("admin");
    expect(companyA?.slug).toBe(`company-${userId}`);
  });

  it("keeps the session's active company unchanged", async () => {
    const rows = await db
      .select({ activeOrganizationId: session.activeOrganizationId })
      .from(session)
      .where(eq(session.userId, userId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.activeOrganizationId ?? null).not.toBe(companyBId);
  });

  it("lets the user choose the new company for the next connection", async () => {
    const response = await handleChooseCompany(
      new Request(new URL("/choose-company", BASE_URL), {
        method: "POST",
        headers: {
          cookie,
          origin: BASE_URL,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ orgId: companyBId }).toString(),
      }),
      auth,
      testEnv,
    );
    expect(response.status).toBe(200);

    const rows = await db
      .select({ activeOrganizationId: session.activeOrganizationId })
      .from(session)
      .where(eq(session.userId, userId));
    expect(rows[0]?.activeOrganizationId).toBe(companyBId);
  });
});

describe("create-company guards", () => {
  it("refuses an unauthenticated request", async () => {
    const response = await handleCreateCompany(
      new Request(new URL("/create-company", BASE_URL)),
      auth,
      testEnv,
    );
    expect(response.status).toBe(401);
  });

  it("refuses a form posted from another site", async () => {
    const cookie = await signUp("cross-site@example.com");
    const before = await db.select({ id: organization.id }).from(organization);

    const response = await handleCreateCompany(
      createCompanyRequest(cookie, NEW_COMPANY, "https://evil.example"),
      auth,
      testEnv,
    );
    expect(response.status).toBe(403);

    const after = await db.select({ id: organization.id }).from(organization);
    expect(after).toHaveLength(before.length);
  });

  it("rejects an empty name", async () => {
    const cookie = await signUp("empty-name@example.com");
    const response = await handleCreateCompany(
      createCompanyRequest(cookie, "   "),
      auth,
      testEnv,
    );
    expect(response.status).toBe(400);
  });
});

describe("one company per account", () => {
  it("gives two accounts with the same name separate companies", async () => {
    const first = await signUpAs("afsheen1@example.com", "Afsheen");
    const second = await signUpAs("afsheen2@example.com", "Afsheen");

    expect(first.userId).not.toBe(second.userId);

    const firstCompanies = await companiesOf(first.userId);
    const secondCompanies = await companiesOf(second.userId);

    expect(firstCompanies).toHaveLength(1);
    expect(secondCompanies).toHaveLength(1);
    expect(firstCompanies[0]?.id).toBe(`company-${first.userId}`);
    expect(secondCompanies[0]?.id).toBe(`company-${second.userId}`);
    expect(firstCompanies[0]?.id).not.toBe(secondCompanies[0]?.id);
    // The email, not the shared display name, labels the company, so the
    // picker can tell the two apart.
    expect(firstCompanies[0]?.name).toBe("afsheen1's company");
    expect(secondCompanies[0]?.name).toBe("afsheen2's company");
  });

  it("refuses a second account with an email that is already registered", async () => {
    await signUpAs("duplicate@example.com", "Afsheen");
    const before = await db.select({ id: organization.id }).from(organization);

    const response = await attemptSignUp("duplicate@example.com", "Afsheen");
    expect(response.status).toBe(422);
    expect((await response.text()).toLowerCase()).toContain("email");

    const after = await db.select({ id: organization.id }).from(organization);
    expect(after).toHaveLength(before.length);
  });
});
