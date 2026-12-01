// Assemble a bounded session-wide excerpt from successful input receipts and final answers.
import type { Context } from "@earendil-works/chord/context";
import type {
	ConversationId,
	Cursor,
	EntryId,
	EntryRecord,
	Storage,
	SubmissionRecord,
} from "@earendil-works/pi-durable";
import { CitedInput, InspectionInput } from "./prompt-entries.ts";

const maxCharacters = 12_000;
const maxMembers = 24;
const maxReceipts = 16;
const maxPairs = 6;

type Pair = { entry: EntryId; answer: EntryId; prompt: string; conclusion: string };

/** Match an interactive input in a completed run without trusting text as provenance. */
export async function hasTitlePrompt(
	host: Storage,
	branch: ConversationId,
	answer: EntryId,
	context: Context,
) {
	const page = await host.scanSubmissions(
		{ conversationId: branch, status: "done", order: "descending" },
		maxReceipts,
		undefined,
		context,
	);
	for (const receipt of page.items) {
		if (isTitleInput(receipt) && receipt.answer === answer) {
			const record = (await host.entry(receipt.entry, context))?.entry;
			if (record && promptExcerpt(record)) {
				return true;
			}
		}
	}
	return false;
}

/** Read only the first successfully answered user input placed on the fork itself. */
export async function firstBranchTitlePrompt(host: Storage, branch: ConversationId, context: Context) {
	let cursor: Cursor | undefined;
	do {
		const page = await host.scanSubmissions(
			{ conversationId: branch, status: "done", order: "ascending" },
			maxReceipts,
			cursor,
			context,
		);
		for (const receipt of page.items) {
			if (!isTitleInput(receipt)) {
				continue;
			}
			const entry = (await host.entry(receipt.entry, context))?.entry;
			const text = entry?.conversationId === branch && promptExcerpt(entry);
			if (text) {
				return text;
			}
		}
		cursor = page.next;
	} while (cursor !== undefined);
}

/** Read each branch's own inputs once and sample branches before taking extra turns from any one. */
export async function titleEvidence(
	host: Storage,
	root: ConversationId,
	members: ReadonlyArray<ConversationId>,
	context: Context,
) {
	const selected = [
		root,
		...members
			.filter((id) => id !== root)
			.sort((a, b) => b - a)
			.slice(0, maxMembers - 1),
	];
	const [anchor, ...branches] = await Promise.all([
		readPairs(host, root, "ascending", context),
		...selected.map((branch) => readPairs(host, branch, "descending", context)),
	]);
	const lines: Array<string> = [];
	const entries = new Set<EntryId>();
	const answers = new Set<EntryId>();
	let remaining = maxCharacters;
	function add(branch: ConversationId, pair: Pair) {
		if (entries.has(pair.entry)) {
			return;
		}
		const conclusion = answers.has(pair.answer) ? "" : pair.conclusion;
		const line = JSON.stringify({
			branch: branch === root ? "root" : branch,
			prompt: pair.prompt,
			conclusion,
		});
		if (line.length + 1 <= remaining) {
			lines.push(line);
			entries.add(pair.entry);
			answers.add(pair.answer);
			remaining -= line.length + 1;
		}
	}
	if (anchor[0]) {
		add(root, anchor[0]);
	}
	for (let round = 0; round < maxPairs; round++) {
		for (const [index, pairs] of branches.entries()) {
			const pair = pairs[round];
			if (pair) {
				add(selected[index], pair);
			}
		}
	}
	return lines.join("\n");
}

async function readPairs(
	host: Storage,
	branch: ConversationId,
	order: "ascending" | "descending",
	context: Context,
) {
	const page = await host.scanSubmissions(
		{ conversationId: branch, status: "done", order },
		maxReceipts,
		undefined,
		context,
	);
	const pairs: Array<Pair> = [];
	for (const receipt of page.items) {
		if (!isTitleInput(receipt, "include-delegate-brief")) {
			continue;
		}
		const input = (await host.entry(receipt.entry, context))?.entry;
		const prompt = input && promptExcerpt(input);
		if (!prompt) {
			continue;
		}
		const reply = (await host.entry(receipt.answer, context))?.entry;
		const message = reply?.model?.find(({ role }) => role === "assistant");
		const conclusion =
			message?.role === "assistant"
				? clip(message.content.find((block) => block.type === "text")?.text ?? "", 160)
				: "";
		pairs.push({ entry: receipt.entry, answer: receipt.answer, prompt, conclusion });
		if (pairs.length === maxPairs || order === "ascending") {
			break;
		}
	}
	return pairs;
}

function isTitleInput(
	receipt: SubmissionRecord,
	mode?: "include-delegate-brief",
): receipt is Extract<SubmissionRecord, { type: "input"; status: "done" }> {
	return (
		receipt.type === "input" &&
		receipt.status === "done" &&
		(!receipt.requestId?.startsWith("nest.") ||
			(mode === "include-delegate-brief" && receipt.requestId.startsWith("nest.delegate-brief:")))
	);
}

function promptExcerpt(entry: EntryRecord) {
	if (InspectionInput.is(entry)) {
		return "";
	}
	if (CitedInput.is(entry)) {
		return clip(entry.data.instruction, 240);
	}
	const user = entry.model?.find(({ role }) => role === "user");
	if (!user || user.role !== "user") {
		return "";
	}
	const text =
		typeof user.content === "string"
			? user.content
			: (user.content.find((block) => block.type === "text")?.text ?? "");
	return clip(text, 240);
}

function clip(text: string, limit: number) {
	return text
		.slice(0, limit * 3)
		.replaceAll(/\s+/gu, " ")
		.trim()
		.slice(0, limit);
}
