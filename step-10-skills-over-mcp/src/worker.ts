import { env } from "cloudflare:workers";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { createAuth } from "./auth";
import type { Auth } from "./auth";
import { consentPage, errorPage, signInPage, signUpPage, forgotPasswordPage, resetPasswordPage } from "./pages";
import { createServer } from "./server";
import { contextFromAuthInfo } from "./server";
import { resolveUserContext } from "./tenant";
import { initDb } from "./db/client";
import { html, sameOrigin } from "./http";
import { handleChooseCompany, handleAcceptInvitation } from "./companyPages";

/**
 * One handler for the whole Worker lifetime. `createMcpHandler` calls the
 * factory once per HTTP request, and the factory builds a fresh MCP server
 * from that request's verified token context. No request state lives here.
 */
const mcpHandler = createMcpHandler(
  (ctx) => {
    const userContext = contextFromAuthInfo(ctx.authInfo);
    // `env` from `cloudflare:workers` is the bindings for the request being
    // served, which is why the module-level handler can still reach KV and D1.
    return createServer(env as unknown as Env, userContext);
  },
  { legacy: "reject" }, // serve only the stateless 2026-07-28 protocol
);

/** The Worker's request handler, loaded lazily by `src/index.ts`. */
export type RequestHandler = (request: Request) => Promise<Response>;

/**
 * Better Auth's base path. Every auth route (sign-in, sign-up, authorize,
 * token, register, consent, jwks, its own discovery documents) is served under
 * it, and nothing else may be: routes under `/mcp` belong to the MCP handler,
 * which answers 404 for anything that is not an MCP request.
 */
const AUTH_BASE_PATH = "/api/auth";

/** The MCP endpoint. */
const MCP_PATH = "/mcp";

/**
 * Discovery documents are public and are read by browser-based clients too, so
 * they carry CORS headers. Better Auth does not add them itself.
 */
const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "content-type, authorization",
};

/**
 * Handles one HTTP request for the Worker.
 *
 * `src/index.ts` loads this module on the first request instead of at startup:
 * Better Auth, the MCP SDK, Drizzle and pg together are several megabytes of
 * code, and a Worker's top-level scope has about a second of CPU time before
 * Cloudflare refuses the upload. Evaluating them here keeps startup cheap.
 */
export async function handleRequest(request: Request): Promise<Response> {
  const workerEnv = env as unknown as Env;
  const url = new URL(request.url);
  const auth = createAuth(workerEnv);

  // Discovery documents published while BETTER_AUTH_URL carried a `/mcp` path
  // named the OAuth endpoints under /mcp. Clients cache discovery for up to a
  // day, so send those stale URLs to the real ones rather than answering 404.
  // A 308 keeps the method and body, which a token POST needs.
  if (url.pathname.startsWith(`${MCP_PATH}/oauth2/`)) {
    const target = new URL(
      AUTH_BASE_PATH + url.pathname.slice(MCP_PATH.length) + url.search,
      url.origin,
    );
    return Response.redirect(target.toString(), 308);
  }

  // Better Auth serves sign-up, sign-in, OAuth and the discovery documents
  // under its base path. One handler covers all of them.
  if (url.pathname.startsWith(`${AUTH_BASE_PATH}/`)) {
    return auth.handler(request);
  }

  // Clients look for the discovery documents at the host root, and for the
  // resource document at an RFC 9728 path-suffixed URL. They are public, so
  // they also answer the CORS preflight.
  if (url.pathname.startsWith("/.well-known/")) {
    return handleDiscovery(request, url, auth);
  }

  if (url.pathname === "/sign-in") {
    return handleSignIn(request, auth, workerEnv);
  }

  if (url.pathname === "/sign-up") {
    return handleSignUp(request, auth, workerEnv);
  }

  if (url.pathname === "/consent") {
    return handleConsent(request, auth, workerEnv);
  }

  if (url.pathname === "/forgot-password") {
    return handleForgotPassword(request, auth, workerEnv);
  }

  if (url.pathname === "/reset-password") {
    return handleResetPassword(request, auth, workerEnv);
  }

  if (url.pathname === "/choose-company") {
    return handleChooseCompany(request, auth, workerEnv);
  }

  if (url.pathname === "/accept-invitation") {
    return handleAcceptInvitation(request, auth, workerEnv);
  }

  if (url.pathname === "/mcp") {
    return handleMcp(request, workerEnv, auth);
  }

  return new Response("Not found", { status: 404 });
}

