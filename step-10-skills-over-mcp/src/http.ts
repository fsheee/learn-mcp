/**
 * Small HTTP helpers shared by the OAuth pages and the company pages.
 *
 * `sameOrigin` guards every browser form we render. Requests from an AI client
 * (Claude Desktop, ChatGPT, curl) have no Origin header and must pass; a form
 * posted from another site must not, because it would let that site act with
 * the user's session cookie.
 */

export function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

/**
 * Returns the request's origin when the POST came from this site, or null when
 * a browser sent a different Origin (a cross-site form).
 */
export function sameOrigin(request: Request): string | null {
  const origin = new URL(request.url).origin;
  const sent = request.headers.get("origin");
  return sent && sent !== origin ? null : origin;
}

/**
 * The origin of a configured URL, with any path removed.
 *
 * Better Auth roots every route at its `baseURL` and appends its own base path
 * (`/api/auth`) only when the configured value has no path of its own. A base
 * URL that ends in `/mcp` therefore moves authorize, token, register and the
 * discovery documents under `/mcp`, where this Worker hands the request to the
 * MCP handler and answers 404. Only the origin belongs in that setting, so
 * normalise it instead of trusting whatever the deployment holds.
 */
export function baseUrlOrigin(value: string): string {
  return new URL(value).origin;
}
