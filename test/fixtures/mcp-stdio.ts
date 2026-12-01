// Disposable MCP server for exercising Nest's real stdio transport.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => ({
	tools: ["echo-value", "hidden"].map((name) => ({
		name,
		inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
	})),
}));
server.setRequestHandler(CallToolRequestSchema, ({ params }) => ({
	content: [
		{ type: "text", text: `${params.name}: ${params.arguments?.text}; ${process.env.NEST_MCP_FIXTURE}` },
	],
}));
await server.connect(new StdioServerTransport());
