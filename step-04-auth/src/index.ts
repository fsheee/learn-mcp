import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

import { createBetterAuth } from "./better-auth";
import { createDb } from "./db";
import { organization, member } from "./db/schema";
import { eq } from "drizzle-orm";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";

// ---------------------------------------------------------------------------
// Interfaces for stored notes
// ---------------------------------------------------------------------------
interface NoteMetadata {
  title: string;
  preview: string;
  createdAt: string;
}

interface Note {
  id: string;
  title: string;
  preview: string;
  createdAt: string;
}

const PREVIEW_MAX = 80;

function makePreview(body: string): string {
  return body.slice(0, PREVIEW_MAX);
}

function makeId(title: string): string {
  return `note:${Date.now()}:${title.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "")}`;
}

// ---------------------------------------------------------------------------
// User / tenant context resolved per request from the verified OAuth token
// ---------------------------------------------------------------------------
interface UserContext {
  userId: string;
  orgId: string;
  role: "member" | "admin";
  email?: string;
  name?: string;
}

interface UnauthorizedError {
  status: number;
  body: {
    error: string;
    error_description: string;
    /** OAuth / protected-resource discovery metadata for the client */
    discovery?: {
      authorizationServer?: {
        authorization_endpoint?: string;
        token_endpoint?: string;
        /** CIMD — preferred per spec 2025-11-25 */
        client_id_metadata_document?: string;
      };
      protectedResource?: {
        resources: string[];
        audience?: string;
      };
    };
  };
}

/**
 * Extract the signed-in user's identity from a verified OAuth bearer token.
 *
 * Called before every tool / resource / prompt handler. Returns either a
 * resolved UserContext or an UnauthorizedError (401) that the caller should
 * convert into an MCP `input_required` / HTTP 401 response.
 *
 * The company (orgId) comes ONLY from the verified token — never from a tool
 * argument. The role is looked up fresh in the membership table on every
 * request, so removal/demotion takes effect on the next call.
 */
async function resolveUserContext(
  auth: ReturnType<typeof createBetterAuth>,
  env: Env,
  request: Request,
): Promise<{ unauthorized?: true; error?: UnauthorizedError } | { userContext: UserContext }> {
  const authHeader = request.headers.get("authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return {
      unauthorized: true,
      error: unauthorizedResponse(env, "unauthorized", "Missing or invalid authorization header. Use OAuth sign-in."),
    };
  }

  const token = authHeader.substring(7); // Strip "Bearer "

  try {
    // Verify the bearer token using Better Auth's internal adapter.
    // The internal adapter is available via the auth object.
    // We use .adapter.findOne to find the session by token.
    const sessionRecord = await auth.adapter.findOne({
      model: "session",
      where: [{ field: "token", value: token, operator: "eq" }],
    });

    if (!sessionRecord || !sessionRecord.userId) {
      return {
        unauthorized: true,
        error: unauthorizedResponse(env, "invalid_token", "The bearer token is invalid or expired."),
      };
    }

    const userId = sessionRecord.userId;

    // Get user details
    const userRecord = await auth.adapter.findOne({
      model: "user",
      where: [{ field: "id", value: userId, operator: "eq" }],
    });

    if (!userRecord) {
      return {
        unauthorized: true,
        error: unauthorizedResponse(env, "invalid_token", "The user for this token does not exist."),
      };
    }


    const db = createDb(env.AUTH_D1);

    // Look up membership + role in the database on every request — never trust
    // a role cached from a previous call. Membership/re-checked-every-request
    // is the bootcamp's multi-tenancy rule (step 7 / AGENTS.md).
    const memberRow = await db.query.member.findFirst({
      where: eq(member.userId, userId),
    });

    let orgId: string;
    let role: "member" | "admin" = "member";

    if (memberRow) {
      const orgRow = await db.query.organization.findFirst({
        where: eq(organization.id, memberRow.organizationId),
      });
      if (orgRow) {
        orgId = orgRow.id;
        role = memberRow.role as "member" | "admin";
      } else {
        // Organization row missing — shouldn't happen, but treat as unassociated
        orgId = userId;
      }
    } else {
      // No membership yet → create a personal company on first sign-in.
      const orgIdNew = crypto.randomUUID();
      await db.insert(organization).values({
        id: orgIdNew,
        name: `Company of ${userId}`,
        slug: `company-${userId}`,
      });
      await db.insert(member).values({
        id: crypto.randomUUID(),
        organizationId: orgIdNew,
        userId,
        role: "member",
      });
      orgId = orgIdNew;
      role = "member";
    }

    return {
      userContext: {
        userId,
        orgId,
        role,
        email: userRecord.email as string,
        name: userRecord.name as string | undefined,
      },
    };
  } catch (err) {
    console.error("Error verifying token:", err);
    return {
      unauthorized: true,
      error: unauthorizedResponse(env, "server_error", "Failed to verify authorization token."),
    };
  }
}

