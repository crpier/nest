import { readFile, realpath } from "node:fs/promises";
import { arr, compile, obj, str } from "@earendil-works/pi-schema";
import { basename, dirname, isAbsolute, join } from "node:path";
import { defineConfig } from "vite";
import type { Plugin } from "vite";
import solid from "vite-plugin-solid";
import { attachBrowser } from "./bridge.ts";

const host = "127.0.0.1";
const port = 4317;
const machineConfig = compile(
	arr(
		obj({
			id: str({ pattern: "^[a-z0-9][a-z0-9-]{0,31}$" }),
			label: str({ pattern: String.raw`\S`, maxLength: 80 }),
			socket: str(),
		}),
		{ maxItems: 12 },
	),
);

async function readMachines(file: string | undefined) {
	if (!file) {
		return [];
	}
	const config: unknown = JSON.parse(await readFile(file, "utf8"));
	if (!machineConfig.check(config)) {
		throw new Error(
			"NEST_WEB_MACHINES must name a JSON file containing machine id, label, and socket entries",
		);
	}
	const ids = new Set(["local"]);
	for (const machine of config) {
		if (ids.has(machine.id) || !isAbsolute(machine.socket)) {
			throw new Error("Machine IDs must be unique and socket paths absolute");
		}
		ids.add(machine.id);
	}
	return config;
}

const localOnly: Plugin = {
	name: "nest-local-origin",
	async configureServer(server) {
		const socket = process.env.NEST_WEB_SOCKET;
		if (!socket || !isAbsolute(socket)) {
			throw new Error("Set NEST_WEB_SOCKET to the absolute path of a running Nest daemon's socket.");
		}
		const dir = await realpath(dirname(socket));
		const socketPath = join(dir, basename(socket));
		server.middlewares.use(attachBrowser(socketPath, await readMachines(process.env.NEST_WEB_MACHINES)));
	},
};

export default defineConfig({
	plugins: [localOnly, solid()],
	server: { host, port, strictPort: true, cors: false, fs: { allow: [import.meta.dirname] } },
});
