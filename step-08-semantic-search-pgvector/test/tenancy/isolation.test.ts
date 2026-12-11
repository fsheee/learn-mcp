import { describe, expect, it } from "vitest";
import { ForbiddenError, assertAdmin } from "../../src/notes";
import {
  getCompanySettings,
  updateCompanySettings,
  updateCompanySettingsSchema,
} from "../../src/companySettings";
import { inviteMemberSchema, removeMemberSchema } from "../../src/companyMembers";
import { getCustomer, getOrder } from "../../src/tools/sales";
import {
  EMBEDDING_DIMENSIONS,
  searchPolicyByVector,
} from "../../src/tools/semanticSearch";
import {
  pickMembership,
  tenantKey,
  tenantObjectName,
  toCompanyRole,
} from "../../src/tenant";
import {
  COMPANY_SETTINGS_RESOURCE_URI,
  SCHEMA_RESOURCE_URI,
} from "../../src/resources";
import { context, createFakeKv, createFakeTenantRunner } from "./fakes";

/**
 * The offline cross-tenant suite.
 *
 * Two companies, one shared-tier and one enterprise-tier, act through the same
 * tools. Every attempt by one company to reach the other must fail. The fake
 * database enforces the tenant boundary the way row-level security does, and
 * `npm run test:tenant-isolation` proves the same rules against PostgreSQL.
 */

// Both companies' passages use the same vector, so a search would find both if
// row-level security ever let one company's rows through. Only the tenant
// filter keeps them apart, which is exactly what these tests check.
const unitVector = Array.from({ length: EMBEDDING_DIMENSIONS }, (_, index) =>
  index === 0 ? 1 : 0,
);

const seed = {
  org_alpha: {
    settings: {
      org_id: "org_alpha",
      currency: "USD",
      fiscal_year_start_month: 1,
      sales_threshold: 1000,
      updated_at: new Date("2026-01-01T00:00:00Z"),
      updated_by: "user_alpha",
    },
    orders: [
      {
        id: "order-alpha",
        org_id: "org_alpha",
        customer_id: "1",
        customer_name: "Acme Supply",
        status: "confirmed",
        order_date: "2026-11-01T12:00:00Z",
        sales_rep: "Sam Lee",
        total_amount: "25.00",
        item_count: 1,
      },
    ],
    orderItems: [
      {
        org_id: "org_alpha",
        order_id: "order-alpha",
        product_id: "10",
        product_name: "Widget",
        sku: "W-1",
        category: "tools",
        quantity: 1,
        unit_price: "25.00",
        line_total: "25.00",
      },
    ],
    customers: [
      {
        id: "1",
        org_id: "org_alpha",
        name: "Acme Supply",
        email: "acme@example.com",
        phone: null,
        city: "Austin",
        tier: "standard",
        created_at: "2026-01-01T00:00:00Z",
      },
    ],
    products: [
      {
        id: "10",
        org_id: "org_alpha",
        name: "Widget",
        sku: "W-1",
        category: "tools",
        price: 25,
      },
    ],
    policyPassages: [
      {
        org_id: "org_alpha",
        document: "Sales policy",
        path: "stockroom://step-08/company-a/sales-policy",
        line: 1,
        content: "Maximum 10% discount for orders under $500.",
        embedding: unitVector,
      },
    ],
  },
  org_beta: {
    settings: {
      org_id: "org_beta",
      currency: "EUR",
      fiscal_year_start_month: 4,
      sales_threshold: 5000,
      updated_at: new Date("2026-02-01T00:00:00Z"),
      updated_by: "user_beta",
    },
    orders: [
      {
        id: "order-beta",
        org_id: "org_beta",
        customer_id: "2",
        customer_name: "Globex",
        status: "confirmed",
        order_date: "2026-11-02T12:00:00Z",
        sales_rep: "Alex Kim",
        total_amount: "99.00",
        item_count: 1,
      },
    ],
    orderItems: [
      {
        org_id: "org_beta",
        order_id: "order-beta",
        product_id: "20",
        product_name: "Gadget",
        sku: "G-2",
        category: "tools",
        quantity: 1,
        unit_price: "99.00",
        line_total: "99.00",
      },
    ],
    customers: [
      {
        id: "2",
        org_id: "org_beta",
        name: "Globex",
        email: "globex@example.com",
        phone: null,
        city: "Berlin",
        tier: "premium",
        created_at: "2026-02-01T00:00:00Z",
      },
    ],
    products: [
      {
        id: "20",
        org_id: "org_beta",
        name: "Gadget",
        sku: "G-2",
        category: "tools",
        price: 99,
      },
    ],
    policyPassages: [
      {
        org_id: "org_beta",
        document: "Sales policy",
        path: "stockroom://step-08/company-b/sales-policy",
        line: 1,
        content: "Maximum 5% discount for all customers.",
        embedding: unitVector,
      },
    ],
  },
};

