// Exercise the private daemon socket without starting the daemon or loading a provider.
import { request } from "node:http";
import type { IncomingMessage } from "node:http";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { arr, compile, int, lit, nullable, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
import { installationPaths } from "./installation-paths.ts";
import { checkoutPolicyView, pinnedBaseView, worktreeBaseWrite } from "./project-policy-wire.ts";
import type { NamedBase } from "./worktree-base.ts";

const usage = `Usage: node src/test-client.ts [--state <dir>] [--chat <id>] <command>

  send [--skill <name>] <request-id> <text>
                           Submit a follow-up and print its receipt (repeat --skill to load more)
  watch                     Stream current progress as newline-delimited JSON
  view [after-entry]        Read the recent transcript or catch up after an entry
  history [before-entry]    Read a page of older entries
  prompt <request-id>       Recover a prompt's receipt and state on the selected conversation
  submission <receipt>     Check whether a prompt finished
  stop                     Stop the selected conversation
  /loop <10s|5m|1h|1d> <instruction>
                           Start or replace the selected branch's loop
  /loop status|stop        Inspect or stop that loop
  /goal [objective]        Inspect or set this branch's goal (--max-turns 1..100)
  /goal pause|resume|clear Control that goal
  /model [<request-id> <provider> <model-id>]
                           Read the current model or queue an exact switch
  model-switch-status <request-id>
                           Recover the switch status
  /compact <request-id>    Compact after other branch work
  /compact-here <request-id>
                           Compact at this position among follow-ups
  compaction-status <request-id> | compact-here-status <request-id>
                           Recover the selected compaction status
  /auto-name <request-id>  Generate or refresh a session title
  auto-name-status [request-id]
                           Recover the selected or latest naming request
  tree                     Read the selected conversation's session tree
  fork <request-id> <start|tip|entry-id>
                           Fork now or queue a busy-tip fork
  fork-status <request-id>  Check a fork receipt on its source conversation
  cancel-fork <request-id>  Cancel a queued fork
  project list <checkout>  List the project's sessions
  project new <checkout> <request-id>
                           Create a session or recover the same creation on retry
  project policy <checkout>
                           Show the project's checkout policy
  project enable-worktrees <checkout>
                           Require new worktrees for new sessions in an idle project
  project base <checkout> <auto|local BRANCH|remote REMOTE BRANCH>
                           Set the default base for future worktrees

Omit --chat for the root conversation. This client never starts the daemon.
`;
const wireObject = { open: true } as const;
const stopSchema = compile(obj({ status: lit("stopped") }, wireObject));
const goalSchema = compile(obj({ revision: int(), status: str() }, wireObject));
const modelSchema = compile(obj({ model: nullable(obj({ provider: str(), modelId: str() })) }));
const commandSchema = compile(obj({ status: str() }, wireObject));
const loopSchema = compile(
	obj(
		{
			revision: int(),
			status: str(),
			instruction: opt(str()),
			intervalMs: opt(int()),
			nextAt: opt(int()),
			expiresAt: opt(int()),
			reason: opt(str()),
		},
		wireObject,
	),
);
const receiptSchema = compile(obj({ id: union([int(), str()]) }, wireObject));
const pageSchema = compile(
	obj(
		{
			entries: arr(obj({ id: int(), kind: str(), model: opt(arr(unknown())) }, wireObject)),
			before: opt(nullable(int())),
		},
		wireObject,
	),
);
const messageSchema = compile(obj({ role: str(), content: union([str(), arr(unknown())]) }, wireObject));
const blockSchema = compile(obj({ type: str(), text: str() }, wireObject));
const promptSchema = compile(
	obj({
		id: union([int(), str()]),
		state: union([
			lit("queued"),
			lit("running"),
			lit("answered"),
			lit("stopped"),
			lit("failed"),
			lit("not-run"),
		]),
		submissionId: opt(int()),
		entry: opt(int()),
		answer: opt(int()),
		turn: opt(int()),
		reason: opt(str()),
		holder: opt(int()),
		switchRequestId: opt(str()),
		text: opt(str()),
	}),
);
const submissionSchema = compile(
	obj({ status: str(), entry: opt(int()), answer: opt(int()), reason: opt(str()) }, wireObject),
);

const projectsSchema = compile(obj({ chats: arr(obj({ id: int(), checkout: str(), title: opt(str()) })) }));
const createdSchema = compile(obj({ id: int(), checkout: str(), base: opt(pinnedBaseView) }));
const enabledSchema = compile(obj({ mode: lit("worktree") }));
const savedSchema = compile(obj({ status: lit("saved") }));
const treeSchema = compile(
	obj({
		root: int(),
		start: int(),
		title: opt(str()),
		branches: arr(obj({ id: int(), parent: int(), at: int() })),
		delegates: opt(arr(obj({ id: int(), spawner: int(), at: int() }))),
	}),
);
const forkSchema = compile(
	union([
		obj({ status: lit("queued") }, wireObject),
		obj({ status: lit("forked"), branch: int(), at: int() }),
		obj({ status: lit("cancelled"), reason: union([lit("requested"), lit("turn-did-not-complete")]) }),
	]),
);
const refusedSchema = compile(
	union([
		obj({ code: union([lit("invalid_skill_selection"), lit("model_unavailable")]), error: str() }),
		obj({
			code: lit("fork_boundary"),
			reason: union([
				lit("not-visible"),
				lit("incomplete-turn"),
				lit("missing-start"),
				lit("unrecorded-turn"),
				lit("incomplete-tip"),
			]),
		}),
	]),
);
const conflictSchema = compile(
	obj(
		{ code: opt(str()), session: opt(int()), holder: opt(int()), error: opt(str()), requestId: opt(str()) },
		wireObject,
	),
);

type ProjectAction =
	| { action: "list" | "policy" | "enable-worktrees" }
	| { action: "new"; requestId: string }
	| { action: "base"; base: NamedBase | null };

type Command =
	| { kind: "send"; requestId: string; text: string; loadSkills?: Array<string> }
	| { kind: "watch" | "stop" | "tree" | "model" }
	| {
			kind: "branch-command";
			route: "compaction" | "compact-here" | "switch-model";
			requestId: string;
			body?: string;
	  }
	| { kind: "auto-name"; requestId: string; body: "" }
	| { kind: "auto-name"; requestId?: string; body?: undefined }
	| { kind: "goal"; action: "status" | "pause" | "resume" | "clear" }
	| { kind: "goal"; action: "set"; objective: string; maxTurns?: number }
	| { kind: "loop"; action: "status" | "stop" }
	| { kind: "loop"; action: "set"; intervalMs: number; instruction: string }
	| { kind: "fork"; requestId: string; point: string }
	| { kind: "fork-status" | "cancel-fork"; requestId: string }
	| { kind: "page"; route: string; query: string }
	| { kind: "submission"; id: string }
	| { kind: "prompt"; requestId: string }
	| ({ kind: "project"; checkout: string } & ProjectAction);

async function main(args: Array<string>): Promise<void> {
	if (args.length === 1 && args[0] === "--help") {
		process.stdout.write(usage);
		return;
	}
	const invocation = parseCommand(args);
	if (!invocation) {
		process.stderr.write(usage);
		process.exitCode = 2;
		return;
	}
	const { command, chat, state } = invocation;
	const socket = join(installationPaths(state).state, "nest.sock");
	const prefix = chat === undefined ? "" : `/chats/${chat}`;
	try {
		await runCommand(command, prefix, socket);
	} catch (error) {
		// Print only client errors from known response shapes, never raw daemon responses.
		const message = error instanceof ClientError ? error.message : "Nest test client failed.";
		process.stderr.write(`${message}\n`);
		process.exitCode = 1;
	}
}

function parseCommand(args: Array<string>): { command: Command; state?: string; chat?: string } | undefined {
	try {
		const { values, positionals } = parseArgs({
			args,
			allowPositionals: true,
			options: {
				state: { type: "string" },
				chat: { type: "string" },
				skill: { type: "string", multiple: true },
				"max-turns": { type: "string" },
			},
		});
		if (
			(values.state !== undefined && !values.state.trim()) ||
			(values.chat !== undefined && !position(values.chat))
		) {
			return undefined;
		}
		const command = parseAction(positionals);
		if (command?.kind === "project" && values.chat !== undefined) {
			return undefined;
		}
		if (values.skill !== undefined) {
			if (command?.kind !== "send") {
				return undefined;
			}
			command.loadSkills = values.skill;
		}
		const maximum = values["max-turns"];
		if (maximum !== undefined) {
			const maxTurns = Number(maximum);
			if (
				command?.kind !== "goal" ||
				command.action !== "set" ||
				!/^\d+$/.test(maximum) ||
				maxTurns < 1 ||
				maxTurns > 100
			) {
				return undefined;
			}
			command.maxTurns = maxTurns;
		}
		return command && { command, state: values.state, chat: values.chat };
	} catch {
		return undefined;
	}
}

function parseAction([name, first, second, ...rest]: Array<string>): Command | undefined {
	if (second === undefined && (first === undefined || (first.trim() && first.length <= 128))) {
		if (name === "/auto-name" && first && !first.startsWith("nest.")) {
			return { kind: "auto-name", requestId: first, body: "" };
		}
		if (name === "auto-name-status") {
			return { kind: "auto-name", requestId: first };
		}
	}
	if (name === "/model") {
		if (first === undefined) {
			return { kind: "model" };
		}
		if (first && second && rest.length === 1 && rest[0]) {
			return {
				kind: "branch-command",
				route: "switch-model",
				requestId: first,
				body: JSON.stringify({ provider: second, modelId: rest[0] }),
			};
		}
		return undefined;
	}
	if (first && second === undefined) {
		switch (name) {
			case "/compact":
				return { kind: "branch-command", route: "compaction", requestId: first, body: "" };
			case "/compact-here":
				return { kind: "branch-command", route: "compact-here", requestId: first, body: "" };
			case "compaction-status":
				return { kind: "branch-command", route: "compaction", requestId: first };
			case "compact-here-status":
				return { kind: "branch-command", route: "compact-here", requestId: first };
			case "model-switch-status":
				return { kind: "branch-command", route: "switch-model", requestId: first };
		}
	}
	if (name === "/goal") {
		if (first === undefined || (first === "status" && second === undefined)) {
			return { kind: "goal", action: "status" };
		}
		if (second === undefined && (first === "pause" || first === "resume" || first === "clear")) {
			return { kind: "goal", action: first };
		}
		return {
			kind: "goal",
			action: "set",
			objective: [first, second, ...rest].filter((part) => part !== undefined).join(" "),
		};
	}
	if (name === "/loop" || name === "loop") {
		if ((first === "status" || first === "stop") && second === undefined) {
			return { kind: "loop", action: first };
		}
		const duration = first?.match(/^(\d+)([smhd])$/);
		const instruction = [second, ...rest].join(" ").trim();
		if (duration && instruction) {
			const unit = duration[2];
			const intervalMs =
				Number(duration[1]) *
				(unit === "s" ? 1000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000);
			if (intervalMs >= 10_000 && intervalMs <= 86_400_000) {
				return { kind: "loop", action: "set", intervalMs, instruction };
			}
		}
		return undefined;
	}
	if (name === "project" && second?.trim()) {
		const checkout = resolve(second);
		if (first === "base") {
			const [kind, name, ref] = rest;
			const change = {
				base:
					kind === "auto" && rest.length === 1
						? null
						: kind === "local" && rest.length === 2
							? { kind, branch: name }
							: kind === "remote" && rest.length === 3
								? { kind, remote: name, branch: ref }
								: undefined,
			};
			return worktreeBaseWrite.check(change)
				? { kind: "project", checkout, action: "base", base: change.base }
				: undefined;
		}
		if (first === "new" && rest.length === 1 && rest[0].trim() && rest[0].length <= 128) {
			return { kind: "project", checkout, action: first, requestId: rest[0] };
		}
		if (rest.length === 0 && (first === "list" || first === "policy" || first === "enable-worktrees")) {
			return { kind: "project", checkout, action: first };
		}
	}
	if (rest.length) {
		return undefined;
	}
	if (first?.trim() && first.length <= 128) {
		if (name === "prompt" && second === undefined) {
			return { kind: "prompt", requestId: first };
		}
		if (name === "send" && second?.trim()) {
			return { kind: "send", requestId: first, text: second };
		}
		if (
			name === "fork" &&
			second !== undefined &&
			(second === "start" || second === "tip" || position(second))
		) {
			return { kind: "fork", requestId: first, point: second };
		}
		if ((name === "fork-status" || name === "cancel-fork") && second === undefined) {
			return { kind: name, requestId: first };
		}
	}
	if (second !== undefined) {
		return undefined;
	}
	if ((name === "watch" || name === "stop" || name === "tree") && first === undefined) {
		return { kind: name };
	}
	if ((name === "view" || name === "history") && (first === undefined || position(first))) {
		const cursor = name === "view" ? "after" : "before";
		return { kind: "page", route: name, query: first === undefined ? "" : `?${cursor}=${first}` };
	}
	if (name === "submission" && first && (position(first) || /^held-\d+-[A-Za-z0-9_-]+$/.test(first))) {
		return { kind: "submission", id: first };
	}
	return undefined;
}

async function runCommand(command: Command, prefix: string, socket: string): Promise<void> {
	switch (command.kind) {
		case "send": {
			const payload = JSON.stringify({
				requestId: command.requestId,
				text: command.text,
				loadSkills: command.loadSkills,
			});
			const receipt = await readJson(await exchange(socket, `${prefix}/input`, payload), receiptSchema.check);
			process.stdout.write(`${receipt.id}\n`);
			break;
		}
		case "stop": {
			await readJson(await exchange(socket, `${prefix}/stop`, ""), stopSchema.check);
			process.stdout.write("stopped\n");
			break;
		}
		case "model": {
			printJson(await readJson(await exchange(socket, `${prefix}/model`), modelSchema.check));
			break;
		}
		case "branch-command": {
			const route = `${prefix}/${command.route}?${new URLSearchParams({ requestId: command.requestId })}`;
			printJson(await readJson(await exchange(socket, route, command.body), commandSchema.check));
			break;
		}
		case "auto-name": {
			const query =
				command.requestId === undefined ? "" : `?${new URLSearchParams({ requestId: command.requestId })}`;
			printJson(
				await readJson(
					await exchange(socket, `${prefix}/auto-name${query}`, command.body),
					commandSchema.check,
				),
			);
			break;
		}
		case "goal": {
			const route = `${prefix}/goal`;
			const current = await readJson(await exchange(socket, route), goalSchema.check);
			if (command.action === "status") {
				printJson(current);
				break;
			}
			const body = {
				action: command.action,
				revision: current.revision,
				objective: command.action === "set" ? command.objective : undefined,
				maxTurns: command.action === "set" ? command.maxTurns : undefined,
			};
			printJson(await readJson(await exchange(socket, route, JSON.stringify(body)), goalSchema.check));
			break;
		}
		case "loop": {
			const current = await readJson(await exchange(socket, `${prefix}/loop`), loopSchema.check);
			if (command.action === "status") {
				printJson(current);
				break;
			}
			const { revision } = current;
			const body =
				command.action === "set"
					? { revision, intervalMs: command.intervalMs, instruction: command.instruction }
					: { revision };
			const route = command.action === "set" ? "loop" : "stop-loop";
			printJson(
				await readJson(await exchange(socket, `${prefix}/${route}`, JSON.stringify(body)), loopSchema.check),
			);
			break;
		}
		case "watch": {
			const response = await exchange(socket, `${prefix}/watch`);
			if (response.headers["content-type"] !== "application/x-ndjson") {
				response.destroy();
				throw new ClientError("Invalid Nest progress stream.");
			}
			await pipeline(response, process.stdout, { end: false });
			break;
		}
		case "page": {
			const page = await readJson(
				await exchange(socket, `${prefix}/${command.route}${command.query}`),
				pageSchema.check,
			);
			printJson({
				entries: page.entries.map(({ id, kind, model }) => ({
					id,
					kind,
					messages: (model ?? []).flatMap(publicMessage),
				})),
				before: page.before ?? null,
			});
			break;
		}
		case "tree":
			printJson(await readJson(await exchange(socket, `${prefix}/tree`), treeSchema.check));
			break;
		case "fork":
		case "fork-status":
		case "cancel-fork": {
			const query = new URLSearchParams({ requestId: command.requestId });
			if (command.kind === "fork") {
				query.set("point", command.point);
			}
			const route = command.kind === "cancel-fork" ? "cancel-fork" : "fork";
			const response = await exchange(
				socket,
				`${prefix}/${route}?${query}`,
				command.kind === "fork-status" ? undefined : "",
			);
			const outcome = await readJson(response, forkSchema.check);
			printJson(outcome.status === "queued" ? { status: "queued" } : outcome);
			break;
		}
		case "project":
			await runProject(command, socket);
			break;
		case "prompt": {
			const query = new URLSearchParams({ requestId: command.requestId });
			const state = await readJson(await exchange(socket, `${prefix}/prompt?${query}`), promptSchema.check);
			printJson(state);
			break;
		}
		case "submission": {
			const result = await readJson(
				await exchange(socket, `/submissions/${command.id}`),
				submissionSchema.check,
			);
			const { status, entry, answer, reason } = result;
			printJson({ status, entry, answer, reason });
			break;
		}
	}
}

async function runProject(command: Extract<Command, { kind: "project" }>, socket: string): Promise<void> {
	const query = new URLSearchParams({ checkout: command.checkout });
	switch (command.action) {
		case "list":
			printJson(await readJson(await exchange(socket, `/project/chats?${query}`), projectsSchema.check));
			break;
		case "new":
			query.set("requestId", command.requestId);
			printJson(await readJson(await exchange(socket, `/project/chats?${query}`, ""), createdSchema.check));
			break;
		case "policy":
			printJson(await readJson(await exchange(socket, `/project/policy?${query}`), checkoutPolicyView.check));
			break;
		case "enable-worktrees":
			printJson(
				await readJson(await exchange(socket, `/project/enable-worktrees?${query}`, ""), enabledSchema.check),
			);
			break;
		case "base": {
			const payload = JSON.stringify({ base: command.base });
			printJson(
				await readJson(await exchange(socket, `/project/worktree-base?${query}`, payload), savedSchema.check),
			);
			break;
		}
	}
}

function publicMessage(value: unknown) {
	if (!messageSchema.check(value) || (value.role !== "user" && value.role !== "assistant")) {
		return [];
	}
	const { role, content } = value;
	const text =
		typeof content === "string"
			? content
			: content
					.flatMap((block) => (blockSchema.check(block) && block.type === "text" ? [block.text] : []))
					.join("");
	return text ? [{ role, text }] : [];
}

function position(value: string): boolean {
	const number = Number(value);
	return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(number) && number < Number.MAX_SAFE_INTEGER;
}

async function exchange(socketPath: string, path: string, body?: string): Promise<IncomingMessage> {
	const response = await new Promise<IncomingMessage>((done, fail) => {
		const client = request({
			socketPath,
			path,
			method: body === undefined ? "GET" : "POST",
			agent: false,
			headers:
				body === undefined
					? undefined
					: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
		});
		client.once("error", (error: NodeJS.ErrnoException) => {
			fail(
				new ClientError(
					error.code === "ENOENT" || error.code === "ECONNREFUSED"
						? "Nest daemon is not reachable at the selected socket. Start it separately."
						: "Could not communicate with the Nest daemon.",
				),
			);
		});
		client.once("response", done);
		client.end(body);
	});
	const status = response.statusCode ?? 0;
	if (status >= 200 && status < 300) {
		return response;
	}
	if (status === 409) {
		const conflict = await readJson(response, conflictSchema.check).catch(() => undefined);
		if (conflict?.code === "project_busy" && conflict.session !== undefined) {
			throw new ClientError(`Project is busy (session ${conflict.session}). Worktree mode was not enabled.`);
		}
		if (
			(conflict?.code === "goal_changed" ||
				conflict?.code === "goal_unavailable" ||
				conflict?.code === "model_switch_conflict") &&
			conflict.error
		) {
			throw new ClientError(conflict.error);
		}
		if (conflict?.code === "title_pending" && conflict.requestId !== undefined) {
			throw new ClientError(`Session naming is pending (${conflict.requestId}).`);
		}
		if (conflict?.code === "loop_changed") {
			throw new ClientError("The loop changed. Read /loop status before retrying.");
		}
		if (conflict?.code === "loop_unavailable" && conflict.error) {
			throw new ClientError(conflict.error);
		}
		if (conflict?.holder !== undefined) {
			throw new ClientError(`Checkout is already claimed by session ${conflict.holder}.`);
		}
	} else if (status === 422) {
		const failure = await readJson(response, refusedSchema.check).catch(() => undefined);
		if (failure?.code === "fork_boundary") {
			throw new ClientError(`Fork point refused: ${failure.reason}.`);
		}
		if (failure?.code === "invalid_skill_selection" || failure?.code === "model_unavailable") {
			throw new ClientError(failure.error);
		}
	}
	response.destroy();
	throw new ClientError(`Nest returned HTTP ${status}.`);
}

async function readJson<T>(response: IncomingMessage, check: (value: unknown) => value is T): Promise<T> {
	const chunks: Array<string> = [];
	response.setEncoding("utf8");
	for await (const chunk of response) {
		chunks.push(String(chunk));
	}
	const value: unknown = JSON.parse(chunks.join(""));
	if (!check(value)) {
		throw new ClientError("Invalid Nest response.");
	}
	return value;
}

function printJson(value: unknown): void {
	process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

class ClientError extends Error {}

await main(process.argv.slice(2));
