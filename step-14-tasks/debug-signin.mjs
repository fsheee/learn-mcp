const BASE = "https://learn-mcp-step-14.fsheekhi.workers.dev";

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

const ORIG = process.env.ORIG;
const PASSWORD = process.env.PASSWORD;

async function json(path, body, opts = {}) {
  const res = await fetch(BASE + path, {
    method: "POST",
    headers: { cookie: cookieHeader(), "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
    ...opts,
  });
  collectCookies(res);
  const text = await res.text();
  let parsed = text;
  try { parsed = JSON.parse(text); } catch {}
  console.log(path, "->", res.status, JSON.stringify(parsed).slice(0, 1200));
  return { status: res.status, parsed, headers: Object.fromEntries(res.headers) };
}

async function main() {
  // 1. Sign in
  const r = await json("/api/auth/sign-in/email", { email: ORIG, password: PASSWORD, rememberMe: false });
  console.log("cookies now:", cookieHeader());
  if (r.status >= 400) { console.log("SIGN-IN FAILED"); process.exit(1); }

  // 2. Authorize again
  const params = new URLSearchParams();
  params.set("client_id", "https://claude.ai/oauth/mcp-oauth-client-metadata");
  params.set("redirect_uri", "https://claude.ai/api/mcp/auth_callback");
  params.set("response_type", "code");
  params.set("scope", "openid profile email");
  params.set("state", "st1");
  params.set("code_challenge", "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWVeMfI9VPHog");
  params.set("code_challenge_method", "S256");
  params.set("resource", "https://learn-mcp-step-14.fsheekhi.workers.dev/mcp");

  const res = await fetch(BASE + "/api/auth/oauth2/authorize?" + params, {
    headers: { cookie: cookieHeader(), accept: "text/html,application/json" },
    redirect: "manual",
  });
  console.log("authorize ->", res.status, res.headers.get("location"));
  collectCookies(res);
  const text = await res.text();
  console.log("authorize body:", text.slice(0, 1000));
}

main().catch((e) => { console.error("ERR", e); process.exit(1); });
