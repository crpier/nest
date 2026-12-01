// Resolve canonical Git workspace identity and run commands in that checkout.
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";

export type CheckoutLocation = { checkout: string; project: string };

const exec = promisify(execFile);

/** Resolve a working checkout and the Git directory shared by its worktrees. */
export async function resolveCheckout(directory: string): Promise<CheckoutLocation> {
	const cwd = await realpath(directory);
	const worktree = await gitInCheckout(cwd, ["rev-parse", "--is-inside-work-tree", "--show-toplevel"]);
	if (!worktree.startsWith("true\n")) {
		throw new Error("Directory is not inside a Git working tree");
	}
	const commonDir = await gitInCheckout(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);

	// Remove only Git's record terminator; whitespace can be part of a path.
	return {
		checkout: await realpath(worktree.slice("true\n".length, -1)),
		project: await realpath(commonDir.slice(0, -1)),
	};
}

/** Run Git against the chosen checkout, ignoring ambient repository-location overrides. */
export async function gitInCheckout(
	cwd: string,
	args: ReadonlyArray<string>,
	signal?: AbortSignal,
): Promise<string> {
	const env = { ...process.env };
	delete env.GIT_DIR;
	delete env.GIT_WORK_TREE;
	delete env.GIT_COMMON_DIR;
	delete env.GIT_IMPLICIT_WORK_TREE;
	delete env.GIT_INDEX_FILE;
	delete env.GIT_OBJECT_DIRECTORY;
	delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
	delete env.GIT_NAMESPACE;
	return (await exec("git", args, { cwd, env, signal })).stdout;
}