/**
 * Serves the OAuth discovery documents where clients look for them.
 *
 * Better Auth publishes them under its own base path
 * (`/api/auth/.well-known/...`), while RFC 8414 clients ask the host root.
 * Only the root spellings need rewriting: the path-inserted spellings
 * (`/.well-known/oauth-authorization-server/api/auth` and
 * `/.well-known/oauth-protected-resource/mcp`) already reach Better Auth and
 * are accepted there.
 */
async function handleDiscovery(
  request: Request,
  url: URL,
  auth: Auth,
): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  let target: string | null = null;
  if (
    url.pathname === "/.well-known/oauth-authorization-server" ||
    url.pathname === "/.well-known/openid-configuration"
  ) {
    target = `${AUTH_BASE_PATH}${url.pathname}${url.search}`;
  } else if (url.pathname.startsWith("/.well-known/oauth-protected-resource/")) {
    // The 401 from /mcp advertises this path-suffixed URL (RFC 9728); Better
    // Auth serves the same document at the root path.
    target = `/.well-known/oauth-protected-resource${url.search}`;
  }

  const forwarded = target ? new Request(new URL(target, request.url), request) : request;
  const response = await auth.handler(forwarded);

  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(CORS_HEADERS)) headers.set(name, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * The MCP endpoint. `requireMcpAuth` verifies the bearer token (signature,
 * issuer, audience, expiry), then we turn its subject into a company and role
 * before the request reaches any tool.
 */
async function handleMcp(request: Request, workerEnv: Env, auth: Auth): Promise<Response> {
  const guarded = requireMcpAuth(
    auth,
    async (req, claims) => {
      const userId = typeof claims.sub === "string" ? claims.sub : null;
      if (!userId) {
        return Response.json(
          { error: "invalid_token", error_description: "Token has no subject" },
          { status: 401 },
        );
      }

      let userContext;
      try {
        // Resolve the tenant before the MCP server is built: the tier comes
        // from the shared Neon registry, so the shared pool must exist first.
        initDb(workerEnv);
        // The token's `sid` claim names the session it was issued from. That
        // session records which company the user chose when they connected.
        const sessionId = typeof claims.sid === "string" ? claims.sid : null;
        userContext = await resolveUserContext(workerEnv, userId, sessionId);
      } catch (error) {
        // A user who was deleted after the token was issued, or a membership
        // state that cannot be resolved to one company, is refused rather than
        // guessing a tenant. Keep the reason in the logs: echoing database or
        // membership details to the client would leak internals.
        console.error("MCP tenant resolution failed", error);
        return Response.json(
          {
            error: "forbidden",
            error_description:
              "This account cannot be resolved to a company. Sign in again or ask your company admin.",
          },
          { status: 403 },
        );
      }

      return mcpHandler.fetch(req, {
        authInfo: {
          token: "",
          clientId: typeof claims.client_id === "string" ? claims.client_id : "",
          scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
          expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
          extra: { userContext },
        },
      });
    },
    { resource: new URL("/mcp", workerEnv.BETTER_AUTH_URL).toString() },
  );

  return guarded(request);
}

/** GET shows the form; POST signs the user in and continues the OAuth flow. */
async function handleSignIn(request: Request, auth: Auth, env: Env): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET") {
    return html(signInPage(url.search.slice(1)));
  }

  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const form = await request.formData();
  const email = String(form.get("email") ?? "");
  const password = String(form.get("password") ?? "");
  const oauthQuery = String(form.get("oauth_query") ?? "");

  if (!email || !password) {
    return html(signInPage(oauthQuery, "Enter your email and password."), 400);
  }

  // Better Auth refuses a POST with no Origin, and a cross-site form must not
  // be able to submit credentials here on the user's behalf.
  if (!sameOrigin(request)) {
    return html(errorPage("This form must be submitted from this site."), 403);
  }

  const response = await postToAuth(auth, request, "/api/auth/sign-in/email", env.BETTER_AUTH_URL, {
    email,
    password,
    oauth_query: oauthQuery,
  });

  return handleAuthResponse(response, oauthQuery, signInPage);
}

