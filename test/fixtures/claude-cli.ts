// Stand in for Claude Code's documented print-mode event stream without account or network access.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync } from "node:fs";
import { setImmediate, setTimeout } from "node:timers/promises";

const flags = process.argv.slice(2);
assert.deepEqual(flags, [
	"--print",
	"--output-format",
	"stream-json",
	"--verbose",
	"--disable-slash-commands",
	"--model",
	"claude-test-model",
	"--tools",
	"Read,Grep,Glob",
	"--strict-mcp-config",
	"--no-chrome",
	"--permission-mode",
	"default",
	"--permission-prompts",
	"none",
	"--no-session-persistence",
]);
const launchLog = process.env.NEST_CLAUDE_FIXTURE_LOG;
assert.ok(launchLog);
appendFileSync(launchLog, `${process.pid}\n`);
process.stdin.setEncoding("utf8");
let prompt = "";
for await (const chunk of process.stdin) {
	prompt += String(chunk);
}
if (prompt === "descendant") {
	const descendant = spawn(
		process.execPath,
		[
			"--eval",
			`
		process.on("SIGTERM", () => {});
		process.send("ready");
		setTimeout(() => {}, 8000);
	`,
		],
		{ stdio: ["ignore", "ignore", "ignore", "ipc"] },
	);
	await once(descendant, "message");
	appendFileSync(`${launchLog}.descendant`, `${descendant.pid}\n`);
}
process.stdout.write(`${JSON.stringify({ type: "assistant", message: { content: "not retained" } })}\n`);
if (prompt === "hold" || prompt.startsWith("Current request:\nhold\n\n") || prompt === "descendant") {
	// Never complete normally; the launcher stops us or the fixture cleans itself up.
	await setTimeout(10_000);
} else if (prompt === "bad") {
	process.stdout.write(`${"x".repeat(1024 * 1024 + 1)}\n`);
} else if (prompt === "fail") {
	process.stderr.write("private diagnostic\n");
	process.stdout.write(
		`${JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["private error"] })}\n`,
	);
	process.exitCode = 1;
} else {
	const line = JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: prompt === "api-error",
		...(prompt === "local-command" && { local_command: "/compact" }),
		permission_denials:
			prompt === "/compact" ? [{ tool_name: "Bash", tool_input: { command: "private denial detail" } }] : [],
		result: `Read ${process.cwd()} for ${prompt}`,
		usage: {
			input_tokens: 500,
			cache_read_input_tokens: 8000,
			cache_creation_input_tokens: 1500,
			output_tokens: 100,
		},
	});
	process.stdout.write(line.slice(0, 7));
	await setImmediate();
	process.stdout.write(`${line.slice(7)}\n`);
	process.stdout.write(`${JSON.stringify({ type: "system", subtype: "session_state_changed" })}\n`);
}
