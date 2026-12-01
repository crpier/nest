// Project durable usage and diagnostics without exposing provider payloads or tool content.
import type { Context } from "@earendil-works/chord/context";
import type { Usage } from "@earendil-works/pi-ai";
import { CompactionEntry, LiveDoc, ResetEntry, ToolResultEntry, UsageDoc } from "@earendil-works/pi-durable";
import type {
	ConversationId,
	Cursor,
	EntryId,
	EntryQuery,
	EntryRecord,
	Harness,
	ToolDiagnostic,
} from "@earendil-works/pi-durable";

export type MessageTelemetry = {
	conversation: ConversationId;
	entry: EntryId;
	message: number;
	timestamp: number;
	durationMs?: number;
} & (
	| {
			kind: "model";
			provider: string;
			model: string;
			stopReason: string;
			usage: Usage;
			/** Whole-response average, not a measurement of streaming decode speed. */
			outputTokensPerSecond?: number;
			diagnostics: ReadonlyArray<{ type: string; timestamp: number; code?: string | number }>;
	  }
	| {
			kind: "tool";
			name: string;
			isError: boolean;
			usage?: Usage;
			diagnostics: ReadonlyArray<Pick<ToolDiagnostic, "severity" | "code">>;
	  }
);

/** Read committed usage and diagnostics without starting a turn or modifying history. */
export class ConversationTelemetry {
	readonly #harness: Harness;

	constructor(harness: Harness) {
		this.#harness = harness;
	}

	/** Read this branch's own spend and current failure, not spend inherited from its parent. */
	async summary(conversation: ConversationId, context: Context) {
		if (!(await this.#harness.conversation(conversation, context))) {
			return;
		}
		const [usage, live] = await Promise.all([
			this.#harness.snapshot(UsageDoc, conversation, context),
			this.#harness.snapshot(LiveDoc, conversation, context),
		]);
		const failure = live?.runFailure;
		return {
			usage: usage ?? { models: {}, tools: {} },
			runFailure: failure && { reason: failure.reason, first: failure.first, inputs: failure.inputs },
		};
	}

	/** Estimate lost cache reuse from stored responses in this branch, without modifying history. */
	async cacheEstimate(conversation: ConversationId, context: Context) {
		const source = await this.#harness.conversation(conversation, context);
		if (!source) {
			return;
		}
		const tip = (await source.entries({}, 1, undefined, context)).items[0];
		const totals = { estimatedMisses: 0, estimatedMissedTokens: 0 };
		let latest: { entry: EntryId; message: number; estimatedMissedTokens: number } | undefined;
		if (!tip || tip.conversationId !== conversation) {
			return { ...totals, latest };
		}
		const query = { order: "ascending", maxEntryId: tip.id } as const;
		let previous: CacheBaseline | undefined;
		let cursor: Cursor | undefined;
		do {
			const page = await source.entries(query, 128, cursor, context);
			for (const entry of page.items) {
				if (entry.conversationId !== conversation) {
					continue;
				}
				if (CompactionEntry.is(entry) || ResetEntry.is(entry)) {
					previous = undefined;
					latest = undefined;
				}
				for (const [index, message] of (entry.model ?? []).entries()) {
					if (
						message.role !== "assistant" ||
						message.stopReason === "error" ||
						message.stopReason === "aborted"
					) {
						continue;
					}
					const { usage } = message;
					const tokens = usage.input + usage.cacheRead + usage.cacheWrite;
					if (tokens <= 0) {
						continue;
					}
					const model = `${message.provider}/${message.model}`;
					const baseline = previous?.model === model ? previous : undefined;
					const cacheSeen = usage.cacheRead + usage.cacheWrite > 0 || (baseline?.cacheSeen ?? false);
					const missed = baseline && cacheSeen ? Math.min(baseline.tokens, tokens) - usage.cacheRead : 0;
					previous = { model, tokens, cacheSeen };
					latest = undefined;
					if (missed > 1024) {
						totals.estimatedMisses++;
						totals.estimatedMissedTokens += missed;
						latest = { entry: entry.id, message: index, estimatedMissedTokens: missed };
					}
				}
			}
			cursor = page.next;
		} while (cursor !== undefined);
		return { ...totals, latest };
	}

	/** Page fork-aware model and tool metadata. Follow `next` even when a page contains no measurements. */
	async read(
		conversation: ConversationId,
		query: Omit<EntryQuery, "conversationId">,
		limit: number,
		cursor: Cursor | undefined,
		context: Context,
	) {
		const source = await this.#harness.conversation(conversation, context);
		if (!source) {
			return;
		}
		const page = await source.entries(query, limit, cursor, context);
		return {
			items: page.items.flatMap(messageTelemetry),
			next: page.next,
			before: page.next === undefined ? null : (page.items.at(-1)?.id ?? null),
		};
	}
}

type CacheBaseline = { model: string; tokens: number; cacheSeen: boolean };

function messageTelemetry(entry: EntryRecord): Array<MessageTelemetry> {
	return (entry.model ?? []).flatMap<MessageTelemetry>((message, index) => {
		if (message.role !== "assistant" && message.role !== "toolResult") {
			return [];
		}
		const location = {
			conversation: entry.conversationId,
			entry: entry.id,
			message: index,
			timestamp: message.timestamp,
			durationMs: message.durationMs,
		};
		if (message.role === "toolResult") {
			return [
				{
					...location,
					kind: "tool",
					name: message.toolName,
					isError: message.isError,
					usage: message.usage,
					diagnostics: ToolResultEntry.is(entry)
						? entry.data.diagnostics.map(({ severity, code }) => ({ severity, code }))
						: [],
				},
			];
		}
		return [
			{
				...location,
				kind: "model",
				provider: message.provider,
				model: message.model,
				stopReason: message.stopReason,
				usage: message.usage,
				outputTokensPerSecond:
					message.durationMs !== undefined && message.durationMs > 0
						? (message.usage.output * 1000) / message.durationMs
						: undefined,
				diagnostics: (message.diagnostics ?? []).map(({ type, timestamp, error }) => ({
					type,
					timestamp,
					code: error?.code,
				})),
			},
		];
	});
}