/** GET shows the sign-up form; POST creates the account and continues OAuth. */
async function handleSignUp(request: Request, auth: Auth, env: Env): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET") {
    return html(signUpPage(url.search.slice(1)));
  }

  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const form = await request.formData();
  const name = String(form.get("name") ?? "").trim();
  const email = String(form.get("email") ?? "").trim();
  const password = String(form.get("password") ?? "");
  const oauthQuery = String(form.get("oauth_query") ?? "");

  if (!name || !email || password.length < 8) {
    return html(
      signUpPage(oauthQuery, "Enter your name, email and a password of at least 8 characters."),
      400,
    );
  }

  if (!sameOrigin(request)) {
    return html(errorPage("This form must be submitted from this site."), 403);
  }

  const response = await postToAuth(auth, request, "/api/auth/sign-up/email", env.BETTER_AUTH_URL, {
    name,
    email,
    password,
    oauth_query: oauthQuery,
  });

  return handleAuthResponse(response, oauthQuery, signUpPage);
}

/**
 * Handles the response from a sign-in or sign-up attempt. It follows HTTP
 * redirects, parses JSON redirects from Better Auth, and shows errors on the
 * form page.
 */
async function handleAuthResponse(
  response: Response,
  oauthQuery: string,
  page: (query: string, error?: string) => string,
): Promise<Response> {
  // Success is often a 302 redirect to the consent page once the session
  // cookie is set.
  if (response.status >= 300 && response.status < 400) {
    return response;
  }

  const body = await response.text();

  // Better Auth may return JSON with a "redirect: true" flag instead of an
  // HTTP redirect when the request was parsed as JSON. It also sets the
  // session cookie, so we must forward it.
  try {
    const data = JSON.parse(body) as { redirect?: boolean; url?: string };
    if (data.redirect && data.url) {
      const redirectResponse = Response.redirect(
        new URL(data.url, response.url).toString(),
        302,
      );
      // Forward any Set-Cookie headers from Better Auth so the session cookie
      // reaches the browser.
      for (const cookie of response.headers.getSetCookie()) {
        redirectResponse.headers.append("Set-Cookie", cookie);
      }
      return redirectResponse;
    }
  } catch {
    // Not JSON or no redirect; fall through.
  }

  if (!response.ok) {
    const message = await errorMessage(body, "Action failed. Please try again.");
    return html(page(oauthQuery, message), 400);
  }

  return new Response(body, response);
}

/**
 * Sends a form's credentials to a Better Auth endpoint as a browser
 * navigation. The plugin's after-hook sees the new session cookie and resumes
 * the authorization request with a redirect to the consent page, so the
 * response is passed back to the browser untouched.
 */
async function postToAuth(
  auth: Auth,
  request: Request,
  path: string,
  baseURL: string,
  payload: Record<string, string>,
): Promise<Response> {
  return auth.handler(
    new Request(new URL(path, baseURL), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: request.headers.get("accept") ?? "text/html",
        cookie: request.headers.get("cookie") ?? "",
        // Better Auth trusts its configured base URL, so send that as the
        // origin even when the page was opened on another local host name.
        origin: new URL(baseURL).origin,
      },
      body: JSON.stringify(payload),
    }),
  );
}

/** Reads Better Auth's JSON error message, with a readable fallback. */
async function errorMessage(body: string, fallback: string): Promise<string> {
  try {
    const parsed = JSON.parse(body) as { message?: string };
    if (parsed.message) return parsed.message;
  } catch {
    // The body was not JSON; use the fallback.
  }
  return fallback;
}

