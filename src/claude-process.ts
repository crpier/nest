// Run the official Claude Code CLI once; Claude owns the agent loop and authentication.
import { spawn } from "node:child_process";
import { setTimeout } from "node:timers/promises";
import { readClaudeResult } from "./claude-result.ts";
import type { ClaudeResult } from "./claude-result.ts";

/** A stopped launcher cannot certify what completed in the subprocess. */
export type ClaudeExecution = ClaudeResult | { status: "interrupted" };

/** Run a fresh request with no builtin execution or editing tools, and no shell interpolation. */
export async function executeClaude(input: {
	cwd: string;
	model: string;
	prompt: Buffer;
	signal: AbortSignal;
	onActivity: () => void;
}): Promise<ClaudeExecution> {
	if (input.signal.aborted) {
		return { status: "interrupted" };
	}
	const child = spawn(
		"claude",
		[
			"--print",
			"--output-format",
			"stream-json",
			"--verbose",
			"--disable-slash-commands",
			"--model",
			input.model,
			"--tools",
			"Read,Grep,Glob",
			"--strict-mcp-config",
			"--no-chrome",
			"--permission-mode",
			"default",
			"--permission-prompts",
			"none",
			"--no-session-persistence",
		],
		{ cwd: input.cwd, detached: true, stdio: ["pipe", "pipe", "ignore"] },
	);
	const closed = new Promise<number | null>((done) => {
		child.on("error", () => {
			/* The close event also follows a failed spawn. */
		});
		child.once("close", done);
	});
	let escalation: Promise<void> | undefined;
	function terminate() {
		if (escalation || child.pid === undefined) {
			return;
		}
		signalGroup(child.pid, "SIGTERM");
		const pid = child.pid;
		escalation = setTimeout(1000).then(() => {
			signalGroup(pid, "SIGKILL");
			child.stdout.destroy();
		});
	}
	input.signal.addEventListener("abort", terminate, { once: true });
	child.stdin.on("error", () => {
		/* A child that exits early may close stdin. */
	});
	child.stdin.end(input.prompt);
	try {
		const result = await readClaudeResult(child.stdout, input.onActivity).catch(() => {
			terminate();
			return { status: "failed" } as const;
		});
		const code = await closed;
		if (input.signal.aborted) {
			return { status: "interrupted" };
		}
		if (code !== 0 && result.status === "completed") {
			const { usage, permissionDenials } = result;
			return { status: "failed", usage, permissionDenials };
		}
		return result;
	} finally {
		input.signal.removeEventListener("abort", terminate);
		// The leader closing its pipes does not prove that the process group is gone.
		await escalation;
	}
}

function signalGroup(pid: number, signal: NodeJS.Signals) {
	try {
		process.kill(-pid, signal);
	} catch {
		// The group may already have exited. Do not retry using an unrelated process ID.
	}
}
