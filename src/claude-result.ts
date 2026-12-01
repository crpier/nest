// Decode the bounded, documented Claude Code stream and retain only the final answer and usage.
import { arr, bool, compile, int, lit, nullable, obj, opt, str, unknown } from "@earendil-works/pi-schema";

const count = opt(nullable(int({ minimum: 0, maximum: 1_000_000_000_000 })));
const usage = obj(
	{
		input_tokens: count,
		cache_read_input_tokens: count,
		cache_creation_input_tokens: count,
		output_tokens: count,
	},
	{ open: true },
);
const result = compile(
	obj(
		{
			type: lit("result"),
			subtype: str(),
			is_error: bool(),
			result: opt(str()),
			usage: opt(usage),
			permission_denials: opt(arr(unknown())),
			local_command: opt(str()),
		},
		{ open: true },
	),
);
const envelope = compile(obj({ type: str() }, { open: true }));

export type ClaudeUsage = {
	uncachedInput: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
	totalInput: number;
};

export type ClaudeResult = (
	| { status: "failed" }
	| { status: "completed"; answer: string; truncated: boolean }
) & { usage?: ClaudeUsage; permissionDenials?: number };

/** Consume JSON lines without saving the transcript or exposing provider diagnostics. */
export async function readClaudeResult(
	stream: AsyncIterable<Buffer>,
	onActivity: () => void,
): Promise<ClaudeResult> {
	const lineLimit = 1024 * 1024;
	const totalLimit = 16 * lineLimit;
	let received = 0;
	let pending: Buffer = Buffer.alloc(0);
	let terminal: ClaudeResult | undefined;
	for await (const chunk of stream) {
		received += chunk.length;
		if (received > totalLimit) {
			throw invalidStream();
		}
		let start = 0;
		for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
			append(chunk.subarray(start, end));
			consume();
			start = end + 1;
		}
		append(chunk.subarray(start));
	}
	consume();
	return terminal ?? { status: "failed" };

	function append(chunk: Buffer) {
		if (pending.length + chunk.length > lineLimit) {
			throw invalidStream();
		}
		if (chunk.length > 0) {
			pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
		}
	}

	function consume() {
		const line = pending.toString("utf8").trim();
		pending = Buffer.alloc(0);
		if (!line) {
			return;
		}
		let event: unknown;
		try {
			event = JSON.parse(line);
		} catch {
			throw invalidStream();
		}
		if (!envelope.check(event)) {
			throw invalidStream();
		}
		if (terminal) {
			// The CLI can emit status metadata after its one terminal result.
			if (event.type !== "system" && event.type !== "rate_limit_event") {
				throw invalidStream();
			}
			return;
		}
		if (event.type === "assistant") {
			onActivity();
		}
		if (event.type !== "result") {
			return;
		}
		if (!result.check(event)) {
			throw invalidStream();
		}
		const raw = event.usage;
		// Missing buckets aren't evidence of zero billing or a cache miss.
		const counters =
			typeof raw?.input_tokens === "number" &&
			typeof raw.cache_read_input_tokens === "number" &&
			typeof raw.cache_creation_input_tokens === "number" &&
			typeof raw.output_tokens === "number"
				? {
						uncachedInput: raw.input_tokens,
						cacheRead: raw.cache_read_input_tokens,
						cacheWrite: raw.cache_creation_input_tokens,
						output: raw.output_tokens,
						totalInput: raw.input_tokens + raw.cache_read_input_tokens + raw.cache_creation_input_tokens,
					}
				: undefined;
		const reported = {
			...(counters && { usage: counters }),
			...(event.permission_denials && { permissionDenials: event.permission_denials.length }),
		};
		const answerLimit = 32 * 1024;
		terminal =
			event.subtype === "success" &&
			!event.is_error &&
			event.local_command === undefined &&
			event.result !== undefined
				? {
						status: "completed",
						answer: event.result.slice(0, answerLimit),
						truncated: event.result.length > answerLimit,
						...reported,
					}
				: { status: "failed", ...reported };
	}
}

function invalidStream() {
	return new Error("Invalid or oversized Claude Code output");
}
