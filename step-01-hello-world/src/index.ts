import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

interface Env {
  MCP_OBJECT: any;
}

/**
 * Factory function that creates a fresh McpServer instance for each request.
 * No request state is kept in module scope — each call creates an independent server.
 */
export function createServer() {
  const server = new McpServer(
    { name: "learn-mcp-step-01", version: "0.1.0" },
    {
      instructions:
        "This is a minimal MCP server with two tools: greet and get_time. Use greet to say hello, get_time to check the current time.",
    }
  );

  // Tool 1: greet
  server.registerTool(
    "greet",
    {
      description: "Return a friendly greeting for the given name.",
      inputSchema: {
        name: z.string().min(1).max(100).describe("The name to greet"),
      },
    },
    async ({ name }) => ({
      content: [{ type: "text", text: `Hello, ${name}! Welcome to the Stockroom MCP server.` }],
    })
  );

  // Tool 2: get_time
  server.registerTool(
    "get_time",
    {
      description: "Return the current time, optionally in a specific IANA timezone.",
      inputSchema: {
        timezone: z.string().optional().describe("IANA timezone identifier."),
      },
    },
    async ({ timezone }) => {
      const now = new Date();
      let timeString: string;
      try {
        timeString = timezone
          ? now.toLocaleString("en-US", { timeZone: timezone })
          : now.toISOString();
      } catch {
        timeString = now.toISOString() + " (invalid timezone, showing UTC)";
      }
      return { content: [{ type: "text", text: `Current time: ${timeString}` }] };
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
    const server = createServer();

    // Connect the server to the transport
    await server.connect(transport);

    // Handle the incoming HTTP request through the transport
    return transport.handleRequest(request);
  },
};
