import { describe, expect, it } from "vitest";
import { resolveDatabaseConnectionString } from "./connection";

describe("resolveDatabaseConnectionString", () => {
  it("prefers the Hyperdrive connection in the Worker", () => {
    expect(
      resolveDatabaseConnectionString({
        HYPERDRIVE: { connectionString: "postgres://hyperdrive.example/db" },
        DATABASE_URL: "postgres://local.example/db",
      }),
    ).toBe("postgres://hyperdrive.example/db");
  });

  it("uses DATABASE_URL for local development without a Hyperdrive binding", () => {
    expect(
      resolveDatabaseConnectionString({
        DATABASE_URL: "postgres://local.example/db",
      }),
    ).toBe("postgres://local.example/db");
  });

  it("fails clearly when neither connection is configured", () => {
    expect(() => resolveDatabaseConnectionString({})).toThrow(
      "HYPERDRIVE binding or DATABASE_URL not set",
    );
  });
});
