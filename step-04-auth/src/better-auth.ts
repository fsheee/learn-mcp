import { createServer } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { drizzle } from "drizzle-orm/d1";
import { user, session, account, verification, organization, member } from "./db/schema";

/**
 * Creates a Better Auth instance configured for the MCP server with D1 database.
 */
export function createBetterAuth(d1: D1Database, env: {
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
}) {
  // Create a drizzle instance using the D1 database
  const db = drizzle(d1);

  // Better Auth instance
  return createServer({
    // Database adapter using Drizzle with our D1 client
    adapter: drizzleAdapter(db, {
      provider: "sqlite", // D1 is SQLite-compatible
      schema: {
        user,
        session,
        account,
        verification,
        organization,
        member,
      },
    }),

    // Base URL for OAuth callbacks
    baseURL: env.BETTER_AUTH_URL,

    // OAuth configuration
    oauth: {
      clientIdMetadataDocumentSupported: true,
      enableDcr: true,
      providers: {},
    },

    // Session configuration
    session: {
      maxAge: 60 * 60 * 24 * 30, // 30 days
    },

    // Organization plugin
    organization: {
      enabled: true,
    },

    // Secret for signing
    secret: env.BETTER_AUTH_SECRET,
  });
}
