// Read stored answers and resolve exact passages without starting source turns.
import type { Context } from "@earendil-works/chord/context";
import type {
	ConversationId,
	Cursor,
	EntryId,
	EntryQuery,
	EntryRecord,
	Harness,
	Tx,
} from "@earendil-works/pi-durable";
import { TurnFilesByAnswer, TurnFilesEntry } from "./turn-files.ts";

export type Passage = { conversation: ConversationId; entry: EntryId; message: number; part: number };
export type Citation = Passage & { start: number; end: number; expected: string };
export type ResolvedCitation = Passage & { start: number; end: number; text: string };
export type HistoryHit = Passage & { snippet: string };

/** The assistant text at a requested source range did not match the supplied selection. */
export class UnresolvedCitation extends Error {
	constructor() {
		super("Unresolved passage");
	}
}

/** Browse stored history across this Nest installation, including entries outside active model context. */
export class ConversationHistory {
	readonly #harness: Harness;

	constructor(harness: Harness) {
		this.#harness = harness;
	}

	/** Read one fork-aware history page. Unknown conversations return no page. */
	async read(
		conversation: ConversationId,
		query: Omit<EntryQuery, "conversationId">,
		limit: number,
		cursor: Cursor | undefined,
		context: Context,
	) {
		const source = await this.#harness.conversation(conversation, context);
		return source?.entries(query, limit, cursor, context);
	}

	/** Page file observations without returning transcript text. Follow `next` even when no observations match. */
	async readTurnFiles(
		conversation: ConversationId,
		query: Omit<EntryQuery, "conversationId">,
		limit: number,
		cursor: Cursor | undefined,
		context: Context,
	) {
		const page = await this.read(conversation, query, limit, cursor, context);
		return (
			page && {
				items: page.items
					.filter((entry) => TurnFilesEntry.is(entry))
					.map(({ id: entry, conversationId: source, data }) => ({ entry, source, ...data })),
				next: page.next,
			}
		);
	}

	/** Read a stored observation by its visible turn end, including the last turn inherited by a historical fork. */
	turnFilesAt(conversation: ConversationId, last: EntryId, context: Context) {
		return this.#harness.commit(async (tx) => {
			const visible = await tx.scanEntries(
				{ conversationId: conversation, minEntryId: last, maxEntryId: last },
				1,
			);
			const answer = visible.items[0];
			if (answer?.id !== last) {
				return undefined;
			}
			const source = answer.conversationId;
			const { record } = await tx.doc(TurnFilesByAnswer, source, String(last), null);
			if (!record) {
				return undefined;
			}
			const { entry, checkout } = record;
			const observation = (
				await tx.scanEntries({ conversationId: source, minEntryId: entry, maxEntryId: entry }, 1)
			).items[0];
			if (!observation || !TurnFilesEntry.is(observation)) {
				throw new Error("Missing recorded turn file observation");
			}
			return { entry, source, checkout, ...observation.data };
		}, context);
	}

	/** Stream literal, case-sensitive matches from original assistant entries, without duplicating inherited copies. */
	async *search(query: string, context: Context): AsyncGenerator<HistoryHit> {
		if (!query.trim()) {
			throw new Error("History query is empty");
		}
		let catalogCursor: Cursor | undefined;
		do {
			const catalog = await this.#harness.commit(
				(tx) => tx.scanConversations({}, 100, catalogCursor),
				context,
			);
			for (const conversation of catalog.items) {
				// The bound is inclusive; the original-entry check below also excludes the fork point.
				const bounds = { minEntryId: conversation.parent?.at };
				let cursor: Cursor | undefined;
				do {
					const page = await this.read(conversation.id, bounds, 100, cursor, context);
					for (const entry of page?.items ?? []) {
						if (entry.conversationId === conversation.id) {
							yield* entryMatches(entry, query);
						}
					}
					cursor = page?.next;
				} while (cursor !== undefined);
			}
			catalogCursor = catalog.next;
		} while (catalogCursor !== undefined);
	}
}

/** Validate all exact UTF-16 ranges against their named conversations before admitting input. */
export async function resolveCitations(
	tx: Tx,
	citations: ReadonlyArray<Citation>,
): Promise<Array<ResolvedCitation>> {
	const resolved: Array<ResolvedCitation> = [];
	for (const { conversation, entry, message, part, start, end, expected } of citations) {
		const { items } = await tx.scanEntries(
			{ conversationId: conversation, minEntryId: entry, maxEntryId: entry },
			1,
		);
		const row = items[0];
		const answer =
			row?.id === entry && row.conversationId === conversation ? row.model?.[message] : undefined;
		const block = answer?.role === "assistant" ? answer.content[part] : undefined;
		if (
			block?.type !== "text" ||
			!Number.isSafeInteger(start) ||
			!Number.isSafeInteger(end) ||
			start < 0 ||
			end <= start ||
			end > block.text.length ||
			splitsCharacter(block.text, start) ||
			splitsCharacter(block.text, end)
		) {
			throw new UnresolvedCitation();
		}
		const text = block.text.slice(start, end);
		if (text !== expected) {
			throw new UnresolvedCitation();
		}
		resolved.push({ conversation, entry, message, part, start, end, text });
	}
	return resolved;
}

function splitsCharacter(text: string, offset: number): boolean {
	return (text.codePointAt(offset - 1) ?? 0) > 0xff_ff;
}

function* entryMatches(entry: EntryRecord, query: string): Generator<HistoryHit> {
	for (const [message, answer] of (entry.model ?? []).entries()) {
		if (answer.role !== "assistant") {
			continue;
		}
		for (const [part, block] of answer.content.entries()) {
			if (block.type !== "text") {
				continue;
			}
			const offset = block.text.indexOf(query);
			if (offset !== -1) {
				const start = Math.max(0, offset - 60);
				const end = offset + query.length + 60;
				yield {
					conversation: entry.conversationId,
					entry: entry.id,
					message,
					part,
					snippet: block.text.slice(start, end),
				};
			}
		}
	}
}
