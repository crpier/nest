// Validate project checkout policy at the private socket boundary.
import { compile, lit, nullable, obj, opt, str, union } from "@earendil-works/pi-schema";

const name = str({ minLength: 1, maxLength: 255, pattern: String.raw`^\S+$` });
const namedBase = union([
	obj({ kind: lit("local"), branch: name }),
	obj({ kind: lit("remote"), remote: name, branch: name }),
]);

/** Create a session with an optional one-off base, without changing the project's defaults. */
export const projectCreationInput = compile(obj({ base: opt(namedBase) }));

/** Check the pinned base returned from provisioning. */
export const pinnedBaseView = union([
	obj({ reason: lit("local-only"), commit: str() }),
	obj({ reason: lit("explicit-local"), commit: str(), ref: str() }),
	obj({
		reason: union([lit("remote-default"), lit("explicit-remote")]),
		commit: str(),
		remote: str(),
		ref: str(),
	}),
]);

/** Check a write to the project's default base; null restores automatic discovery. */
export const worktreeBaseWrite = compile(obj({ base: nullable(namedBase) }));

/** Check the effective policy returned to a client. */
export const checkoutPolicyView = compile(
	obj({ mode: union([lit("shared"), lit("worktree")]), base: nullable(namedBase) }),
);
