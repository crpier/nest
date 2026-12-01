// Store the daemon's local, best-effort timeline without touching the execution database.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SQLOutputValue } from "node:sqlite";
import type { CommitObservation, Harness } from "@earendil-works/pi-durable";
import { projectRuntimeEvents } from "./runtime-events.ts";
import type { RuntimeEvent } from "./runtime-events.ts";

export type TimelinePage = { rows: Array<Record<string, SQLOutputValue>>; next: number | null };
const batchLimit = 4096;
const pageSize = 128;

/** A separate local database; recorder errors do not stop or change Durable work. */
export class RuntimeTimeline {
	readonly #db: DatabaseSync;
	readonly #daemon = randomUUID();
	readonly #active = new Map<number, number>();
	readonly #backoffs = new Map<number, number>();
	readonly #insert;
	readonly #select;
	#observation?: CommitObservation;
	#pending: Array<RuntimeEvent> = [];
	#timer?: NodeJS.Immediate;
	#overflow = false;
	#failed = false;

	constructor(db: DatabaseSync) {
		this.#db = db;
		db.exec(`
			PRAGMA journal_mode = WAL;
			PRAGMA synchronous = NORMAL;
			CREATE TABLE IF NOT EXISTS runtime_events (
				id INTEGER PRIMARY KEY, kind TEXT NOT NULL, at_ms INTEGER NOT NULL,
				daemon_id TEXT NOT NULL, durable_seq INTEGER, conversation_id INTEGER,
				submission_id INTEGER, held_ref TEXT, entry_id INTEGER, outcome TEXT,
				attempt INTEGER, retry_at_ms INTEGER, previous_daemon_id TEXT
			) STRICT;
			CREATE UNIQUE INDEX IF NOT EXISTS runtime_submission_kind ON runtime_events(submission_id, kind)
				WHERE submission_id IS NOT NULL;
			CREATE UNIQUE INDEX IF NOT EXISTS runtime_held_kind ON runtime_events(held_ref, kind)
				WHERE held_ref IS NOT NULL;
			CREATE INDEX IF NOT EXISTS runtime_conversation ON runtime_events(conversation_id, id DESC);
			CREATE INDEX IF NOT EXISTS runtime_daemon ON runtime_events(kind, daemon_id, id DESC);
		`);
		this.#insert = db.prepare(`INSERT INTO runtime_events
			(kind, at_ms, daemon_id, durable_seq, conversation_id, submission_id, held_ref, entry_id, outcome, attempt, retry_at_ms, previous_daemon_id)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`);
		this.#select = db.prepare(`SELECT * FROM runtime_events
			WHERE (conversation_id = ? OR conversation_id IS NULL) AND at_ms < ? AND id < ?
			ORDER BY id DESC LIMIT ?`);
		for (const { conversation_id, entry_id } of db
			.prepare(`
			SELECT conversation_id, entry_id FROM runtime_events e WHERE kind = 'turn_started'
			AND NOT EXISTS (SELECT 1 FROM runtime_events later
				WHERE later.conversation_id = e.conversation_id AND later.id > e.id
				AND later.kind IN ('turn_started', 'turn_ended'))
		`)
			.iterate()) {
			// SQLite rows are untyped at the driver boundary.
			if (typeof conversation_id === "number" && typeof entry_id === "number") {
				this.#active.set(conversation_id, entry_id);
			}
		}
		const previous = db
			.prepare("SELECT daemon_id FROM runtime_events WHERE kind = 'daemon_started' ORDER BY id DESC LIMIT 1")
			.get()?.daemon_id;
		const atMs = Date.now();
		if (
			typeof previous === "string" &&
			!db
				.prepare("SELECT 1 FROM runtime_events WHERE kind = 'daemon_stopped' AND daemon_id = ?")
				.get(previous)
		) {
			this.#pending.push({ kind: "daemon_unclean_exit", atMs, previousDaemonId: previous });
		}
		this.#pending.push({ kind: "daemon_started", atMs });
		this.#flush();
	}

	/** Start observing committed changes before resuming Durable work. */
	attach(harness: Harness): void {
		this.#observation = harness.observeCommits({
			advance: (publication) => {
				if (this.#failed) {
					return;
				}
				const events = projectRuntimeEvents(publication, this.#active, this.#backoffs, Date.now());
				for (const event of events) {
					if (this.#pending.length === batchLimit) {
						this.#overflow = true;
						break;
					}
					this.#pending.push(event);
				}
				if (events.length && !this.#timer) {
					this.#timer = setImmediate(() => this.#flush());
				}
			},
			end() {},
		});
	}

	/** Read one page for this branch plus installation lifecycle events, prior to the investigation. */
	read(conversation: number, cutoffMs: number, before?: number): TimelinePage | undefined {
		this.#flush();
		try {
			const rows = this.#select.all(conversation, cutoffMs, before ?? Number.MAX_SAFE_INTEGER, pageSize + 1);
			const last = rows[pageSize - 1]?.id;
			return {
				rows: rows.slice(0, pageSize),
				next: rows.length > pageSize && typeof last === "number" ? last : null,
			};
		} catch {
			return undefined;
		}
	}

	/** A stopped marker means the daemon finished draining and closed its backend. */
	close(result: "stopped" | "failed"): void {
		this.#observation?.detach();
		if (result === "stopped" && !this.#failed) {
			this.#pending.push({ kind: "daemon_stopped", atMs: Date.now() });
		}
		this.#flush();
		try {
			this.#db.close();
		} catch {
			process.stderr.write("Nest could not close runtime telemetry.\n");
		}
	}

	#flush(): void {
		clearImmediate(this.#timer);
		this.#timer = undefined;
		if (this.#failed || !this.#pending.length) {
			return;
		}
		if (this.#overflow) {
			this.#pending.push({ kind: "telemetry_gap", atMs: Date.now() });
			this.#overflow = false;
		}
		try {
			this.#db.exec("BEGIN IMMEDIATE");
			for (const event of this.#pending) {
				this.#insert.run(
					event.kind,
					event.atMs,
					this.#daemon,
					event.seq ?? null,
					event.conversationId ?? null,
					event.submissionId ?? null,
					event.heldRef ?? null,
					event.entryId ?? null,
					event.outcome ?? null,
					event.attempt ?? null,
					event.retryAtMs ?? null,
					event.previousDaemonId ?? null,
				);
			}
			this.#db.exec("COMMIT");
		} catch {
			try {
				if (this.#db.isTransaction) {
					this.#db.exec("ROLLBACK");
				}
			} catch {
				// The recorder is disabled below; it must not affect execution.
			}
			this.#failed = true;
			process.stderr.write("Nest could not persist runtime telemetry. Recording is disabled for this run.\n");
		} finally {
			this.#pending = [];
		}
	}
}

/** Open telemetry under the daemon's writer lease; a missing timeline does not block daemon startup. */
export function openRuntimeTimeline(directory: string): RuntimeTimeline | undefined {
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(join(directory, "runtime.sqlite"), { timeout: 0 });
		return new RuntimeTimeline(db);
	} catch {
		db?.close();
		process.stderr.write("Nest could not open runtime telemetry. Recording is disabled for this run.\n");
	}
}
