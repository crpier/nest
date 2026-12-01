// Stream replaceable progress snapshots; transcript history remains pageable by entry ID.
import { once } from "node:events";
import type { ServerResponse } from "node:http";
import { BACKGROUND_CONTEXT, withCancel } from "@earendil-works/chord/context";
import type { Conversation, ConversationView } from "@earendil-works/pi-durable";
import { clientProgress } from "./client-view.ts";

/** Subscribe for this response only. Disconnect stops observation, not the underlying work. */
export async function streamProgress(conversation: Conversation, response: ServerResponse): Promise<void> {
	const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
	response.once("close", cancel);
	if (response.destroyed) {
		cancel();
	}
	const watch = await conversation.watch(context, { min: 1, max: 1 });
	let previous: string | undefined;
	async function send(view: ConversationView): Promise<void> {
		const next = JSON.stringify(clientProgress(view));
		if (next === previous || response.destroyed) {
			return;
		}
		previous = next;
		if (!response.write(`${next}\n`)) {
			// Durable folds pending revisions while the listener waits. Do not queue each frame.
			await once(response, "drain", { signal: context.abortSignal }).catch((error: unknown) => {
				if (!context.abortSignal?.aborted) {
					throw error;
				}
			});
		}
	}
	try {
		if (response.destroyed) {
			return;
		}
		response.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" });
		await send(watch.value);
		if (context.abortSignal?.aborted) {
			return;
		}
		watch.start(async (call) => {
			if (call.kind === "value") {
				await send(call.value);
			} else {
				// Reconnect with a fresh snapshot; do not send raw watch failures.
				response.destroy();
			}
		});
		await watch.closed;
	} finally {
		await watch.stop();
		response.end();
	}
}
