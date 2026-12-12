import { describe, expect, it } from "vitest";
import { baseUrlOrigin, sameOrigin } from "./http";

/**
 * The base URL must never carry a path.
 *
 * Better Auth appends `/api/auth` only to a pathless base URL; a value ending
 * in `/mcp` moves the OAuth endpoints under the MCP route, which answers 404.
 * A stale `BETTER_AUTH_URL` secret can shadow the var in wrangler.jsonc, so
 * `createAuth` normalises the value. These cases pin that behaviour.
 */

describe("baseUrlOrigin", () => {
  it("drops a path that would move the OAuth endpoints under /mcp", () => {
    expect(baseUrlOrigin("https://learn-mcp-step-10.fsheekhi.workers.dev/mcp")).toBe(
      "https://learn-mcp-step-10.fsheekhi.workers.dev",
    );
  });

  it("drops a trailing slash", () => {
    expect(baseUrlOrigin("https://learn-mcp-step-10.fsheekhi.workers.dev/")).toBe(
      "https://learn-mcp-step-10.fsheekhi.workers.dev",
    );
  });

  it("keeps a pathless base URL unchanged", () => {
    expect(baseUrlOrigin("https://learn-mcp-step-10.fsheekhi.workers.dev")).toBe(
      "https://learn-mcp-step-10.fsheekhi.workers.dev",
    );
  });

  it("keeps the port of a local development URL", () => {
    expect(baseUrlOrigin("http://localhost:8787/mcp")).toBe("http://localhost:8787");
  });
});

describe("sameOrigin", () => {
  const request = (origin?: string) =>
    new Request("https://example.com/sign-in", {
      method: "POST",
      headers: origin ? { origin } : {},
    });

  it("passes a request with no Origin header, such as an AI client", () => {
    expect(sameOrigin(request())).toBe("https://example.com");
  });

  it("passes a same-origin form", () => {
    expect(sameOrigin(request("https://example.com"))).toBe("https://example.com");
  });

  it("refuses a cross-site form", () => {
    expect(sameOrigin(request("https://evil.example"))).toBeNull();
  });
});
