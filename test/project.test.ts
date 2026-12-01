import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { resolveCheckout } from "../src/project.ts";

async function temporaryDirectory(t: TestContext): Promise<string> {
	const path = await mkdtemp(join(tmpdir(), "nest-project-"));
	t.after(() => rm(path, { recursive: true, force: true }));
	return realpath(path);
}

const gitEnv = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };

function git(cwd: string, ...args: Array<string>): void {
	execFileSync("git", ["-c", "init.defaultBranch=main", ...args], { cwd, env: gitEnv });
}

void test("linked worktrees share a project while unrelated repositories do not", async (t) => {
	const root = await temporaryDirectory(t);
	const checkout = join(root, "primary\ncheckout ");
	const linked = join(root, "linked");
	const unrelated = join(root, "unrelated");
	git(root, "init", "--template=", checkout);
	git(
		checkout,
		"-c",
		"user.name=Nest Test",
		"-c",
		"user.email=nest@example.test",
		"commit",
		"--allow-empty",
		"-qm",
		"Initial commit",
	);
	git(checkout, "worktree", "add", "--quiet", "--detach", linked);
	git(root, "init", "--template=", unrelated);

	const nested = join(linked, "nested");
	const alias = join(root, "alias");
	await mkdir(nested);
	await symlink(nested, alias);

	const project = join(checkout, ".git");
	assert.deepEqual(await resolveCheckout(checkout), { checkout, project });
	assert.deepEqual(await resolveCheckout(alias), { checkout: linked, project });
	assert.deepEqual(await resolveCheckout(unrelated), {
		checkout: unrelated,
		project: join(unrelated, ".git"),
	});
});

void test("rejects paths outside Git working trees", async (t) => {
	const root = await temporaryDirectory(t);
	const checkout = join(root, "checkout");
	const bare = join(root, "bare");
	const file = join(checkout, "file");
	git(root, "init", "--template=", checkout);
	git(root, "init", "--bare", "--template=", bare);
	await writeFile(file, "");

	for (const path of [root, bare, join(checkout, ".git"), file, join(checkout, "missing"), ""]) {
		await assert.rejects(resolveCheckout(path), `Should reject ${JSON.stringify(path)}`);
	}
});

void test("discovers the checkout from the directory even with ambient repository overrides", async (t) => {
	const root = await temporaryDirectory(t);
	const checkout = join(root, "checkout");
	const other = join(root, "other");
	git(root, "init", "--template=", checkout);
	git(root, "init", "--template=", other);

	const result = execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"--eval",
			`
		import { resolveCheckout } from ${JSON.stringify(new URL("../src/project.ts", import.meta.url).href)};
		console.log(JSON.stringify(await resolveCheckout(process.argv[1])));
	`,
			checkout,
		],
		{
			encoding: "utf8",
			env: {
				...gitEnv,
				GIT_DIR: join(other, ".git"),
				GIT_COMMON_DIR: join(other, ".git"),
				GIT_WORK_TREE: other,
			},
		},
	);
	assert.deepEqual(JSON.parse(result), { checkout, project: join(checkout, ".git") });
});
