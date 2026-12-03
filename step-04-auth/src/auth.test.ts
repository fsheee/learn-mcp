import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource } from "./auth";

/**
 * The Client ID Metadata Document fetcher is security-sensitive: a redirect
 * would let the document come from a host the client ID never named. These
 * tests pin the two halves of that rule — every redirect status is refused,
 * and a 304 Not Modified (Better Auth's cache revalidation) is allowed.
 */

function stubFetch(status: number) {
  const calls: Array<RequestInit | undefined> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(init);
      // 304 must not carry a body, so pass null for it.
      return new Response(status === 304 ? null : "{}", { status });
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchClientMetadataResource", () => {
  it.each([301, 302, 303, 307, 308])("refuses HTTP %i", async (status) => {
    stubFetch(status);
    await expect(
      fetchClientMetadataResource("https://client.example/oauth/client.json"),
    ).rejects.toThrow(`Refusing to follow HTTP ${status}`);
  });

  it("allows 304 Not Modified so cached documents can be revalidated", async () => {
    stubFetch(304);
    const response = await fetchClientMetadataResource(
      "https://client.example/oauth/client.json",
    );
    expect(response.status).toBe(304);
  });

  it("returns a normal 200 document", async () => {
    stubFetch(200);
    const response = await fetchClientMetadataResource(
      "https://client.example/oauth/client.json",
    );
    expect(response.status).toBe(200);
  });

  it("asks fetch not to follow redirects itself", async () => {
    const calls = stubFetch(200);
    await fetchClientMetadataResource("https://client.example/oauth/client.json");
    expect(calls[0]?.redirect).toBe("manual");
  });
});
