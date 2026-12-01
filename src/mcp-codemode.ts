// Expose approved MCP tools to Pi Durable's QuickJS code mode, not to arbitrary script bindings.
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import type { CodemodeRunOptions } from "@earendil-works/pi-codemode";
import { section } from "@earendil-works/pi-durable";
import { createCodemodeTool } from "@earendil-works/pi-durable/codemode";
import type { CodemodeNamespace } from "@earendil-works/pi-durable/codemode";

/** Open the sandbox only when at least one MCP tool was discovered. */
export function openMcpCodemode(namespaces: ReadonlyArray<CodemodeNamespace>, allowed: ReadonlySet<string>) {
	const sandbox = new McpScriptSandbox({ memoryLimitBytes: 256 * 1024 * 1024 });
	const tool = createCodemodeTool({ sandbox, namespaces, models: false });
	return {
		tool: {
			...tool,
			description:
				"Run raw JavaScript as an async function body in QuickJS. Scripts have no Node, filesystem, network, or timers and call only the configured MCP tools. Use await searchTools(query, { namespace?, limit? }), await describeTool(name), await describeNamespace(name), or ALL_TOOLS to discover them. Call a tool with await tools[name](args); check result.isError and read result.content or result.structuredContent. Check result.truncated and result.structuredContentOmitted before treating data as complete. Scripts run at most 120 seconds; an optional first-line @options timeout_ms may shorten this. Use return or text() to show filtered results. An interrupted script does not resume after a daemon restart. Calls already sent may have taken effect.",
			// A changed server declaration can bind the same tool name to a different destination after restart.
			replay: "unsafe",
			execute(args, api, context) {
				return tool.execute(
					args,
					{
						...api,
						async agent(context) {
							const agent = await api.agent(context);
							return { ...agent, callable: agent.callable.filter(({ name }) => allowed.has(name)) };
						},
						async executeTool(name, args, context, options) {
							if (!allowed.has(name)) {
								throw new Error("Only configured MCP tools are callable in this script");
							}
							return api.executeTool(name, args, context, options);
						},
					},
					context,
				);
			},
		} satisfies typeof tool,
		section: section("mcp_servers", ({ agent }) => {
			const reachable = namespaces.filter(({ prefix }) =>
				agent.callable.some(({ name }) => allowed.has(name) && name.startsWith(prefix)),
			);
			return reachable.length
				? [
						"Find allowlisted MCP tools in codemode with searchTools(query, { namespace }) or describeNamespace(namespace).",
						...reachable.map(({ name, description }) => `- ${name}${description ? `: ${description}` : ""}`),
					].join("\n")
				: undefined;
		}),
		close: () => sandbox.close(),
	};
}

const maxScriptMs = 120_000;

class McpScriptSandbox extends CodemodeSandbox {
	override start(code: string, options: CodemodeRunOptions) {
		// Durable uses start(), which does not inherit the sandbox constructor's execute() timeout.
		return super.start(code, {
			...options,
			timeoutMs: Math.min(options.timeoutMs ?? maxScriptMs, maxScriptMs),
		});
	}
}
