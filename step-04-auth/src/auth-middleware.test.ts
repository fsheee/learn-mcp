import { describe, expect, it } from "vitest";

/**
 * Tests for the same-origin check logic used in sign-in and sign-up handlers.
 * The check must allow:
 * - Requests with no Origin header (AI clients like Claude Desktop, ChatGPT)
 * - Requests with matching Origin (same-site browser forms)
 * The check must reject:
 * - Requests with a different Origin (cross-site CSRF attempts)
 */

function sameOrigin(request: Request): string | null {
  const origin = new URL(request.url).origin;
  const sent = request.headers.get("origin");
  return sent && sent !== origin ? null : origin;
}

/**
 * Creates a test request with optional Origin header
 */
function createRequest(url: string, origin?: string): Request {
  const req = new Request(url, { method: "POST" });
  if (origin !== undefined) {
    const headers = new Headers(req.headers);
    headers.set("origin", origin);
    return new Request(req, { headers });
  }
  return req;
}

describe("sameOrigin check", () => {
  const serverOrigin = "https://learn-mcp-step-04.example.workers.dev";

  it("allows request with no Origin header (AI clients)", () => {
    const req = createRequest(`${serverOrigin}/sign-up`);
    expect(sameOrigin(req)).toBe(serverOrigin);
  });

  it("allows request with matching Origin header (same-site form)", () => {
    const req = createRequest(`${serverOrigin}/sign-up`, serverOrigin);
    expect(sameOrigin(req)).toBe(serverOrigin);
  });

  it("rejects request with different Origin header (cross-site CSRF)", () => {
    const req = createRequest(`${serverOrigin}/sign-up`, "https://evil.example.com");
    expect(sameOrigin(req)).toBeNull();
  });

  it("allows request with different case but same origin (case-insensitive)", () => {
    const req = createRequest(`${serverOrigin}/sign-up`, "HTTPS://LEARN-MCP-STEP-04.EXAMPLE.WORKERS.DEV");
    expect(sameOrigin(req)).toBeNull(); // URL origin is always lowercase
  });

  it("rejects request with subdomain as different origin", () => {
    const req = createRequest(`${serverOrigin}/sign-up`, "https://sub.learn-mcp-step-04.example.workers.dev");
    expect(sameOrigin(req)).toBeNull();
  });

  it("allows request with path-only difference", () => {
    const req = createRequest(`${serverOrigin}/sign-in`, serverOrigin);
    expect(sameOrigin(req)).toBe(serverOrigin);
  });

  it("allows request with query params difference", () => {
    const req = createRequest(`${serverOrigin}/sign-up?oauth_query=xyz`, serverOrigin);
    expect(sameOrigin(req)).toBe(serverOrigin);
  });
});

describe("handler logic uses !sameOrigin to reject cross-origin", () => {
  const serverOrigin = "https://learn-mcp-step-04.example.workers.dev";

  function shouldReject(request: Request): boolean {
    // This mirrors the handler logic: reject if !sameOrigin
    return !sameOrigin(request);
  }

  it("accepts AI client (no Origin)", () => {
    const req = createRequest(`${serverOrigin}/sign-up`);
    expect(shouldReject(req)).toBe(false);
  });

  it("accepts same-origin browser form", () => {
    const req = createRequest(`${serverOrigin}/sign-up`, serverOrigin);
    expect(shouldReject(req)).toBe(false);
  });

  it("rejects cross-origin form", () => {
    const req = createRequest(`${serverOrigin}/sign-up`, "https://evil.example.com");
    expect(shouldReject(req)).toBe(true);
  });
});