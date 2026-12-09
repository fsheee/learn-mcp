import { describe, expect, it } from "vitest";
import {
  pickMembership,
  tenantEnvelope,
  tenantKey,
  tenantObjectName,
  toCompanyRole,
} from "./tenant";

// These tests exercise the pure decisions the tenant resolver makes, without a
// database: which role a Better Auth organization role maps to, which company a
// request acts for, and the names every later store must use. The database
// reads around them are covered by the tenancy suite.

describe("toCompanyRole", () => {
  it("treats an owner as an admin, because an owner administers the company", () => {
    expect(toCompanyRole("owner")).toBe("admin");
  });

  it("treats an admin as an admin", () => {
    expect(toCompanyRole("admin")).toBe("admin");
  });

  it("treats a member as a member", () => {
    expect(toCompanyRole("member")).toBe("member");
  });

  it("gives an unfamiliar role the least privilege instead of trusting it", () => {
    expect(toCompanyRole("billing")).toBe("member");
    expect(toCompanyRole("")).toBe("member");
  });

  it("gives a missing role the least privilege", () => {
    expect(toCompanyRole(null)).toBe("member");
    expect(toCompanyRole(undefined)).toBe("member");
  });
});

describe("pickMembership", () => {
  const acme = { organizationId: "org_acme" };
  const globex = { organizationId: "org_globex" };

  it("returns the only membership when the user belongs to one company and chose none", () => {
    expect(pickMembership([acme], null)).toBe(acme);
    expect(pickMembership([acme], undefined)).toBe(acme);
  });

  it("returns the company the session chose when there are several", () => {
    expect(pickMembership([acme, globex], "org_globex")).toBe(globex);
    expect(pickMembership([acme, globex], "org_acme")).toBe(acme);
  });

  it("fails closed when the chosen company is no longer a membership", () => {
    // This is the removed-member case. Even one remaining membership must not
    // silently replace the company the token was issued for.
    expect(() => pickMembership([acme], "org_globex")).toThrow(
      "no longer a member",
    );
    expect(() => pickMembership([acme, globex], "org_initech")).toThrow(
      "no longer a member",
    );
  });

  it("fails closed when the user belongs to several companies and chose none", () => {
    expect(() => pickMembership([acme, globex], null)).toThrow();
    expect(() => pickMembership([acme, globex], undefined)).toThrow();
  });

  it("fails closed when the user belongs to no company", () => {
    expect(() => pickMembership([], null)).toThrow();
    expect(() => pickMembership([], "org_acme")).toThrow();
  });
});

describe("tenantKey", () => {
  const ctx = { orgId: "org_acme" };

  it("starts every key with the company", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:org_acme:settings");
  });

  it("keeps several parts in order", () => {
    expect(tenantKey(ctx, "user", "user_1", "draft")).toBe(
      "org:org_acme:user:user_1:draft",
    );
  });

  it("refuses a part that could pretend to be two parts", () => {
    expect(() => tenantKey(ctx, "settings:other")).toThrow("Invalid key part");
    expect(() => tenantKey(ctx, "")).toThrow("Invalid key part");
    expect(() => tenantKey(ctx, "../settings")).toThrow("Invalid key part");
  });
});

describe("tenantObjectName", () => {
  const ctx = { orgId: "org_acme", userId: "user_1" };

  it("names per-user state with both the company and the user", () => {
    expect(tenantObjectName(ctx)).toBe("org:org_acme:user:user_1");
  });

  it("names company-wide state with the company alone", () => {
    expect(tenantObjectName(ctx, "company")).toBe("org:org_acme");
  });
});

describe("tenantEnvelope", () => {
  it("carries the company, user and request", () => {
    expect(
      tenantEnvelope({
        orgId: "org_acme",
        userId: "user_1",
        requestId: "req_123",
      }),
    ).toEqual({
      orgId: "org_acme",
      userId: "user_1",
      requestId: "req_123",
    });
  });

  it("refuses an empty or malformed request ID", () => {
    expect(() =>
      tenantEnvelope({ orgId: "org_acme", userId: "user_1", requestId: "" }),
    ).toThrow("Invalid request ID");
    expect(() =>
      tenantEnvelope({
        orgId: "org_acme",
        userId: "user_1",
        requestId: "req:123",
      }),
    ).toThrow("Invalid request ID");
  });
});
