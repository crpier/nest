// Store each MCP OAuth account in its private, exclusively leased Nest installation.
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { compile, int, obj, opt, str } from "@earendil-works/pi-schema";
import type { Static } from "@earendil-works/pi-schema";

const accountSchema = obj({
	resource: str(),
	issuer: str(),
	configuredClientId: opt(str()),
	scope: opt(str()),
	clientId: str({ minLength: 1 }),
	tokenEndpoint: str(),
	accessToken: str({ minLength: 1, maxLength: 32_768, pattern: "^[A-Za-z0-9._~+/-]+=*$" }),
	refreshToken: opt(str({ minLength: 1, maxLength: 32_768 })),
	expiresAt: opt(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
});

export type McpOAuthAccount = Static<typeof accountSchema>;
const accounts = compile(accountSchema);
const limit = 128 * 1024;

/** Read and atomically replace one account. The caller holds Nest's writer lease. */
export function mcpOAuthStore(directory: string, name: string) {
	const path = join(directory, `mcp-${name}-oauth.json`);
	return {
		async read() {
			const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
				(error: unknown) => {
					if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
						throw new Error("Cannot open Nest's MCP OAuth account");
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
					info.size > limit
				) {
					throw new Error("Nest's MCP OAuth account must be private and owned by the current user");
				}
				const raw: unknown = JSON.parse(await file.readFile("utf8"));
				if (!accounts.check(raw)) {
					throw new Error("Invalid Nest MCP OAuth account");
				}
				return raw;
			} finally {
				await file.close();
			}
		},
		async save(account: McpOAuthAccount) {
			const text = JSON.stringify(account);
			if (!accounts.check(account) || Buffer.byteLength(text) > limit) {
				throw new Error("Invalid Nest MCP OAuth account");
			}
			const temporary = `${path}.${randomUUID()}.tmp`;
			const file = await open(temporary, "wx", 0o600);
			try {
				try {
					await file.writeFile(text);
					await file.sync();
				} finally {
					await file.close();
				}
				await rename(temporary, path);
			} finally {
				await rm(temporary, { force: true });
			}
		},
		forget: () => rm(path, { force: true }),
	};
}
