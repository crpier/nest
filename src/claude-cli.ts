// Expose Claude as an explicit operator command, never as an ambient model-call fallback.
import { parseArgs } from "node:util";
import { claudeRunStatus, runClaude } from "./claude-runs.ts";
import { installationPaths } from "./installation-paths.ts";

/** Execute or recover a standalone external run. Returns false for invalid CLI syntax. */
export async function claudeCommand(args: Array<string>): Promise<boolean> {
	const [command, id, ...flags] = args;
	if (!id || (command !== "run" && command !== "status")) {
		return false;
	}
	let values;
	try {
		({ values } = parseArgs({
			args: flags,
			options: {
				state: { type: "string" },
				cwd: { type: "string" },
				model: { type: "string" },
			},
		}));
	} catch {
		return false;
	}
	if (Object.values(values).some((value) => !value.trim())) {
		return false;
	}
	const state = installationPaths(values.state).state;
	if (command === "status") {
		if (values.cwd !== undefined || values.model !== undefined) {
			return false;
		}
		try {
			const receipt = await claudeRunStatus(state, id);
			if (receipt) {
				process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
			} else {
				process.stderr.write("No Claude run receipt for this ID. That does not indicate a successful run.\n");
				process.exitCode = 1;
			}
		} catch {
			process.stderr.write("Cannot read the Claude run receipt. Check the ID and private state directory.\n");
			process.exitCode = 1;
		}
		return true;
	}
	if (!values.cwd || !values.model) {
		return false;
	}
	const stop = new AbortController();
	function interrupt() {
		stop.abort();
		process.stdin.destroy();
	}
	process.on("SIGINT", interrupt);
	process.on("SIGTERM", interrupt);
	try {
		if (process.stdin.isTTY) {
			process.stderr.write("Supply a reviewed prompt on stdin (for example, < brief.txt).\n");
			process.exitCode = 2;
			return true;
		}
		const chunks: Array<Buffer> = [];
		let length = 0;
		for await (const bytes of process.stdin.iterator({ destroyOnReturn: true }) as AsyncIterable<Buffer>) {
			// No encoding is set on this CLI's stdin: Node supplies Buffers.
			length += bytes.length;
			if (length > 64 * 1024) {
				throw new Error("Prompt exceeds 64 KiB");
			}
			chunks.push(bytes);
		}
		const receipt = await runClaude({
			id,
			state,
			checkout: values.cwd,
			model: values.model,
			prompt: Buffer.concat(chunks, length),
			signal: AbortSignal.any([stop.signal, AbortSignal.timeout(15 * 60_000)]),
			onActivity: () => {
				process.stderr.write("Claude Code is working.\n");
			},
		});
		process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
		if (receipt.status !== "completed") {
			process.stderr.write(
				receipt.status === "failed"
					? "Claude Code did not complete. Check the native client’s installation, sign-in, model access, and policy.\n"
					: "Claude Code was interrupted. Check the checkout before starting another run.\n",
			);
			process.exitCode = receipt.status === "failed" ? 1 : 130;
		}
	} catch {
		process.stderr.write(
			stop.signal.aborted
				? "Claude Code was interrupted. Check the receipt and checkout.\n"
				: "Cannot start this Claude run. Check the run ID, checkout, model, input, and private state. Use claude status before retrying.\n",
		);
		process.exitCode = stop.signal.aborted ? 130 : 1;
	} finally {
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", interrupt);
	}
	return true;
}
