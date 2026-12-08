import { describe, expect, it } from "vitest";
import { Pool } from "pg";
import { closePool, getPool, initPool, withRequestPool } from "./pool";

const connectionString = "postgres://user:pass@127.0.0.1:5432/test";

describe("request-scoped pool", () => {
  it("binds one pool for the request and restores the outer context", async () => {
    await closePool();

    let inside: Pool | undefined;
    let initialized: Pool | undefined;
    await withRequestPool(
      connectionString,
      async () => {
        inside = getPool();
        // createServer's initDb must reuse the request's pool, not replace it.
        initialized = initPool({ DATABASE_URL: connectionString });
      },
      (promise) => void promise,
    );

    expect(inside).toBeInstanceOf(Pool);
    expect(initialized).toBe(inside);
    // Outside the request there is no pool, so a later request cannot reuse it.
    expect(() => getPool()).toThrow(/not initialized/i);
  });

  it("keeps concurrent requests apart", async () => {
    const pools: Pool[] = [];
    await Promise.all(
      ["a", "b"].map((name) =>
        withRequestPool(
          `postgres://${name}@127.0.0.1:5432/${name}`,
          async () => {
            pools.push(getPool());
            await new Promise((resolve) => setTimeout(resolve, 5));
          },
          (promise) => void promise,
        ),
      ),
    );

    expect(pools).toHaveLength(2);
    expect(pools[0]).not.toBe(pools[1]);
  });
});
