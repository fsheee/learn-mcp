import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { jwt, organization } from "better-auth/plugins";
import { sso } from "@better-auth/sso";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { createDb } from "./db";
import * as schema from "./db/schema";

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
  const baseURL = new URL(env.BETTER_AUTH_URL);
  const resource = new URL("/mcp", baseURL).toString();
  return betterAuth({
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,

    database: drizzleAdapter(db, {
      provider: "sqlite", // D1 is SQLite
      schema,
    }),

    emailAndPassword: {
      enabled: true,
    },

    session: {
      expiresIn: 60 * 60 * 24 * 30, // 30 days
    },

    // The JWT plugin's own /token route is for session JWTs. OAuth access
    // tokens come from the MCP plugin, so disable it to keep the two apart.
    disabledPaths: ["/token"],

    // Older MCP clients discover the server's OAuth endpoints via Dynamic
    // Client Registration; without this the metadata reports
    // `registration_endpoint: null` and such clients get refused.
    dynamicClientRegistration: true,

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
      }),
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;
