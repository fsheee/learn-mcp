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
