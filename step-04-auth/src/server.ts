import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  ForbiddenError,
  createNote,
  deleteNote,
  getNote,
  listCompanyMembers,
  listNotes,
} from "./notes";
import type { UserContext } from "./tenant";

const SERVER_NAME = "learn-mcp-step-04";

/** Turns a company/user context into the AuthInfo `extra` the factory reads. */
export function contextFromAuthInfo(
  authInfo: { extra?: Record<string, unknown> } | undefined,
): UserContext {
  const ctx = authInfo?.extra?.userContext;
  if (!ctx || typeof ctx !== "object") {
    throw new Error("Missing user context on the request");
  }
  return ctx as UserContext;
}

/**
 * Builds one MCP server for one request. `createMcpHandler` calls this for
 * every HTTP exchange, so nothing here may be kept between calls.
 *
 * The caller's company, user and role arrive as the verified token context,
 * not as tool arguments: a model cannot ask for someone else's tenant.
 */
export function createServer(env: Env, ctx: UserContext): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: "0.1.0" },
    {
      instructions:
        "This is a notes server for Stockroom sales reps. Use list_notes to see your own notes, get_note to read one, create_note to add one and delete_note to remove one. Admins can also use list_company_members.",
    },
  );

  function forbidden(error: unknown): CallToolResult {
    if (error instanceof ForbiddenError) {
      return {
        content: [{ type: "text", text: `403 Forbidden: ${error.message}` }],
        structuredContent: { error: "forbidden", message: error.message },
        isError: true,
      };
    }
    throw error;
  }

  // --- Tool 1: list_notes — read-only, tenant-scoped ---
  server.registerTool(
    "list_notes",
    {
      description:
        "List the notes saved by the signed-in user. Returns each note's ID, title, preview and creation time.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async (): Promise<CallToolResult> => {
      const notes = await listNotes(env, ctx);
      const text =
        notes.length === 0
          ? "No notes saved yet."
          : notes
              .map((n) => `${n.id} | ${n.title} | ${n.createdAt} | ${n.preview}`)
              .join("\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: { notes },
      };
    },
  );

  // --- Tool 2: get_note — read-only ---
  server.registerTool(
    "get_note",
    {
      description: "Read the full content of one note by its ID.",
      inputSchema: z.object({
        id: z.string().min(1).max(200).describe("The ID of the note to read"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ id }): Promise<CallToolResult> => {
      const value = await getNote(env, ctx, id);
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
    },
  );

  // --- Tool 3: create_note — write ---
  server.registerTool(
    "create_note",
    {
      description:
        "Create a new note with a title and body. The ID is generated from the title.",
      inputSchema: z.object({
        title: z.string().min(1).max(200).describe("Short title for the note"),
        body: z.string().max(5000).describe("The full note content"),
      }),
      annotations: { readOnlyHint: false },
    },
    async ({ title, body }): Promise<CallToolResult> => {
      const note = await createNote(env, ctx, { title, body });
      await server.sendResourceListChanged();
      return {
        content: [{ type: "text", text: `Created note "${note.id}" with title "${title}".` }],
        structuredContent: { created: true, note },
      };
    },
  );

  // --- Tool 4: delete_note — destructive ---
  server.registerTool(
    "delete_note",
    {
      description: "Permanently delete one of your notes by its ID. Cannot be undone.",
      inputSchema: z.object({
        id: z.string().min(1).max(200).describe("The ID of the note to delete"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ id }): Promise<CallToolResult> => {
      const deleted = await deleteNote(env, ctx, id);
      if (!deleted) {
        return {
          content: [{ type: "text", text: `No note found with ID "${id}" — nothing to delete.` }],
          structuredContent: { deleted: false, id },
        };
      }
      await server.sendResourceListChanged();
      return {
        content: [{ type: "text", text: `Deleted note "${id}".` }],
        structuredContent: { deleted: true, id },
      };
    },
  );

  // --- Tool 5: list_company_members — admin only ---
  server.registerTool(
    "list_company_members",
    {
      description:
        "List the people in your company and their roles. Admins only: a member gets a 403-style error.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async (): Promise<CallToolResult> => {
      try {
        const members = await listCompanyMembers(env, ctx);
        const text =
          members.length === 0
            ? "No members found."
            : members.map((m) => `${m.name} <${m.email}> — ${m.role}`).join("\n");
        return {
          content: [{ type: "text", text }],
          structuredContent: { members },
        };
      } catch (error) {
        return forbidden(error);
      }
    },
  );

  // --- Tool 6: get_my_identity — read-only, shows authenticated identity ---
  server.registerTool(
    "get_my_identity",
    {
      description:
        "Return the authenticated caller's identity: user ID, email, name, company ID and role. No arguments — all fields come from the verified access token.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async (): Promise<CallToolResult> => {
      const identity = {
        userId: ctx.userId,
        email: ctx.email,
        name: ctx.name,
        orgId: ctx.orgId,
        role: ctx.role,
      };
      return {
        content: [
          {
            type: "text",
            text:
              `User: ${identity.name} <${identity.email}>\n` +
              `User ID: ${identity.userId}\n` +
              `Company ID: ${identity.orgId}\n` +
              `Role: ${identity.role}`,
          },
        ],
        structuredContent: { identity },
      };
    },
  );

  // --- Resource: note://{id} — one note's full content ---
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", { list: undefined }),
    {
      title: "Note",
      description: "A saved note with its full content",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const noteId = decodeURIComponent(String(variables.id));
      const value = await getNote(env, ctx, noteId);
      if (value === null) {
        throw new Error(`Note ${noteId} not found`);
      }
      return {
        contents: [{ uri: uri.href, mimeType: "text/plain", text: value }],
      };
    },
  );

  // --- Resource: notes://list — the caller's note list as JSON ---
  server.registerResource(
    "notes-list",
    "notes://list",
    {
      title: "All Notes",
      description: "List of the signed-in user's notes with metadata",
      mimeType: "application/json",
    },
    async (uri) => {
      const notes = await listNotes(env, ctx);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify({ notes }),
          },
        ],
      };
    },
  );

  // --- Prompt: summarize_notes ---
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize Notes",
      description: "Summarize the caller's notes, optionally filtered by tag",
      argsSchema: z.object({
        tag: z.string().optional().describe("Optional tag to filter notes by, such as 'meeting'"),
      }),
    },
    ({ tag }) => {
      const filter = tag ? ` tagged "${tag}"` : "";
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Use my notes tools to list all notes${filter}, then read each one and give a concise summary grouped by topic, with key action items and decisions.`,
            },
          },
        ],
      };
    },
  );

  return server;
}
