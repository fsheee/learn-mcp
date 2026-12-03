import { describe, expect, it } from "vitest";
import { sameOrigin } from "./index";

/**
 * The same-origin check guards the sign-in, sign-up and consent forms.
 * Requests without an Origin header (Claude Desktop, ChatGPT, curl) must pass;
 * a browser form posted from another site must not.
 */

const serverOrigin = "https://learn-mcp-step-04.example.workers.dev";

function createRequest(url: string, origin?: string): Request {
  const request = new Request(url, { method: "POST" });
  if (origin === undefined) return request;
  const headers = new Headers(request.headers);
  headers.set("origin", origin);
  return new Request(request, { headers });
}

describe("sameOrigin", () => {
  it("allows a request with no Origin header (AI clients)", () => {
    const request = createRequest(`${serverOrigin}/sign-up`);
    expect(sameOrigin(request)).toBe(serverOrigin);
  });

  it("allows a request with a matching Origin header (same-site form)", () => {
    const request = createRequest(`${serverOrigin}/sign-up`, serverOrigin);
    expect(sameOrigin(request)).toBe(serverOrigin);
  });

  it("rejects a browser form from another site", () => {
    const request = createRequest(`${serverOrigin}/sign-up`, "https://evil.example.com");
    expect(sameOrigin(request)).toBeNull();
  });

  it("rejects a differently cased Origin header", () => {
    // Browsers serialise the header in lowercase, so an odd casing is not the
    // origin the page was served from.
    const request = createRequest(
      `${serverOrigin}/sign-up`,
      "HTTPS://LEARN-MCP-STEP-04.EXAMPLE.WORKERS.DEV",
    );
    expect(sameOrigin(request)).toBeNull();
  });

  it("rejects a subdomain as a different origin", () => {
    const request = createRequest(
      `${serverOrigin}/sign-up`,
      "https://sub.learn-mcp-step-04.example.workers.dev",
    );
    expect(sameOrigin(request)).toBeNull();
  });

  it("ignores the path and query when comparing", () => {
    const request = createRequest(`${serverOrigin}/sign-up?oauth_query=xyz`, serverOrigin);
    expect(sameOrigin(request)).toBe(serverOrigin);
  });
});
