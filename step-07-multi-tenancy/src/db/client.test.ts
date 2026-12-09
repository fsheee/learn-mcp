import { describe, expect, it } from "vitest";
import {
  resolveConnectionString,
  resolveDatabaseConnectionString,
  resolveOptionalConnectionString,
} from "./connection";
import { bindingForTier } from "./tenantRouter";

describe("resolveConnectionString", () => {
  it("prefers the shared Hyperdrive connection in the Worker", () => {
    expect(
      resolveConnectionString(
        {
          HYPERDRIVE: { connectionString: "postgres://hyperdrive.example/db" },
          DATABASE_URL: "postgres://local.example/db",
        },
        "HYPERDRIVE",
      ),
    ).toBe("postgres://hyperdrive.example/db");
  });

  it("uses DATABASE_URL for local development without a Hyperdrive binding", () => {
    expect(
      resolveConnectionString(
        { DATABASE_URL: "postgres://local.example/db" },
        "HYPERDRIVE",
      ),
    ).toBe("postgres://local.example/db");
  });

  it("keeps the enterprise connection separate from the shared one", () => {
    expect(
      resolveConnectionString(
        {
          HYPERDRIVE: { connectionString: "postgres://shared.example/db" },
          HYPERDRIVE_ENTERPRISE: {
            connectionString: "postgres://enterprise.example/db",
          },
        },
        "HYPERDRIVE_ENTERPRISE",
      ),
    ).toBe("postgres://enterprise.example/db");
  });

  it("uses ENTERPRISE_DATABASE_URL locally", () => {
    expect(
      resolveConnectionString(
        { ENTERPRISE_DATABASE_URL: "postgres://enterprise-local.example/db" },
        "HYPERDRIVE_ENTERPRISE",
      ),
    ).toBe("postgres://enterprise-local.example/db");
  });

  it("fails clearly when neither shared connection is configured", () => {
    expect(() => resolveConnectionString({}, "HYPERDRIVE")).toThrow(
      "HYPERDRIVE binding or DATABASE_URL not set",
    );
  });

  it("fails clearly when the enterprise connection is missing", () => {
    expect(() => resolveConnectionString({}, "HYPERDRIVE_ENTERPRISE")).toThrow(
      "HYPERDRIVE_ENTERPRISE binding or ENTERPRISE_DATABASE_URL not set",
    );
  });

  it("returns null for an optional enterprise connection", () => {
    expect(resolveOptionalConnectionString({}, "HYPERDRIVE_ENTERPRISE")).toBeNull();
  });

  it("keeps the Step 06 shared helper working", () => {
    expect(
      resolveDatabaseConnectionString({
        DATABASE_URL: "postgres://local.example/db",
      }),
    ).toBe("postgres://local.example/db");
  });
});

describe("bindingForTier", () => {
  it("routes shared companies to the shared Hyperdrive config", () => {
    expect(bindingForTier("shared")).toBe("HYPERDRIVE");
  });

  it("routes enterprise companies to their own Hyperdrive config", () => {
    expect(bindingForTier("enterprise")).toBe("HYPERDRIVE_ENTERPRISE");
  });

  it("fails closed for an unknown tier", () => {
    expect(() => bindingForTier("dedicated" as never)).toThrow(
      "Unknown tenant isolation tier",
    );
  });
});
