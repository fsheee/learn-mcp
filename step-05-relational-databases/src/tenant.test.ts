import { describe, expect, it } from "vitest";
import { pickMembership, toCompanyRole } from "./tenant";

// These tests exercise the pure decisions the tenant resolver makes, without a
// database: which role a Better Auth organization role maps to, and which
// company a request acts for. The database reads around them are covered by
// the notes and cross-tenant tests.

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

  it("returns the only membership when the user belongs to one company", () => {
    expect(pickMembership([acme], null)).toBe(acme);
    // A stale active-organization value must not override the only real one.
    expect(pickMembership([acme], "org_globex")).toBe(acme);
  });

  it("returns the company the session chose when there are several", () => {
    expect(pickMembership([acme, globex], "org_globex")).toBe(globex);
    expect(pickMembership([acme, globex], "org_acme")).toBe(acme);
  });

  it("fails closed when the user belongs to several companies and chose none", () => {
    expect(() => pickMembership([acme, globex], null)).toThrow();
    expect(() => pickMembership([acme, globex], undefined)).toThrow();
  });

  it("fails closed when the chosen company is not one the user belongs to", () => {
    expect(() => pickMembership([acme, globex], "org_initech")).toThrow();
  });

  it("fails closed when the user belongs to no company", () => {
    expect(() => pickMembership([], "org_acme")).toThrow();
  });
});
