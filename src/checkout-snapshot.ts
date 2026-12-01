// Sample bounded Git checkout path metadata without reading file contents.
import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { gitInCheckout, resolveCheckout } from "./project.ts";

import type { CheckoutLocation } from "./project.ts";

export type CheckoutSnapshot =
	| { status: "sampled"; files: Record<string, string> }
	| { status: "unavailable"; reason: "checkout-unavailable" | "too-many-files" | "sample-failed" };
export type ChangedFile = { path: string; change: "added" | "modified" | "removed" };

const maximumFiles = 10_000;
const parallelStats = 32;

/** Sample tracked and non-ignored untracked paths in the expected Git checkout. */
export async function sampleCheckout(
	location: CheckoutLocation,
	context: Context,
): Promise<CheckoutSnapshot> {
	const { checkout, project } = location;
	const actual = await resolveCheckout(checkout).catch(() => undefined);
	context.abortSignal?.throwIfAborted();
	if (actual?.checkout !== checkout || actual.project !== project) {
		return { status: "unavailable", reason: "checkout-unavailable" };
	}
	try {
		const listing = await gitInCheckout(
			checkout,
			["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
			context.abortSignal,
		);
		const paths = [...new Set(listing.split("\0").filter(Boolean))];
		if (paths.length > maximumFiles) {
			return { status: "unavailable", reason: "too-many-files" };
		}
		const files: Record<string, string> = {};
		const directories = new Map<string, Promise<boolean>>();
		function directoryIsPresent(path: string): Promise<boolean> {
			if (path === ".") {
				return Promise.resolve(true);
			}
			const known = directories.get(path);
			if (known) {
				return known;
			}
			const present = directoryIsPresent(dirname(path)).then(
				async (parent) => parent && !!(await metadata(join(checkout, path)))?.isDirectory(),
			);
			directories.set(path, present);
			return present;
		}
		for (let start = 0; start < paths.length; start += parallelStats) {
			context.abortSignal?.throwIfAborted();
			await Promise.all(
				paths.slice(start, start + parallelStats).map(async (path) => {
					if (!(await directoryIsPresent(dirname(path)))) {
						return;
					}
					const stat = await metadata(join(checkout, path));
					if (stat) {
						files[`path:${path}`] = `${stat.mode}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
					}
				}),
			);
		}
		return { status: "sampled", files };
	} catch {
		context.abortSignal?.throwIfAborted();
		return { status: "unavailable", reason: "sample-failed" };
	}
}

/** Compare two samples symmetrically and sort by checkout-relative path. */
export function compareCheckout(
	before: Record<string, string>,
	after: Record<string, string>,
): Array<ChangedFile> {
	const changes: Array<ChangedFile> = [];
	for (const key of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
		if (before[key] === after[key]) {
			continue;
		}
		changes.push({
			path: key.slice("path:".length),
			change: before[key] === undefined ? "added" : after[key] === undefined ? "removed" : "modified",
		});
	}
	return changes;
}

async function metadata(path: string) {
	try {
		return await lstat(path, { bigint: true });
	} catch (error) {
		if (
			error &&
			typeof error === "object" &&
			"code" in error &&
			(error.code === "ENOENT" || error.code === "ENOTDIR")
		) {
			return undefined;
		}
		throw error;
	}
}
