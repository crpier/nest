// Run untrusted SQL in a short-lived process that receives bounded records, never a database path.
import { readFileSync } from "node:fs";
import { constants, DatabaseSync } from "node:sqlite";

const { sql, records, runtimeRows, ...slice } = JSON.parse(readFileSync(0, "utf8"));
const db = new DatabaseSync(":memory:", { allowExtension: false });
const scalarFunctions = new Set(
	"abs avg cast char coalesce count dense_rank first_value format glob group_concat hex ifnull iif instr lag last_value lead length like lower ltrim max min nth_value nullif printf rank replace round row_number rtrim substr substring sum total trim typeof unicode unixepoch upper json json_array json_array_length json_error_position json_extract json_group_array json_group_object json_object json_quote json_type json_valid -> ->>".split(
		" ",
	),
);
try {
	db.exec(`
		PRAGMA hard_heap_limit = 33554432;
		PRAGMA temp_store = MEMORY;
		PRAGMA trusted_schema = OFF;
		CREATE TABLE entries(id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, kind TEXT NOT NULL, record TEXT NOT NULL) STRICT;
		CREATE TABLE runtime_events (
			id INTEGER PRIMARY KEY, kind TEXT NOT NULL, at_ms INTEGER NOT NULL,
			daemon_id TEXT NOT NULL, durable_seq INTEGER, conversation_id INTEGER,
			submission_id INTEGER, held_ref TEXT, entry_id INTEGER, outcome TEXT,
			attempt INTEGER, retry_at_ms INTEGER, previous_daemon_id TEXT
		) STRICT;
	`);
	const insert = db.prepare("INSERT INTO entries VALUES (?, ?, ?, ?)");
	for (const record of records) {
		const { id, conversationId, kind } = JSON.parse(record);
		insert.run(id, conversationId, kind, record);
	}
	const insertEvent = db.prepare(`INSERT INTO runtime_events
		VALUES (:id, :kind, :at_ms, :daemon_id, :durable_seq, :conversation_id,
			:submission_id, :held_ref, :entry_id, :outcome, :attempt, :retry_at_ms, :previous_daemon_id)`);
	for (const row of runtimeRows) {
		insertEvent.run(row);
	}
	db.exec("PRAGMA query_only = ON");
	// Connect these built-in virtual tables before denying all schema operations.
	db.prepare("SELECT * FROM json_each('[]'), json_tree('[]')").get();
	db.setAuthorizer((action, table, argument, database) => {
		if (
			action === constants.SQLITE_SELECT ||
			action === constants.SQLITE_RECURSIVE ||
			(action === constants.SQLITE_READ &&
				(table === "entries" ||
					table === "runtime_events" ||
					table === "sqlite_master" ||
					table === "json_each" ||
					table === "json_tree") &&
				(database === "main" || database === null)) ||
			(action === constants.SQLITE_FUNCTION && scalarFunctions.has(argument))
		) {
			return constants.SQLITE_OK;
		}
		return constants.SQLITE_DENY;
	});
	const statement = db.prepare(sql);
	if (sql.slice(statement.sourceSQL.length).trim()) {
		throw new Error("Expected a single SQL statement");
	}
	const rows = [];
	let bytes = 0;
	let truncated = false;
	for (const row of statement.iterate()) {
		const encoded = JSON.stringify(row);
		bytes += Buffer.byteLength(encoded) + 1;
		if (rows.length === 100 || bytes > 32 * 1024) {
			truncated = true;
			break;
		}
		rows.push(encoded);
	}
	process.stdout.write(
		`{${JSON.stringify({ ...slice, truncated }).slice(1, -1)},"rows":[${rows.join(",")}]}`,
	);
} catch (error) {
	process.exitCode = 2;
	if (typeof db.setAuthorizer !== "function") {
		process.stdout.write(JSON.stringify({ error: "Nest Inspect requires Node 24.10 or newer." }));
	} else {
		process.stdout.write(JSON.stringify({ error: String(error.message).slice(0, 500) }));
	}
} finally {
	db.close();
}
