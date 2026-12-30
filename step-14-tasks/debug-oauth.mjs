const BASE = "https://learn-mcp-step-14.fsheekhi.workers.dev";
const CLAUDE_MCP_URL = "https://learn-mcp-step-14.fsheekhi.workers.dev/mcp";

const cookies = new Map();
function cookieHeader() { return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; "); }
function collectCookies(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get("set-cookie")].filter(Boolean);
  for (const c of raw) {
    const first = c.split(";")[0];
    const idx = first.indexOf("=");
    if (idx > 0) cookies.set(first.slice(0, idx).trim(), first.slice(idx + 1).trim());
  }
}

async function main() {
  // 1. Prime session cookie
  let res = await fetch(BASE + "/mcp", { headers: { accept: "application/json" } });
  console.log("GET /mcp ->", res.status);
  collectCookies(res);
  console.log("cookies after prime:", cookieHeader());

  // 2. Authorize with real Claude CIMD client_id
  const params = new URLSearchParams();
  params.set("client_id", "https://claude.ai/oauth/mcp-oauth-client-metadata");
  params.set("redirect_uri", "https://claude.ai/api/mcp/auth_callback");
  params.set("response_type", "code");
  params.set("scope", "openid profile email");
  params.set("state", "st1");
  params.set("code_challenge", "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWVeMfI9VPHog");
  params.set("code_challenge_method", "S256");
  params.set("resource", CLAUDE_MCP_URL);

  res = await fetch(BASE + "/api/auth/oauth2/authorize?" + params, {
    headers: { cookie: cookieHeader(), accept: "text/html,application/json" },
    redirect: "manual",
  });
  console.log("authorize ->", res.status, res.headers.get("location"), res.headers.get("content-type"));
  collectCookies(res);
  if ([301, 302, 303, 307, 308].includes(res.status)) {
    console.log("redirect to:", res.headers.get("location"));
    return;
  }
  const body = await res.text();
  console.log("authorize body (first 1500):", body.slice(0, 1500));
}

main().catch((e) => { console.error("ERR", e); process.exit(1); });