/** GET shows the consent screen; POST records the choice and redirects back. */
async function handleConsent(request: Request, auth: Auth, env: Env): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET") {
    const signedQuery = url.search.slice(1);
    if (!signedQuery) {
      return html(
        errorPage("This consent link is missing its signed request. Start again from your AI app."),
        400,
      );
    }

    // Check the page came from a real authorization request before showing a
    // client name: an unsigned or edited query is refused here and again when
    // the choice is posted back.
    const { secret } = await auth.$context;
    if (!(await verifyOAuthQueryParams(signedQuery, secret))) {
      return html(
        errorPage("This consent link is invalid or has expired. Start again from your AI app."),
        400,
      );
    }

    return html(consentPage(signedQuery));
  }

  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const form = await request.formData();
  const oauthQuery = String(form.get("oauth_query") ?? "");
  const accept = form.get("accept") === "yes";

  if (!oauthQuery) {
    return html(errorPage("This consent request is missing its signed request."), 400);
  }

  if (!sameOrigin(request)) {
    return html(errorPage("This form must be submitted from this site."), 403);
  }

  // The session cookie comes from the browser, so this call acts as the user
  // who is looking at the consent page.
  const consentRequest = new Request(new URL("/api/auth/oauth2/consent", env.BETTER_AUTH_URL), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      cookie: request.headers.get("cookie") ?? "",
      origin: new URL(env.BETTER_AUTH_URL).origin,
    },
    body: JSON.stringify({ accept, oauth_query: oauthQuery }),
  });

  const response = await auth.handler(consentRequest);
  const body = await response.text();

  if (!response.ok) {
    return html(errorPage(`Consent failed: ${body}`), 400);
  }

  try {
    const data = JSON.parse(body) as { url?: string };
    if (data.url) {
      // Back to the client with the authorization code, or with access_denied.
      return Response.redirect(data.url, 302);
    }
  } catch {
    // fall through to the error page
  }

  return html(errorPage("Better Auth did not return a redirect after consent."), 500);
}

/** GET shows the form; POST requests a password reset email. */
async function handleForgotPassword(
  request: Request,
  auth: Auth,
  env: Env,
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET") {
    return html(forgotPasswordPage(url.search.slice(1)));
  }

  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const form = await request.formData();
  const email = String(form.get("email") ?? "").trim();
  const oauthQuery = String(form.get("oauth_query") ?? "");

  if (!email) {
    return html(forgotPasswordPage(oauthQuery, "Enter your email address."), 400);
  }

  if (!sameOrigin(request)) {
    return html(errorPage("This form must be submitted from this site."), 403);
  }

  // Always show the same success message regardless of whether the email exists
  // (prevents email enumeration). The actual email is sent by Better Auth's
  // sendResetPassword hook if the user exists.
  const response = await postToAuth(auth, request, "/api/auth/forget-password", env.BETTER_AUTH_URL, {
    email,
    redirect_url: new URL("/reset-password", env.BETTER_AUTH_URL).toString(),
    oauth_query: oauthQuery,
  });

  // Better Auth returns 200 even if the email doesn't exist (to prevent enumeration)
  // We show a generic success message
  return html(
    forgotPasswordPage(
      oauthQuery,
      undefined,
      "If an account with that email exists, you will receive a password reset link shortly.",
    ),
  );
}

/** GET shows the form; POST resets the password using the token from the email. */
async function handleResetPassword(
  request: Request,
  auth: Auth,
  env: Env,
): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET") {
    const token = url.searchParams.get("token") ?? "";
    const signedQuery = url.search.slice(1);
    if (!token) {
      return html(errorPage("This reset link is missing its token. Request a new one."), 400);
    }
    return html(resetPasswordPage(signedQuery, token));
  }

  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const form = await request.formData();
  const password = String(form.get("password") ?? "");
  const confirm = String(form.get("confirm") ?? "");
  const token = String(form.get("token") ?? "");
  const oauthQuery = String(form.get("oauth_query") ?? "");

  if (!password || !confirm) {
    return html(resetPasswordPage(oauthQuery, token, "Enter and confirm your new password."), 400);
  }

  if (password !== confirm) {
    return html(resetPasswordPage(oauthQuery, token, "Passwords do not match."), 400);
  }

  if (password.length < 8) {
    return html(resetPasswordPage(oauthQuery, token, "Password must be at least 8 characters."), 400);
  }

  if (!sameOrigin(request)) {
    return html(errorPage("This form must be submitted from this site."), 403);
  }

  const response = await postToAuth(auth, request, "/api/auth/reset-password", env.BETTER_AUTH_URL, {
    password,
    token,
    oauth_query: oauthQuery,
  });

  return handleAuthResponse(response, oauthQuery, (q, e) => resetPasswordPage(q, token, e));
}