/**
 * Build the 401 response body including OAuth / protected-resource discovery
 * metadata so an MCP client (Claude, ChatGPT) can discover the auth server
 * and show the user a sign-in URL.
 */
function unauthorizedResponse(
  env: Env,
  error: string,
  description: string,
): UnauthorizedError {
  const discovery = {
    authorizationServer: {
      authorization_endpoint: `${env.BETTER_AUTH_URL}/oauth/authorize`,
      token_endpoint: `${env.BETTER_AUTH_URL}/oauth/token`,
      // CIMD — Client ID Metadata Document (preferred per spec 2025-11-25)
      client_id_metadata_document: `${env.BETTER_AUTH_URL}/.well-known/oauth-client-metadata`,
    },
    protectedResource: {
      resources: [`${env.BETTER_AUTH_URL}/mcp`],
      audience: env.BETTER_AUTH_URL,
    },
  };

  return {
    status: 401,
    body: { error, error_description: description, discovery },
  };
}

// ---------------------------------------------------------------------------
// Factory: create a fresh McpServer per request (stateless, 2026-07-28 spec)
// ---------------------------------------------------------------------------
export function createServer(env: Env) {
  const auth = createBetterAuth(env.AUTH_D1, {
    BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET,
    BETTER_AUTH_URL: env.BETTER_AUTH_URL,
  });

  const server = new McpServer(
    { name: "learn-mcp-step-04", version: "0.1.0" },
    {
      instructions:
        "This is a notes server for Stockroom sales reps. Use list_notes to see all notes, get_note to read one, create_note to add one, delete_note to remove one. Notes are stored in Workers KV.",
    }
  );

  // Wrap a handler so it always resolves user context first, then delegates.
  function authenticatedHandler<TArgs extends Record<string, unknown>>(
    handler: (args: TArgs, userContext: UserContext) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean; structuredContent?: Record<string, unknown> }>,
  ) {
    return async (args: TArgs, extra: RequestHandlerExtra<any, any>) => {
      const request = extra.request;
      if (!request) {
        return {
          content: [{ type: "text", text: "Internal error: unable to resolve request context." }],
          isError: true,
        };
      }

      const resolved = await resolveUserContext(auth, env, request);
      if ("unauthorized" in resolved && resolved.unauthorized) {
        // Build an MCP `input_required` style error so clients can show the
        // OAuth discovery metadata and initiate sign-in.
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: resolved.error!.body.error,
                error_description: resolved.error!.body.error_description,
                discovery: resolved.error!.body.discovery,
              }),
            },
          ],
          isError: true,
        };
      }

      return handler(args, resolved.userContext);
    };
  }

  // --- Tool 1: list_notes — read-only, tenant-scoped ---
  server.registerTool(
    "list_notes",
    {
      description: "List all saved notes for the current user's company. Returns note IDs, titles, previews and creation timestamps.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    authenticatedHandler(async (_args, userContext) => {
      // KV keys are prefixed with org:<orgId>:user:<userId>:note:<noteId>
      const prefix = `org:${userContext.orgId}:user:${userContext.userId}:note:`;

      const list = await env.NOTES.list({ prefix });
      const keys = list.keys ?? [];

      const notes: Note[] = await Promise.all(
        keys.map(async (key: any) => {
          const metadata = key.metadata as NoteMetadata | undefined;
          return {
            id: key.name,
            title: metadata?.title ?? key.name,
            preview: metadata?.preview ?? "",
            createdAt: metadata?.createdAt ?? new Date().toISOString(),
          };
        })
      );

      const text =
        notes.length === 0
          ? "No notes saved yet."
          : notes.map((n) => `${n.id} | ${n.title} | ${n.createdAt} | ${n.preview}`).join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: { notes },
      };
    })
  );

  // --- Tool 2: get_note — read-only ---
  server.registerTool(
    "get_note",
    {
      description: "Read the full content of one note by its ID.",
      inputSchema: {
        id: z.string().min(1).max(200).describe("The ID of the note to read"),
      },
      annotations: { readOnlyHint: true },
    },
    authenticatedHandler(async ({ id }, userContext) => {
      const noteKey = `org:${userContext.orgId}:user:${userContext.userId}:note:${id}`;
      const value = await env.NOTES.get(noteKey);

      if (value === null) {
        return {
          content: [{ type: "text", text: `No note found with ID "${id}".` }],
          structuredContent: { found: false, id },
        };
      }

      return {
        content: [{ type: "text", text: `Note "${id}": ${value}` }],
        structuredContent: { found: true, id, content: value },
      };
    })
  );

  // --- Tool 3: create_note — write ---
  server.registerTool(
    "create_note",
    {
      description: "Create a new note with a title and body. The ID is auto-generated from the title.",
      inputSchema: {
        title: z.string().min(1).max(200).describe("Short title for the note"),
        body: z.string().max(5000).describe("The full note content"),
      },
      annotations: { readOnlyHint: false },
    },
    authenticatedHandler(async ({ title, body }, userContext) => {
      const id = makeId(title);
      const createdAt = new Date().toISOString();
      const preview = makePreview(body);

      // KV key prefixed with org and user ID — tenant isolation at rest
      const key = `org:${userContext.orgId}:user:${userContext.userId}:note:${id}`;

      await env.NOTES.put(key, body, {
        metadata: { title, preview, createdAt },
      });

      await server.sendResourceListChanged();

      return {
        content: [{ type: "text", text: `Created note "${id}" with title "${title}".` }],
        structuredContent: { created: true, id, title, preview, createdAt },
      };
    })
  );

  // --- Tool 4: delete_note — destructive ---
  server.registerTool(
    "delete_note",
    {
      description: "Permanently delete a note by its ID. Cannot be undone.",
      inputSchema: {
        id: z.string().min(1).max(200).describe("The ID of the note to delete"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    authenticatedHandler(async ({ id }, userContext) => {
      // Members can only delete their own notes; admins can delete any note in org.
      if (userContext.role !== "admin") {
        const noteKey = `org:${userContext.orgId}:user:${userContext.userId}:note:${id}`;
        const exists = await env.NOTES.get(noteKey);
        if (exists === null) {
          return {
            content: [{ type: "text", text: `No note found with ID "${id}" — nothing to delete.` }],
            structuredContent: { deleted: false, id },
          };
        }
      }

      const noteKey = userContext.role === "admin"
        ? id
        : `org:${userContext.orgId}:user:${userContext.userId}:note:${id}`;

      await env.NOTES.delete(noteKey);

      await server.sendResourceListChanged();

      return {
        content: [{ type: "text", text: `Deleted note "${id}".` }],
        structuredContent: { deleted: true, id },
      };
    })
  );

  // --- Resource: note://{id} — individual note content ---
  function decodeNoteId(rawId: string): string {
    try {
      return decodeURIComponent(rawId);
    } catch {
      return rawId;
    }
  }

  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", { list: undefined }),
    {
      title: "Note",
      description: "A saved note with full content",
      mimeType: "text/plain",
    },
    async (uri, variables, extra: RequestHandlerExtra) => {
      const noteId = decodeNoteId(variables.id as string);

      const request = extra.request;
      if (!request) {
        throw new Error("Internal error: unable to resolve request context.");
      }

      const resolved = await resolveUserContext(auth, env, request);
      if ("unauthorized" in resolved && resolved.unauthorized) {
        throw new Error("Unauthorized — sign in via OAuth before reading resources.");
      }

      const userContext = resolved.userContext;
      const noteKey = `org:${userContext.orgId}:user:${userContext.userId}:note:${noteId}`;
      const content = await env.NOTES.get(noteKey);
      if (content === null) {
        throw new Error(`Note ${noteId} not found`);
      }
      return {
        contents: [{ uri: uri.href, mimeType: "text/plain", text: content }],
      };
    }
  );

  // --- Resource: notes://list — list of all notes ---
  server.registerResource(
    "notes-list",
    "notes://list",
    {
      title: "All Notes",
      description: "List of all saved notes with metadata",
      mimeType: "application/json",
    },
    async (uri, _variables, extra: RequestHandlerExtra) => {
      const request = extra.request;
      if (!request) {
        throw new Error("Internal error: unable to resolve request context.");
      }

      const resolved = await resolveUserContext(auth, env, request);
      if ("unauthorized" in resolved && resolved.unauthorized) {
        throw new Error("Unauthorized — sign in via OAuth before reading resources.");
      }

      const userContext = resolved.userContext;
      const prefix = `org:${userContext.orgId}:user:${userContext.userId}:note:`;

      const list = await env.NOTES.list({ prefix });
      const keys = list.keys ?? [];

      const notes = await Promise.all(
        keys.map(async (key: any) => {
          const metadata = key.metadata as NoteMetadata | undefined;
          if (metadata && metadata.title && metadata.preview && metadata.createdAt) {
            return {
              id: key.name,
              title: metadata.title,
              preview: metadata.preview,
              createdAt: metadata.createdAt,
            };
          }
          const value = await env.NOTES.get(key.name);
          if (value !== null) {
            const createdAt = new Date().toISOString();
            return {
              id: key.name,
              title: key.name,
              preview: makePreview(value),
              createdAt,
            };
          }
          return {
            id: key.name,
            title: key.name,
            preview: "",
            createdAt: new Date().toISOString(),
          };
        })
      );

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify({ notes }),
          },
        ],
      };
    }
  );

  // --- Prompt: summarize_notes ---
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize Notes",
      description: "Generate a summary of notes, optionally filtered by tag",
      argsSchema: {
        tag: z.string().optional().describe("Optional tag to filter notes (e.g., 'meeting', 'client')"),
      },
    },
    ({ tag }) => {
      const filterInstruction = tag ? ` for notes tagged "${tag}"` : "";
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Please use the notes tools to list all notes${filterInstruction}, then read each one and provide a concise summary grouped by topic. Include key action items and decisions.`,
            },
          },
        ],
      };
    }
  );

  return server;
}

// ---------------------------------------------------------------------------
// Worker fetch handler — requires valid token on /mcp
// ---------------------------------------------------------------------------
export default {
  async fetch(request: Request, env: Env, ctx: unknown): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname !== "/mcp") {
      return new Response("Not found", { status: 404 });
    }

    // Require a valid bearer token before delegating to the MCP transport.
    // If missing or invalid, return 401 with OAuth discovery metadata so the
    // client can show a sign-in UI and register via CIMD (preferred) or DCR.
    const authHeader = request.headers.get("authorization");
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      const body = unauthorizedResponse(
        env,
        "unauthorized",
        "Missing or invalid authorization header. Use OAuth sign-in.",
      );
      return new Response(JSON.stringify(body), {
        status: body.status,
        headers: { "content-type": "application/json", "www-authenticate": "Bearer" },
      });
    }

    const token = authHeader.substring(7);

    // We need a Better Auth instance to verify the token. Create one per request
    // (stateless) using the D1 binding and env vars.
    const auth = createBetterAuth(env.AUTH_D1, {
      BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET,
      BETTER_AUTH_URL: env.BETTER_AUTH_URL,
    });

    let validToken = false;
    try {
      const sessionRecord = await auth.adapter.findOne({
        model: "session",
        where: [{ field: "token", value: token, operator: "eq" }],
      });
      validToken = !!sessionRecord;
    } catch {
      validToken = false;
    }

    if (!validToken) {
      const body = unauthorizedResponse(env, "invalid_token", "The bearer token is invalid or expired.");
      return new Response(JSON.stringify(body), {
        status: body.status,
        headers: { "content-type": "application/json", "www-authenticate": "Bearer" },
      });
    }

    // Stateless mode: no sessionIdGenerator = no session tracking (2026-07-28 spec).
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    const server = createServer(env);
    await server.connect(transport);
    return transport.handleRequest(request);
  },
};
