// Run foreground Python and send its host calls through Durable's nested Bash tool.
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { awaitWithContext } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import {
	defineExtension,
	defineTool,
	hook,
	LiveDoc,
	NestedCallDoc,
	ToolTask,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";

const worker = fileURLToPath(new URL("./monty-worker.py", import.meta.url));

export function createMontyExtension(python: string) {
	if (!isAbsolute(python)) {
		throw new Error("montyPython must be an absolute path to a trusted Python interpreter");
	}
	const tool = defineTool({
		name: "python",
		description:
			"Run a foreground Monty Python script. Use print() or a final expression for output. " +
			"Use bash(command) to run Bash in the checkout and wait for a dict with ok and output. " +
			"No direct host filesystem access. The script is not replayed after restart.",
		parameters: obj({ code: str({ maxLength: 16 * 1024 }) }),
		callers: ["model"],
		replay: "unsafe",
		execute: async ({ code }, api, context) => {
			const result = await runMonty(
				python,
				code,
				async (command) => {
					const bash = await api.executeTool("bash", { command, foreground: true }, context);
					const errors = bash.diagnostics.map((diagnostic) => diagnostic.message).join("\n");
					const output = typeof bash.structuredOutput === "string" ? bash.structuredOutput : "";
					return {
						ok: !bash.isError,
						output: [output, errors]
							.filter(Boolean)
							.join("\n")
							.slice(0, 64 * 1024),
					};
				},
				context,
			);
			return { isError: !result.ok, output: [{ type: "text", text: result.text }] };
		},
	});
	return defineExtension({
		name: "nest.monty",
		tools: [tool],
		hooks: [
			hook(ToolTask, {
				afterTool: async (call, result, api, context) => {
					if (
						call.name !== tool.name ||
						!result.diagnostics?.some(
							({ code }) => code === "interrupted" || code === "aborted" || code === "restart_limit",
						)
					) {
						return;
					}
					const live = await api.snapshot(LiveDoc, api.conversationId, context);
					const receipts: Array<string> = [];
					for (const slot of live?.nestedTools ?? []) {
						if (slot.parentTaskId !== api.taskId) {
							continue;
						}
						const key = slot.callId.slice(slot.parentCallId.length + 1);
						const saved = (await api.snapshot(NestedCallDoc, api.taskId, key, context))?.result;
						if (
							!saved ||
							saved.diagnostics.some(({ code }) => code === "interrupted" || code === "aborted")
						) {
							receipts.push(
								`Bash call ${key}: no confirmed result; inspect the checkout before repeating it.`,
							);
						} else if (saved.diagnostics.some(({ code }) => code === "abandoned")) {
							receipts.push(`Bash call ${key}: not started.`);
						} else {
							const output =
								typeof saved.structuredOutput === "string" ? saved.structuredOutput.slice(0, 1024) : "";
							receipts.push(
								`Bash call ${key}: saved ${saved.isError ? "error" : "result"}.${output ? `\n${output}` : ""}`,
							);
						}
					}
					return {
						...result,
						diagnostics: [
							...result.diagnostics,
							{
								severity: "warn",
								code: "nest.python-interruption",
								message: [
									"Python did not resume. Later calls in the script may not have run.",
									...receipts,
								].join("\n"),
							},
						],
					};
				},
			}),
		],
	});
}

async function runMonty(
	python: string,
	code: string,
	bash: (command: string) => Promise<{ ok: boolean; output: string }>,
	context: Context,
): Promise<{ ok: boolean; text: string }> {
	context.abortSignal?.throwIfAborted();
	const child = spawn(python, ["-I", worker], { detached: true, stdio: ["pipe", "pipe", "ignore"] });
	let spawnFailed = false;
	child.once("error", () => {
		spawnFailed = true;
	});
	child.stdin.on("error", () => {}); // Writes handle their own errors; the child can also exit between writes.
	const closed = new Promise<number | null>((resolve) => {
		child.once("close", resolve);
	});
	const frames = createInterface({ input: child.stdout, crlfDelay: Infinity });
	const lines = frames[Symbol.asyncIterator]();
	const send = (value: string | { ok: boolean; output: string }) =>
		awaitWithContext(
			new Promise<void>((resolve, reject) => {
				child.stdin.write(`${JSON.stringify(value)}\n`, (error) => (error ? reject(error) : resolve()));
			}),
			context,
		);
	try {
		await send(code);
		while (true) {
			const line = await awaitWithContext(lines.next(), context);
			if (line.done) {
				break;
			}
			// The worker protocol is a subprocess boundary, even though the worker file ships with Nest.
			const frame: unknown = JSON.parse(line.value);
			if (typeof frame === "object" && frame !== null && "kind" in frame) {
				if (frame.kind === "bash" && "command" in frame && typeof frame.command === "string") {
					await send(await bash(frame.command));
					continue;
				}
				if (
					frame.kind === "result" &&
					"ok" in frame &&
					typeof frame.ok === "boolean" &&
					"text" in frame &&
					typeof frame.text === "string"
				) {
					if ((await awaitWithContext(closed, context)) === 0) {
						return { ok: frame.ok, text: frame.text };
					}
					break;
				}
			}
			throw new Error("Invalid Monty worker response");
		}
	} catch (error) {
		context.abortSignal?.throwIfAborted();
		if (!spawnFailed) {
			throw error;
		}
	} finally {
		frames.close();
		child.stdin.destroy();
		if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
			try {
				// Stop the interpreter and its Monty subprocess, not other tools or shell descendants.
				process.kill(-child.pid, "SIGKILL");
			} catch {
				// It may have exited between the state check and the signal.
			}
		}
		await closed;
	}
	return {
		ok: false,
		text: "Monty worker exited without a result. Check the configured Python and pydantic-monty installation; earlier Bash calls may have run.",
	};
}
