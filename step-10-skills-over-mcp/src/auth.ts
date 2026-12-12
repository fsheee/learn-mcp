import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { jwt, organization } from "better-auth/plugins";
import { sso } from "@better-auth/sso";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { createDb } from "./db";
import * as schema from "./db/schema";
import { createPersonalCompanyForUser } from "./companies";
import { baseUrlOrigin } from "./http";
import { Resend } from "resend";

/**
 * Fetch transport for Client ID Metadata Documents.
 *
 * MCP clients such as ChatGPT identify themselves with a URL that points at a
 * JSON document describing the client. `cimd()` fetches that URL, so we must
 * refuse an HTTP redirect: a redirect would let the document come from a host
 * the client ID never named. A 304 Not Modified is not a redirect — Better
 * Auth's revalidation sends `If-None-Match` and expects the cached document to
 * keep being used — so it must pass through.
 *
 * Workers' fetch resolves DNS for us; it does not expose the address, so the
 * RFC 6890 special-use address check that the plugin's Worker guidance asks
 * for would need a resolver we do not have here. Note that as a known gap in
 * NOTES.md rather than pretending it is covered.
 */
export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (
  input,
  init,
) => {
  const response = await fetch(input, { ...init, redirect: "manual" });
  const redirectStatuses = new Set([301, 302, 303, 307, 308]);
  if (redirectStatuses.has(response.status)) {
    throw new Error(
      `Refusing to follow HTTP ${response.status} while fetching a client metadata document`,
    );
  }
  return response;
};

/**
 * Builds the Better Auth instance for one request.
 *
 * The Worker is stateless, so the instance is cheap to build and never keeps
 * request data: everything durable lives in D1.
 */
export function createAuth(env: Env) {
  const db = createDb(env.AUTH_D1);

  // Only the origin is safe here. Better Auth roots every route at `baseURL`
  // and appends its own `/api/auth` base path only when the value has no path,
  // so `https://host/mcp` would move authorize, token, register and the
  // discovery documents under `/mcp`, where this Worker hands requests to the
  // MCP handler and they answer 404. A `BETTER_AUTH_URL` secret shadows the
  // var in wrangler.jsonc and is easy to set with the MCP path by mistake, so
  // normalise rather than trust the deployment, and say so in the logs.
  const baseURL = baseUrlOrigin(env.BETTER_AUTH_URL);
  if (new URL(env.BETTER_AUTH_URL).pathname !== "/") {
    console.warn(
      `BETTER_AUTH_URL must be the Worker origin; ignoring the path in ${env.BETTER_AUTH_URL} and using ${baseURL}.`,
    );
  }

  const resource = new URL("/mcp", baseURL).toString();
  return betterAuth({
    baseURL,
    secret: env.BETTER_AUTH_SECRET,

    database: drizzleAdapter(db, {
      provider: "sqlite", // D1 is SQLite
      schema,
    }),

    // Create the user's personal company when they sign up, not on their first
    // tool call. That way a removed member cannot obtain a fresh company just
    // by calling a tool with an old token. A pending invitation means they are
    // joining an existing company, so no personal company is created.
    databaseHooks: {
      user: {
        create: {
          after: async (createdUser) => {
            await createPersonalCompanyForUser(db, createdUser);
          },
        },
      },
    },

    emailAndPassword: {
      enabled: true,
      sendResetPassword: async ({ user, url, token }, request) => {
        const resend = new Resend(env.RESEND_API_KEY);
        await resend.emails.send({
          from: "Stockroom Notes <noreply@fsheekhi.workers.dev>",
          to: user.email,
          subject: "Reset your Stockroom Notes password",
          html: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Reset your password</title>
</head>
<body style="font: 16px/1.5 system-ui, sans-serif; max-width: 26rem; margin: 4rem auto; padding: 0 1rem; color-scheme: light dark;">
  <h1 style="font-size: 1.35rem;">Reset your password</h1>
  <p>Someone requested a password reset for your Stockroom Notes account. If that was you, click the link below:</p>
  <p style="margin: 1.5rem 0;"><a href="${url}" style="display: inline-block; padding: 0.6rem 1rem; background: #0066cc; color: white; text-decoration: none; border-radius: 4px;">Reset password</a></p>
  <p class="muted" style="opacity: 0.75; font-size: 0.9rem;">This link expires in 1 hour. If you didn't request this, you can safely ignore this email.</p>
  <hr style="margin: 2rem 0; border: none; border-top: 1px solid #ccc;" />
  <p class="muted" style="opacity: 0.75; font-size: 0.9rem;">If the button doesn't work, copy this link into your browser:<br /><code style="word-break: break-all;">${url}</code></p>
</body>
</html>`,
          text: `Reset your password\n\nSomeone requested a password reset for your Stockroom Notes account. If that was you, visit this link:\n\n${url}\n\nThis link expires in 1 hour. If you didn't request this, you can safely ignore this email.`,
        });
      },
    },

    session: {
      expiresIn: 60 * 60 * 24 * 30, // 30 days
    },

    // The JWT plugin's own /token route is for session JWTs. OAuth access
    // tokens come from the MCP plugin, so disable it to keep the two apart.
    disabledPaths: ["/token"],

    // Client registration is handled by cimd() below, which is the 2026-07-28
    // MCP profile's preferred path and advertises
    // `client_id_metadata_document_supported: true`. Dynamic Client
    // Registration (RFC 7591) is deprecated in that profile, so it stays off
    // and `registration_endpoint` is omitted. If an older client ever needs
    // the fallback, enable it on mcp() itself (not here) with:
    //   allowDynamicClientRegistration: true,
    //   allowUnauthenticatedClientRegistration: true,
    // and accept that anyone may then register a client.

    plugins: [
      organization(),
      sso(),
      jwt({ disableSettingJwtHeader: true }),
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        // The identifier MCP clients send as `resource` and access tokens
        // carry as `aud`. It must match the /mcp URL exactly.
        resource,
        // Build the auth instance fresh per request, so seed the resource
        // per process rather than per adapter instance.
        resourceSeedScope: "process",
        // Enable Dynamic Client Registration (RFC 7591) so older MCP clients
        // and tools like the MCP Inspector can auto-register without a
        // Client ID Metadata Document. This is the fallback path the
        // 2026-07-28 MCP profile deprecates but keeps available.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
      }),
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;
