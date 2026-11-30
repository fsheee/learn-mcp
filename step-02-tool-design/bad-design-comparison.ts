// Deliberately badly designed version of get_note for comparison
// This demonstrates anti-patterns that confuse models

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

interface Env {
  NOTES: KVNamespace;
}

export function createBadServer(env: Env) {
  const server = new McpServer(
    { name: "learn-mcp-step-02-bad", version: "0.1.0" },
    {
      instructions: "Notes server.",
    }
  );

  // BAD TOOL: vague name, loose schema, no description
  server.registerTool(
    "note",  // Vague: noun only, no verb — what does it do?
    {
      // NO description — model has to guess from name alone
      description: "",
      inputSchema: {
        // Loose schema: optional everything, no constraints, no descriptions
        id: z.string().optional(),
        action: z.string().optional(), // Ambiguous: read? write? delete?
        data: z.string().optional(),   // What format? max length? purpose?
      },
      // NO annotations — model doesn't know if it reads or writes
      annotations: {},
    },
    async ({ id, action, data }) => {
      // Implicit behavior based on action string — model must guess valid values
      if (action === "read" || !action) {
        if (!id) {
          // Throws instead of returning recoverable error
          throw new Error("id required for read");
        }
        const value = await env.NOTES.get(id);
        if (value === null) {
          throw new Error("not found");
        }
        return { content: [{ type: "text", text: value }] };
      }
      if (action === "write") {
        if (!id || !data) throw new Error("id and data required");
        await env.NOTES.put(id, data);
        return { content: [{ type: "text", text: "ok" }] };
      }
      if (action === "delete") {
        if (!id) throw new Error("id required");
        await env.NOTES.delete(id);
        return { content: [{ type: "text", text: "deleted" }] };
      }
      throw new Error(`unknown action: ${action}`);
    }
  );

  return server;
}