const { runner } = createFakeTenantRunner(seed);
const alpha = context("org_alpha", "user_alpha", "admin");
const beta = context("org_beta", "user_beta", "admin");

describe("cross-tenant reads", () => {
  it("does not return another company's order for a guessed ID", async () => {
    const order = await runner(alpha, ({ query }) =>
      getOrder(query, alpha.orgId, { orderId: "order-beta" }),
    );
    expect(order).toBeNull();
  });

  it("does not return another company's customer for a guessed ID", async () => {
    const customer = await runner(alpha, ({ query }) =>
      getCustomer(query, alpha.orgId, { customerId: "2" }),
    );
    expect(customer).toBeNull();
  });

  it("returns the caller's own order, so the guard is not simply broken", async () => {
    const order = await runner(alpha, ({ query }) =>
      getOrder(query, alpha.orgId, { orderId: "order-alpha" }),
    );
    expect(order?.id).toBe("order-alpha");
    expect(order?.customerName).toBe("Acme Supply");
  });

  it("still sees only the current company when a query has no tenant filter", async () => {
    // This is the planted "WHERE clause removed" bug at the database boundary:
    // the application query is unscoped, and the fake RLS must still hide the
    // other company. The live matrix runs the same idea against PostgreSQL.
    const rows = await runner(alpha, ({ query }) =>
      query('SELECT * FROM public."order"'),
    );
    expect(rows).toHaveLength(1);
    expect(rows.every((row) => row.org_id === "org_alpha")).toBe(true);
  });
});

describe("cross-tenant policy search", () => {
  it("gives each company its own rule and never another company's passage", async () => {
    const alphaResult = await runner(alpha, ({ query }) =>
      searchPolicyByVector(query, alpha.orgId, unitVector, 0.5),
    );
    expect(alphaResult.abstained).toBe(false);
    expect(alphaResult.passages).toHaveLength(1);
    expect(alphaResult.passages[0]).toMatchObject({
      path: "stockroom://step-08/company-a/sales-policy",
      line: 1,
    });
    expect(alphaResult.passages[0]?.content).toContain("Maximum 10% discount");
    expect(
      alphaResult.passages.some((passage) =>
        passage.content.includes("Maximum 5% discount"),
      ),
    ).toBe(false);

    const betaResult = await runner(beta, ({ query }) =>
      searchPolicyByVector(query, beta.orgId, unitVector, 0.5),
    );
    expect(betaResult.passages).toHaveLength(1);
    expect(betaResult.passages[0]?.content).toContain("Maximum 5% discount");
    expect(
      betaResult.passages.some((passage) =>
        passage.content.includes("Maximum 10% discount"),
      ),
    ).toBe(false);
  });

  it("refuses a search whose company argument disagrees with the transaction", async () => {
    const result = await runner(alpha, ({ query }) =>
      searchPolicyByVector(query, beta.orgId, unitVector, 0.5),
    );
    expect(result.abstained).toBe(true);
    expect(result.passages).toEqual([]);
  });
});

