// Record explicit external Claude runs without creating another Nest conversation store.
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { bool, compile, int, lit, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import type { Static } from "@earendil-works/pi-schema";
import { executeClaude } from "./claude-process.ts";
import { gitInCheckout, resolveCheckout } from "./project.ts";
import { claimWriter, isWriterActive } from "./writer-lock.ts";

const launchLease = "launch.sqlite";
const runId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;
const modelIdentifier = /^claude-[a-zA-Z0-9][a-zA-Z0-9.-]{1,93}$/u;
const usage = obj({
	uncachedInput: num(),
	cacheRead: num(),
	cacheWrite: num(),
	output: num(),
	totalInput: num(),
});
const observations = { usage: opt(usage), permissionDenials: opt(int({ minimum: 0 })) };
const receiptShape = obj({
	intent: obj({ checkout: str(), head: str(), branch: str(), model: str(), promptHash: str() }),
	result: union([
		obj({ status: lit("running") }),
		obj({ status: lit("interrupted") }),
		obj({ status: lit("failed"), ...observations }),
		obj({ status: lit("completed"), answer: str(), truncated: bool(), ...observations }),
	]),
});
const receiptSchema = compile(receiptShape);
type Receipt = Static<typeof receiptShape>;

/** Start one explicit run. Reusing an ID never starts another subprocess. */
export async function runClaude(input: {
	state: string;
	id: string;
	checkout: string;
	model: string;
	prompt: Buffer;
	signal: AbortSignal;
	onActivity: () => void;
}) {
	if (
		!modelIdentifier.test(input.model) ||
		!input.prompt.toString("utf8").trim() ||
		input.prompt.length > 64 * 1024
	) {
		throw new Error("Supply a Claude model identifier and a nonempty prompt of at most 64 KiB");
	}
	const location = await resolveCheckout(input.checkout);
	const [head, branch] = await Promise.all([
		gitInCheckout(location.checkout, ["rev-parse", "--verify", "HEAD"], input.signal),
		gitInCheckout(location.checkout, ["rev-parse", "--abbrev-ref", "HEAD"], input.signal),
	]);
	const intent = {
		checkout: location.checkout,
		head: head.trim(),
		branch: branch.trim(),
		model: input.model,
		promptHash: createHash("sha256").update(input.prompt).digest("hex"),
	};
	const directory = await runDirectory(input.state, input.id, true);
	if (!directory) {
		throw new Error("Cannot create Claude run receipt directory");
	}
	const writer = claimWriter(directory);
	try {
		const before = await loadReceipt(directory);
		if (before) {
			const previous = before.intent;
			if (
				previous.checkout !== intent.checkout ||
				previous.head !== intent.head ||
				previous.branch !== intent.branch ||
				previous.model !== intent.model ||
				previous.promptHash !== intent.promptHash
			) {
				throw new Error("This Claude run ID already belongs to a different request");
			}
			return publicReceipt(input.id, before, false);
		}
		input.signal.throwIfAborted();
		const launcher = claimWriter(directory, launchLease);
		try {
			await saveReceipt(directory, { intent, result: { status: "running" } });
			// A fresh installation can have created several ancestors. Flush their entries before dispatch.
			for (let parent = dirname(directory); ; parent = dirname(parent)) {
				await syncDirectory(parent);
				if (parent === dirname(parent)) {
					break;
				}
			}
			const result = await executeClaude({ ...input, cwd: location.checkout });
			await saveReceipt(directory, { intent, result });
			return publicReceipt(input.id, { intent, result }, false);
		} finally {
			launcher.close();
		}
	} finally {
		writer.close();
	}
}

/** Recover a saved outcome without spawning Claude or inferring success after a lost launcher. */
export async function claudeRunStatus(state: string, id: string) {
	const directory = await runDirectory(state, id, false);
	if (!directory) {
		return undefined;
	}
	const receipt = await loadReceipt(directory);
	if (!receipt || receipt.result.status !== "running") {
		return receipt && publicReceipt(id, receipt, false);
	}
	if (isWriterActive(directory, launchLease)) {
		return publicReceipt(id, receipt, true);
	}
	// The launcher may have committed completion between our first read and the lease probe.
	return publicReceipt(id, (await loadReceipt(directory)) ?? receipt, false);
}

function publicReceipt(id: string, receipt: Receipt, active: boolean) {
	const { checkout, head, branch, model } = receipt.intent;
	return {
		id,
		checkout,
		head,
		branch,
		model,
		...(!active && receipt.result.status === "running" ? { status: "interrupted" as const } : receipt.result),
	};
}

async function runDirectory(state: string, id: string, create: boolean) {
	if (!runId.test(id)) {
		throw new Error("Use a run ID of 1–64 letters, digits, hyphens, or underscores");
	}
	const runs = join(state, "claude-runs");
	const directory = join(runs, id);
	for (const path of [state, runs, directory]) {
		if (create) {
			await mkdir(path, { mode: 0o700, recursive: path === state }).catch((error: unknown) => {
				if (errorCode(error) !== "EEXIST") {
					throw error;
				}
			});
		}
		const metadata = await lstat(path).catch((error: unknown) => {
			if (errorCode(error) !== "ENOENT") {
				throw error;
			}
		});
		if (!metadata) {
			return undefined;
		}
		if (!metadata.isDirectory() || metadata.uid !== process.getuid?.() || (metadata.mode & 0o077) !== 0) {
			throw new Error("Claude run state must be private and owned by the current user");
		}
	}
	return directory;
}

async function loadReceipt(directory: string) {
	const file = await readFile(join(directory, "receipt.json"), "utf8").catch((error: unknown) => {
		if (errorCode(error) !== "ENOENT") {
			throw error;
		}
	});
	if (file === undefined) {
		return undefined;
	}
	const value: unknown = JSON.parse(file);
	if (!receiptSchema.check(value)) {
		throw new Error("Invalid saved Claude run receipt");
	}
	return value;
}

async function saveReceipt(directory: string, receipt: Receipt) {
	const temporary = join(directory, `${randomUUID()}.tmp`);
	try {
		const file = await open(temporary, "wx", 0o600);
		try {
			await file.writeFile(JSON.stringify(receipt));
			await file.sync();
		} finally {
			await file.close();
		}
		await rename(temporary, join(directory, "receipt.json"));
		await syncDirectory(directory);
	} finally {
		await rm(temporary, { force: true });
	}
}

async function syncDirectory(path: string) {
	const directory = await open(path, "r");
	try {
		await directory.sync();
	} finally {
		await directory.close();
	}
}

function errorCode(error: unknown) {
	return error && typeof error === "object" && "code" in error ? error.code : undefined;
}
