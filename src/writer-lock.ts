// Protect a state directory with an OS-released SQLite lock, separate from Durable's database.
import { lstat, mkdir, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Open a private installation directory and take the same writer lease in either host mode. */
export async function claimInstallation(path: string) {
	const directory = resolve(path);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const info = await lstat(directory);
	if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
		throw new Error("Nest state must be a private directory owned by the current user");
	}
	return { directory, writer: claimWriter(directory) };
}

/** Claim exclusive writer ownership until the returned lease is closed or the process exits. */
export function claimWriter(directory: string, file = "writer.sqlite"): DatabaseSync {
	const lock = new DatabaseSync(join(directory, file), { timeout: 0 });
	try {
		// No app data goes here. Durable can still write because it uses a different file.
		lock.exec("BEGIN EXCLUSIVE");
		return lock;
	} catch (error) {
		lock.close();
		if (error && typeof error === "object" && "errcode" in error && error.errcode === 5) {
			throw Object.assign(new Error("Nest already has a writer", { cause: error }), { code: "EADDRINUSE" });
		}
		throw error;
	}
}

/** Probe an existing lease with a shared read, so concurrent readers cannot resemble a writer. */
export function isWriterActive(directory: string, file: string): boolean {
	const probe = new DatabaseSync(join(directory, file), { readOnly: true, timeout: 0 });
	try {
		probe.prepare("SELECT count(*) FROM sqlite_schema").get();
		return false;
	} catch (error) {
		if (error && typeof error === "object" && "errcode" in error && error.errcode === 5) {
			return true;
		}
		throw error;
	} finally {
		probe.close();
	}
}

/** Under the writer lease, remove only a socket that no longer has a listener. */
export async function removeStaleSocket(path: string): Promise<void> {
	const info = await lstat(path).catch((error: unknown) => {
		if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") {
			throw error;
		}
	});
	if (!info) {
		return;
	}
	if (!info.isSocket()) {
		throw new Error("Nest socket path is occupied by a non-socket file");
	}
	const state = await new Promise<"live" | "stale" | "missing">((done, fail) => {
		const connection = createConnection(path);
		connection.once("connect", () => {
			connection.destroy();
			done("live");
		});
		connection.once("error", (error: NodeJS.ErrnoException) => {
			if (error.code === "ECONNREFUSED") {
				done("stale");
			} else if (error.code === "ENOENT") {
				done("missing");
			} else {
				fail(error);
			}
		});
	});
	if (state === "live") {
		throw Object.assign(new Error("Nest socket already has a listener"), { code: "EADDRINUSE" });
	}
	if (state === "stale") {
		await unlink(path);
	}
}