describe("per-company settings and KV", () => {
  it("keys the cache by company and never shares an entry", async () => {
    const { kv, store } = createFakeKv();

    const alphaResult = await getCompanySettings(
      { SETTINGS_KV: kv },
      alpha,
      runner,
    );
    const betaResult = await getCompanySettings(
      { SETTINGS_KV: kv },
      beta,
      runner,
    );

    expect(alphaResult.settings.currency).toBe("USD");
    expect(betaResult.settings.currency).toBe("EUR");
    expect(alphaResult.cacheScope).toBe("private");
    expect(betaResult.cacheScope).toBe("private");
    expect(tenantKey(alpha, "settings")).toBe("org:org_alpha:settings");
    expect(tenantKey(beta, "settings")).toBe("org:org_beta:settings");
    expect(store.has(tenantKey(alpha, "settings"))).toBe(true);
    expect(store.has(tenantKey(beta, "settings"))).toBe(true);
  });

  it("clears only the updating company's cache", async () => {
    const { kv, store } = createFakeKv();

    await getCompanySettings({ SETTINGS_KV: kv }, alpha, runner);
    await getCompanySettings({ SETTINGS_KV: kv }, beta, runner);

    await updateCompanySettings(
      { SETTINGS_KV: kv },
      alpha,
      { currency: "GBP" },
      runner,
    );

    expect(store.has(tenantKey(alpha, "settings"))).toBe(false);
    expect(store.has(tenantKey(beta, "settings"))).toBe(true);

    const betaAgain = await getCompanySettings(
      { SETTINGS_KV: kv },
      beta,
      runner,
    );
    expect(betaAgain.settings.currency).toBe("EUR");
  });

  it("refuses a member's settings update with a 403-style error", async () => {
    const { kv } = createFakeKv();
    const member = context("org_alpha", "member_alpha", "member");

    await expect(
      updateCompanySettings(
        { SETTINGS_KV: kv },
        member,
        { currency: "GBP" },
        runner,
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("company membership", () => {
  it("refuses a company the user does not belong to", () => {
    expect(() =>
      pickMembership([{ organizationId: "org_beta" }], "org_alpha"),
    ).toThrow("no longer a member");
  });

  it("refuses a removed member whose token still names the company", () => {
    expect(() => pickMembership([], "org_alpha")).toThrow();
  });

  it("treats a demoted admin as a member and refuses admin tools", () => {
    expect(toCompanyRole("member")).toBe("member");
    const demoted = { ...alpha, role: "member" as const };
    expect(() => assertAdmin(demoted)).toThrow(ForbiddenError);
  });

  it("does not accept a company or user ID in a company tool argument", () => {
    expect(
      updateCompanySettingsSchema.safeParse({
        orgId: "org_beta",
        currency: "EUR",
      }).success,
    ).toBe(false);
    expect(
      inviteMemberSchema.safeParse({
        email: "new@example.com",
        orgId: "org_beta",
      }).success,
    ).toBe(false);
    expect(
      removeMemberSchema.safeParse({
        email: "new@example.com",
        userId: "user_beta",
      }).success,
    ).toBe(false);

    // The same schemas accept the real arguments, so the guard is not simply
    // rejecting everything.
    expect(
      updateCompanySettingsSchema.safeParse({ currency: "EUR" }).success,
    ).toBe(true);
    expect(
      inviteMemberSchema.safeParse({ email: "new@example.com" }).success,
    ).toBe(true);
    expect(
      removeMemberSchema.safeParse({ email: "new@example.com" }).success,
    ).toBe(true);
  });
});

describe("tenant-scoped names", () => {
  it("keeps the company out of resource URIs", () => {
    expect(COMPANY_SETTINGS_RESOURCE_URI).toBe("company://settings");
    expect(SCHEMA_RESOURCE_URI).toBe("schema://tables");
    expect(COMPANY_SETTINGS_RESOURCE_URI).not.toMatch(/org_|user_/);
    expect(COMPANY_SETTINGS_RESOURCE_URI).not.toBe(
      "company://org_beta/settings",
    );
  });

  it("names per-user objects with both the company and the user", () => {
    expect(tenantObjectName(alpha)).toBe("org:org_alpha:user:user_alpha");
    expect(tenantObjectName(beta)).toBe("org:org_beta:user:user_beta");
    expect(tenantObjectName(alpha)).not.toBe(tenantObjectName(beta));
  });
});
