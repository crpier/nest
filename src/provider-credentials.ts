// Keep provider subscription credentials private to one leased Nest installation.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { CredentialStore, OAuthCredential } from "@earendil-works/pi-ai";
import { arr, compile, lit, num, obj, opt, str } from "@earendil-works/pi-schema";

const shared = { type: lit("oauth"), refresh: str({ minLength: 1 }), expires: num() };
export const copilotEnterpriseDomain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ghe\.com$/u;
const tokens = {
	anthropic: compile(obj({ ...shared, access: str({ pattern: "sk-ant-oat" }) })),
	"github-copilot": compile(
		obj({
			...shared,
			access: str({ minLength: 1 }),
			enterpriseUrl: opt(str({ pattern: copilotEnterpriseDomain.source })),
			availableModelIds: arr(str({ minLength: 1 })),
		}),
	),
};

/** Serialize refreshes and replace the file atomically. The caller holds the writer lease. */
export async function openProviderCredentials(
	directory: string,
	providerId: keyof typeof tokens,
): Promise<CredentialStore> {
	const token = tokens[providerId];
	const path = join(directory, `${providerId}-auth.json`);
	let current = await load(path, token.check);
	let updates: Promise<unknown> = Promise.resolve();
	return {
		async read(provider, options) {
			options?.signal?.throwIfAborted();
			return provider === providerId ? current : undefined;
		},
		async list(options) {
			options?.signal?.throwIfAborted();
			return current ? [{ providerId, type: "oauth" }] : [];
		},
		modify(provider, update, options) {
			return serialize(async () => {
				options?.signal?.throwIfAborted();
				if (provider !== providerId) {
					throw new Error("Nest's provider store accepts only its own OAuth credentials");
				}
				const next = await update(current);
				if (!next) {
					return current;
				}
				if (!token.check(next)) {
					throw new Error("Invalid provider subscription credential");
				}
				const temporary = `${path}.${randomUUID()}.tmp`;
				const file = await open(temporary, "wx", 0o600);
				try {
					try {
						await file.writeFile(JSON.stringify(next));
						await file.sync();
					} finally {
						await file.close();
					}
					// A refresh may have rotated the credential even if the request was stopped.
					await rename(temporary, path);
					current = next;
				} finally {
					await rm(temporary, { force: true });
				}
				return current;
			});
		},
		delete(provider, options) {
			return serialize(async () => {
				options?.signal?.throwIfAborted();
				if (provider === providerId) {
					await rm(path, { force: true });
					current = undefined;
				}
			});
		},
	};

	function serialize<T>(run: () => Promise<T>) {
		const operation = updates.then(run);
		updates = operation.catch(() => undefined);
		return operation;
	}
}

async function load(path: string, check: (value: unknown) => value is OAuthCredential) {
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
		(error: unknown) => {
			if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") {
				throw new Error("Cannot open Nest's provider credential file");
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
			throw new Error("Nest's provider credential file must be private and owned by the current user");
		}
		let value: unknown;
		try {
			value = JSON.parse(await file.readFile("utf8"));
		} catch {
			throw new Error("Invalid Nest provider credential file");
		}
		if (!check(value)) {
			throw new Error("Invalid Nest provider credential file");
		}
		return value;
	} finally {
		await file.close();
	}
}
