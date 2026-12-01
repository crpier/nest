// Run Git against temporary repositories without the user's Git configuration or credentials.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export async function git(cwd: string, ...args: Array<string>): Promise<string> {
	const { stdout } = await exec(
		"git",
		["-c", "protocol.file.allow=always", "-c", "protocol.allow=never", ...args],
		{
			cwd,
			env: {
				PATH: process.env.PATH,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_TERMINAL_PROMPT: "0",
			},
		},
	);
	return stdout;
}
