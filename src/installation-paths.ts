// Resolve the operator CLI's XDG locations without changing embedded caller defaults.
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/** Relative XDG variables are invalid; fall back to the standard home directories. */
export function installationPaths(stateOverride?: string) {
	const state = resolve(xdgHome(process.env.XDG_STATE_HOME, ".local/state"), "nest");
	const directory = stateOverride === undefined ? state : resolve(stateOverride);
	return {
		state: directory,
		data: directory === state ? join(xdgHome(process.env.XDG_DATA_HOME, ".local/share"), "nest") : directory,
		config: join(xdgHome(process.env.XDG_CONFIG_HOME, ".config"), "nest", "config.json"),
	};
}

function xdgHome(value: string | undefined, fallback: string): string {
	return value && isAbsolute(value) ? value : join(homedir(), fallback);
}
