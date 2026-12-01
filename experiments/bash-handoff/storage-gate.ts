// Pause one public Storage commit before SQLite or after its durability receipt.
import type { Storage, StorageWrite } from "@earendil-works/pi-durable";

export function gateStorage(
	storage: Storage,
	matches: (write: StorageWrite) => boolean,
	position: "before SQLite" | "after SQLite",
) {
	const reached = Promise.withResolvers<StorageWrite>();
	const release = Promise.withResolvers<void>();
	let used = false;
	let receipts = 0;
	const commit: Storage["commit"] = async (batches, receive, context) => {
		const write = used ? undefined : batches.flat().find(matches);
		if (write === undefined) {
			return storage.commit(batches, receive, context);
		}
		used = true;
		if (position === "before SQLite") {
			reached.resolve(write);
			await release.promise;
		}
		const result = await storage.commit(
			batches,
			(index, seq) => {
				receipts++;
				receive(index, seq);
			},
			context,
		);
		if (position === "after SQLite") {
			reached.resolve(write);
			await release.promise;
		}
		return result;
	};
	const wrapped: Storage = {
		commit,
		publishing: storage.publishing?.bind(storage),
		mintId: storage.mintId.bind(storage),
		conversation: storage.conversation.bind(storage),
		scanConversations: storage.scanConversations.bind(storage),
		entry: storage.entry.bind(storage),
		findLatestHeadMarker: storage.findLatestHeadMarker.bind(storage),
		scanEntries: storage.scanEntries.bind(storage),
		task: storage.task.bind(storage),
		scanTasks: storage.scanTasks.bind(storage),
		submission: storage.submission.bind(storage),
		scanSubmissions: storage.scanSubmissions.bind(storage),
		submissionByRequest: storage.submissionByRequest.bind(storage),
		findDocument: storage.findDocument.bind(storage),
		document: storage.document.bind(storage),
		scanDocuments: storage.scanDocuments.bind(storage),
		close: storage.close.bind(storage),
	};
	return { storage: wrapped, reached: reached.promise, release: release.resolve, receipts: () => receipts };
}
