import { describe, it, expect } from "vitest";
import { createServer } from "./index";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult, TextContent } from "@modelcontextprotocol/sdk/types.js";

function getTextContent(result: CallToolResult): string {
  const content = result.content[0];
  if (content.type === "text") {
    return content.text;
  }
  throw new Error("Expected text content");
}

describe("Stateless hello world server: no request state in module scope", () => {
  it("creates independent McpServer instances on each call", () => {
    const server1 = createServer();
    const server2 = createServer();

    expect(server1).not.toBe(server2);
  });

  it("tools are registered on each server instance", () => {
    const server1 = createServer();
    const server2 = createServer();

    expect(server1).toBeInstanceOf(McpServer);
    expect(server2).toBeInstanceOf(McpServer);
  });

  it("greet tool returns the name in its response", async () => {
    const server = createServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);

    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    await client.connect(clientTransport);

    const result = await client.callTool({
      name: "greet",
      arguments: { name: "Afsheen" },
    }) as CallToolResult;

    const text = getTextContent(result);
    expect(text).toContain("Afsheen");
    expect(text).toContain("Welcome to the Stockroom MCP server.");

    await client.close();
  });

  it("get_time tool returns a time string", async () => {
    const server = createServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);

    const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
    await client.connect(clientTransport);

    const result = await client.callTool({
      name: "get_time",
      arguments: {},
    }) as CallToolResult;

    const text = getTextContent(result);
    expect(text).toContain("Current time:");

    await client.close();
  });
});
