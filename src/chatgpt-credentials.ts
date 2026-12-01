// Store one ChatGPT subscription credential inside the exclusively owned Nest installation.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type {
	AuthOperationOptions,
	Credential,
	CredentialStore,
	OAuthCredential,
} from "@earendil-works/pi-ai";

export const chatGPTProviderId = "openai";

type StoredAuth = { device: string; credential?: OAuthCredential };

/** Serialize provider refreshes and atomically replace the private credential file. */
export class ChatGPTCredentials implements CredentialStore {
	readonly #path: string;
	#state: StoredAuth;
	#updates: Promise<unknown> = Promise.resolve();

	private constructor(path: string, state: StoredAuth) {
		this.#path = path;
		this.#state = state;
	}

	/** Read Nest's credential only. The caller must hold the installation's writer lease. */
	static async open(directory: string): Promise<ChatGPTCredentials> {
		const path = join(directory, "chatgpt-auth.json");
		return new ChatGPTCredentials(path, (await load(path)) ?? { device: randomUUID() });
	}

	/** Persist the installation identity even if the first login is cancelled. */
	async prepareLogin(): Promise<string> {
		if (!this.#state.credential) {
			await this.#save(this.#state);
		}
		return this.#state.device;
	}

	async read(providerId: string, options?: AuthOperationOptions) {
		options?.signal?.throwIfAborted();
		return providerId === chatGPTProviderId ? this.#state.credential : undefined;
	}

	async list(options?: AuthOperationOptions) {
		options?.signal?.throwIfAborted();
		return this.#state.credential ? [{ providerId: chatGPTProviderId, type: "oauth" as const }] : [];
	}

	modify(
		providerId: string,
		update: (current: Credential | undefined) => Promise<Credential | undefined>,
		options?: AuthOperationOptions,
	): Promise<Credential | undefined> {
		return this.#serialize(async () => {
			options?.signal?.throwIfAborted();
			if (providerId !== chatGPTProviderId) {
				throw new Error("Nest's ChatGPT store accepts only subscription credentials");
			}
			const current = this.#state.credential;
			const next = await update(current);
			if (next === undefined) {
				return current;
			}
			const credential = parseCredential(next);
			if (!credential) {
				throw new Error("Invalid ChatGPT subscription credential");
			}
			// A refresh may have rotated the token; persist it even if the request is now cancelled.
			await this.#save({ device: this.#state.device, credential });
			return credential;
		});
	}

	delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
		return this.#serialize(async () => {
			options?.signal?.throwIfAborted();
			if (providerId === chatGPTProviderId && this.#state.credential) {
				await this.#save({ device: this.#state.device });
			}
		});
	}

	#serialize<T>(run: () => Promise<T>): Promise<T> {
		const operation = this.#updates.then(run);
		this.#updates = operation.catch(() => undefined);
		return operation;
	}

	async #save(next: StoredAuth): Promise<void> {
		const temporary = `${this.#path}.${randomUUID()}.tmp`;
		const file = await open(temporary, "wx", 0o600);
		try {
			try {
				await file.writeFile(JSON.stringify(next));
				await file.sync();
			} finally {
				await file.close();
			}
			await rename(temporary, this.#path);
			this.#state = next;
		} finally {
			await rm(temporary, { force: true });
		}
	}
}

async function load(path: string): Promise<StoredAuth | undefined> {
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
		(error: unknown) => {
			if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") {
				throw new Error("Cannot open Nest's ChatGPT credential file");
			}
		},
	);
	if (!file) {
		return undefined;
	}
	try {
		const info = await file.stat();
		if (
			!info.isFile() ||
			info.uid !== process.getuid?.() ||
			(info.mode & 0o077) !== 0 ||
			info.size > 64 * 1024
		) {
			throw new Error("Nest's ChatGPT credential file must be private and owned by the current user");
		}
		let raw: unknown;
		try {
			raw = JSON.parse(await file.readFile("utf8"));
		} catch {
			throw new Error("Invalid Nest ChatGPT credential file");
		}
		if (
			!raw ||
			typeof raw !== "object" ||
			!("device" in raw) ||
			typeof raw.device !== "string" ||
			!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(raw.device)
		) {
			throw new Error("Invalid Nest ChatGPT installation ID");
		}
		if (!("credential" in raw)) {
			return { device: raw.device };
		}
		const credential = parseCredential(raw.credential);
		if (!credential) {
			throw new Error("Invalid Nest ChatGPT credential file");
		}
		return { device: raw.device, credential };
	} finally {
		await file.close();
	}
}

function parseCredential(value: unknown): OAuthCredential | undefined {
	if (
		!value ||
		typeof value !== "object" ||
		!("type" in value) ||
		value.type !== "oauth" ||
		!("access" in value) ||
		typeof value.access !== "string" ||
		!value.access ||
		!("refresh" in value) ||
		typeof value.refresh !== "string" ||
		!value.refresh ||
		!("expires" in value) ||
		typeof value.expires !== "number" ||
		!Number.isFinite(value.expires) ||
		!("clientId" in value) ||
		typeof value.clientId !== "string" ||
		!value.clientId ||
		!("scopes" in value) ||
		!Array.isArray(value.scopes) ||
		!value.scopes.every((scope: unknown) => typeof scope === "string") ||
		!value.scopes.includes("chatgpt.tokens.use.direct")
	) {
		return undefined;
	}
	return {
		type: "oauth",
		access: value.access,
		refresh: value.refresh,
		expires: value.expires,
		clientId: value.clientId,
		scopes: value.scopes,
	};
}
