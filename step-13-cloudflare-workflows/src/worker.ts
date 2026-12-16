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
import { initDb, isDatabaseUnavailable } from "./db/client";
import { createDb } from "./db";
import { transaction, asQueryExecutor } from "./db/pool";
import { html, sameOrigin } from "./http";
import { handleChooseCompany, handleCreateCompany, handleAcceptInvitation } from "./companyPages";
import { markImportFailed } from "./tools/imports";
import { handleImportBatch, importBatchMessageSchema, isFinalImportAttempt } from "./queue";
import type { ImportBatchMessage } from "./queue";
import { bindingForTier } from "./db/tenantRouter";
import { readTenantTier } from "./db/tenantRegistry";
import { member } from "./db/schema";
import { and, eq } from "drizzle-orm";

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

  // Better Auth serves sign-up, sign-in, OAuth and the discovery documents
  // at the well-known paths. One handler covers all of them.
  if (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/.well-known/")) {
    // Authorization-server metadata: Better Auth serves it under its base
    // path (/api/auth/.well-known/...), while clients look at the host root.
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      const targetUrl = new URL("/api/auth" + url.pathname + url.search, request.url);
      return auth.handler(new Request(targetUrl, request));
    }
    // The 401 from /mcp advertises this RFC 9728 path-suffixed resource
    // metadata URL. Better Auth serves the same document only at the root
    // /.well-known/oauth-protected-resource, so rewrite to that path rather
    // than sending the client to a 404.
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      const targetUrl = new URL(
        "/.well-known/oauth-protected-resource" + url.search,
        request.url,
      );
      return auth.handler(new Request(targetUrl, request));
    }
    return auth.handler(request);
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

  if (url.pathname === "/create-company") {
    return handleCreateCompany(request, auth, workerEnv);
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

        // A slow or unreachable Neon compute is not the caller's fault and
        // will usually answer a retry, so say so instead of refusing the user.
        if (isDatabaseUnavailable(error)) {
          return Response.json(
            {
              error: "temporarily_unavailable",
              error_description:
                "The business database is not responding. Try again in a few seconds.",
            },
            { status: 503, headers: { "retry-after": "5" } },
          );
        }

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

/**
 * Queue consumer handler for order import batches.
 *
 * The decision logic lives in `queue.ts`, which is unit-tested with fakes. This
 * adapter supplies the real dependencies: D1 for the membership re-check and
 * Neon (through the tenant router) for the batch's transaction.
 */

/** Reads the caller's current membership in one company from D1. */
async function readImportMembership(
  env: Env,
  userId: string,
  orgId: string,
): Promise<{ role: string } | null> {
  const db = createDb(env.AUTH_D1);
  // Both halves of the key: a user can belong to several companies, so a
  // userId-only lookup could find a different company and wrongly report that
  // the caller has been removed.
  const rows = await db
    .select({ role: member.role })
    .from(member)
    .where(and(eq(member.userId, userId), eq(member.organizationId, orgId)))
    .limit(1);
  return rows[0] ?? null;
}

/** Runs one import callback inside a tenant transaction on the right database. */
async function runImportTransaction<T>(
  env: Env,
  orgId: string,
  callback: (exec: ReturnType<typeof asQueryExecutor>) => Promise<T>,
): Promise<T> {
  initDb(env);
  // A tier lookup failure is thrown, never treated as shared: guessing would
  // send an enterprise company's rows to the shared database.
  const tier = await readTenantTier(orgId);
  const binding = bindingForTier(tier);

  return transaction(async (client) => {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    return callback(asQueryExecutor(client));
  }, binding);
}

/**
 * Records a batch failure on the import row in its own transaction, because
 * the failed batch's transaction was rolled back.
 *
 * On the final attempt the import is marked failed; earlier attempts only
 * record the reason, so a retry that succeeds can still complete the import.
 */
async function recordImportFailure(
  env: Env,
  message: ImportBatchMessage,
  error: unknown,
  finalAttempt: boolean,
): Promise<void> {
  const reason = error instanceof Error ? error.message : String(error);
  try {
    await runImportTransaction(env, message.orgId, (exec) =>
      markImportFailed(exec, message.importId, reason, finalAttempt),
    );
  } catch (recordError) {
    // The batch is still thrown away for a retry; only the note is lost.
    console.error("Could not record the order import failure", {
      importId: message.importId,
      recordError,
    });
  }
}

export async function queueHandler(
  messages: { body: unknown; attempts?: number }[],
  env: Env,
  _ctx: ExecutionContext,
): Promise<void> {
  for (const message of messages) {
    try {
      const outcome = await handleImportBatch(message.body, {
        readMembership: (userId, orgId) =>
          readImportMembership(env, userId, orgId),
        runInTenantTransaction: (orgId, run) =>
          runImportTransaction(env, orgId, run),
      });

      if (outcome === "membership-revoked") {
        console.warn("Order import stopped before writing", {
          batchIndex: (message.body as { batchIndex?: number }).batchIndex,
        });
      }
    } catch (error) {
      console.error("Order import batch failed; the queue will retry it", error);

      const parsed = importBatchMessageSchema.safeParse(message.body);
      if (parsed.success) {
        await recordImportFailure(
          env,
          parsed.data,
          error,
          isFinalImportAttempt(message.attempts),
        );
      }

      // Throwing asks Cloudflare Queues to retry the batch. After max_retries
      // it moves to the dead-letter queue for review, and the import row says
      // why it stopped.
      throw error;
    }
  }
}
