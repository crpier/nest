// Make the built-in investigation guide and scoped SQL available to an explicitly requested turn.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, GenerationTask, hook, LiveDoc } from "@earendil-works/pi-durable";
import type { ConversationId, EntryId, EntryRecord, Harness, Tx } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { InspectionInput } from "./prompt-entries.ts";
import type { InspectionScope } from "./prompt-entries.ts";
import type { RuntimeTimeline, TimelinePage } from "./runtime-timeline.ts";

const source = import.meta.dirname;
const durable = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-durable")));
const guidePath = join(source, "..", "skills", "nest-inspect", "SKILL.md");
const guide = `${readFileSync(guidePath, "utf8")}\nInstalled source:\n- Nest: ${source}\n- Durable types: ${join(durable, "types.d.ts")}\n- SQLite migrations: ${join(durable, "storage", "sqlite", "migrations.js")}`;
const worker = join(source, "nest-inspect-sql.mjs");
const maxBytes = 2 * 1024 * 1024;
const pageSize = 128;

/** An explicit inspection request cannot be admitted with the supplied scope. */
export class InvalidInspectionRequest extends Error {}

/** Pin a transcript prefix from an explicit follow-up, not from a model call or a background report. */
export async function inspectionScope(
	tx: Tx,
	target: ConversationId,
	text: string,
): Promise<InspectionScope | undefined> {
	if (!/^\/nest-inspect(?:\s|$)/u.test(text)) {
		return;
	}
	const option = /^\/nest-inspect\s+--chat(?:=([^\s]*)|(?=\s|$))/u.exec(text);
	const requested = option ? (option[1] ?? "") : undefined;
	const id = requested === undefined ? target : Number(requested);
	if (
		!Number.isSafeInteger(id) ||
		id < 1 ||
		id >= Number.MAX_SAFE_INTEGER ||
		(requested !== undefined && String(id) !== requested)
	) {
		throw new InvalidInspectionRequest("Use --chat=<conversation-id> to select an inspection source");
	}
	// A direct user request supplied the numeric conversation ID; the transaction resolves it below.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion
	const conversation = id as ConversationId;
	if (requested !== undefined && !(await tx.conversation(conversation))) {
		throw new InvalidInspectionRequest("Unknown inspection source conversation");
	}
	const through = await tx.latestEntryId(conversation);
	return { conversation, through: through ?? null, runtimeCutoffMs: Date.now() };
}

/** Install the guide and read-only SQL independently of the workspace's skill catalog. */
export function createNestInspect(harness: () => Harness, runtime?: RuntimeTimeline) {
	const load = defineTool({
		name: "nest_inspect_guide",
		description:
			"Required guide for investigating how a Nest conversation ran (tool calls, failures, usage). For past decisions, use recall instead.",
		parameters: obj({}),
		callers: ["model"],
		replay: "safe",
		execute: async () => textResult(guide),
	});
	const query = defineTool({
		name: "nest_inspect_query",
		description:
			"Run one read-only SQLite SELECT on the transcript authorized by the user's current /nest-inspect request. Use nest_inspect_guide before investigating unless the guide is already supplied.",
		parameters: obj({
			sql: str({ minLength: 1, maxLength: 8192 }),
			before: opt(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 })),
			runtimeBefore: opt(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER - 1 })),
		}),
		callers: ["model"],
		replay: "safe",
		execute: async ({ sql, before, runtimeBefore }, api, context) => {
			const scope = (await investigationForRun(harness(), api.conversationId, context))?.data;
			if (!scope) {
				return {
					...textResult("SQL requires a fresh user /nest-inspect request as the first input of this run."),
					isError: true,
				};
			}
			const timeline =
				scope.runtimeCutoffMs === undefined
					? undefined
					: runtime?.read(scope.conversation, scope.runtimeCutoffMs, runtimeBefore);
			return queryTranscript(harness(), scope, sql, before, context, timeline);
		},
	});
	return defineExtension({
		name: "nest.inspect",
		tools: [load, query],
		hooks: [
			hook(GenerationTask, {
				async beforeRequest({ messages }, api, context) {
					const active = await investigationForRun(harness(), api.conversationId, context);
					if (active) {
						const text = `The user invoked the built-in nest-inspect skill for conversation ${active.data.conversation}. Follow this guide.\n\n${guide}`;
						return { messages: [...messages, { role: "system", content: text, timestamp: 0 }] };
					}
				},
			}),
		],
	});
}

async function investigationForRun(harness: Harness, target: ConversationId, context: Context) {
	const first = (await harness.snapshot(LiveDoc, target, context))?.run?.first;
	if (first === undefined) {
		return;
	}
	const entry = await harness.commit((tx) => tx.entry(InspectionInput, first), context);
	if (entry?.conversationId === target) {
		return entry;
	}
}

async function queryTranscript(
	harness: Harness,
	scope: InspectionScope,
	sql: string,
	before: number | undefined,
	context: Context,
	timeline?: TimelinePage,
) {
	const conversation = await harness.conversation(scope.conversation, context);
	if (!conversation) {
		return { ...textResult("Unknown investigation conversation."), isError: true };
	}
	let entries: ReadonlyArray<EntryRecord> = [];
	let more = false;
	if (scope.through !== null && before !== 1) {
		// Both bounds are safe entry positions; a position need not identify an actual entry.
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion
		const maxEntryId = Math.min(scope.through, before === undefined ? scope.through : before - 1) as EntryId;
		const page = await conversation.entries({ maxEntryId }, pageSize, undefined, context);
		entries = page.items;
		more = page.next !== undefined;
	}
	const records: Array<string> = [];
	let bytes = 0;
	for (const entry of entries) {
		const record = JSON.stringify(entry);
		bytes += Buffer.byteLength(record);
		if (bytes > maxBytes) {
			if (!records.length) {
				return {
					...textResult(`Entry ${entry.id} exceeds the slice limit. Use before=${entry.id} to skip it.`),
					isError: true,
				};
			}
			more = true;
			break;
		}
		records.push(record);
	}
	const last = entries[records.length - 1]?.id;
	const input = JSON.stringify({
		sql,
		records,
		runtimeRows: timeline?.rows ?? [],
		runtimeAvailable: timeline !== undefined,
		nextRuntimeBefore: timeline?.next ?? null,
		scope,
		first: last ?? null,
		last: entries[0]?.id ?? null,
		nextBefore: more ? last : null,
	});
	return runSql(input, context);
}

function runSql(
	input: string,
	context: Context,
): Promise<ReturnType<typeof textResult> & { isError?: true }> {
	return new Promise((resolve) => {
		const child = execFile(
			process.execPath,
			["--max-old-space-size=64", worker],
			{
				env: {},
				timeout: 2500,
				killSignal: "SIGKILL",
				maxBuffer: 64 * 1024,
				signal: context.abortSignal,
			},
			(error, stdout) => {
				if (!error) {
					resolve(textResult(stdout));
				} else {
					const text =
						error.code === 2 && stdout
							? stdout
							: "SQL worker unavailable or query exceeded its time or output limit.";
					resolve({ ...textResult(text), isError: true });
				}
			},
		);
		child.stdin?.on("error", () => {});
		child.stdin?.end(input);
	});
}

function textResult(text: string) {
	return { output: [{ type: "text" as const, text }] };
}
