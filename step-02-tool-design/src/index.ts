import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

interface Env {
  NOTES: KVNamespace;
}

/**
 * Factory function that creates a fresh McpServer instance for each request.
 * No request state is kept in module scope — each call creates an independent server.
 * Workers and KV namespaces live outside the factory, so each request gets
 * its own server that shares the same KV store.
 */
export function createServer(env: Env) {
  const server = new McpServer(
    { name: "learn-mcp-step-02", version: "0.1.0" },
    {
      instructions:
        "This is a notes server for Stockroom sales reps. Use list_notes to see all notes, get_note to read one, create_note to add one, delete_note to remove one. Notes are stored in Workers KV.",
    }
  );

  // Tool 1: list_notes — read-only
  server.registerTool(
    "list_notes",
    {
      description: "List all saved notes for the current user. Returns note IDs and previews.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const list = await env.NOTES.list();
      const notes = list.keys?.map((key: { name: string }) => ({ id: key.name, preview: key.name })) ?? [];

      return {
        content: [
          {
            type: "text",
            text:
              notes.length === 0
                ? "No notes saved yet."
                : `You have ${notes.length} notes: ${notes.map((n: { id: string }) => n.id).join(", ")}`,
          },
        ],
        structuredContent: { notes },
      };
    }
  );

  // Tool 2: get_note — read-only
  server.registerTool(
    "get_note",
    {
      description: "Read the full content of one note by its ID.",
      inputSchema: {
        id: z.string().min(1).max(200).describe("The ID of the note to read"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const value = await env.NOTES.get(id);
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
    }
  );

  // Tool 3: create_note — write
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
    async ({ title, body }) => {
      const id = `note:${Date.now()}:${title.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "")}`;
      await env.NOTES.put(id, body);

      return {
        content: [{ type: "text", text: `Created note "${id}" with title "${title}".` }],
        structuredContent: { created: true, id, title },
      };
    }
  );

  // Tool 4: delete_note — destructive
  server.registerTool(
    "delete_note",
    {
      description: "Permanently delete a note by its ID. Cannot be undone.",
      inputSchema: {
        id: z.string().min(1).max(200).describe("The ID of the note to delete"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ id }) => {
      const exists = await env.NOTES.get(id);
      if (exists === null) {
        return {
          content: [{ type: "text", text: `No note found with ID "${id}" — nothing to delete.` }],
          structuredContent: { deleted: false, id },
        };
      }

      await env.NOTES.delete(id);

      return {
        content: [{ type: "text", text: `Deleted note "${id}".` }],
        structuredContent: { deleted: true, id },
      };
    }
  );

  return server;
}

/** Cloudflare Worker fetch handler — handles MCP Streamable HTTP at /mcp */
export default {
  async fetch(request: Request, env: Env, ctx: unknown): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname !== "/mcp") {
      return new Response("Not found", { status: 404 });
    }

    // Stateless mode: no sessionIdGenerator = no session tracking
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    // Create a fresh server for this request (stateless)
    const server = createServer(env);

    // Connect the server to the transport
    await server.connect(transport);

    // Handle the incoming HTTP request through the transport
    return transport.handleRequest(request);
  },
};