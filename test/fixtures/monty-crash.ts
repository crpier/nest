// Hold the first nested Bash result on either side of its SQLite commit.
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { gateStorage } from "../../experiments/bash-handoff/storage-gate.ts";
import { openMonty, pythonCall } from "./monty.ts";

const [, , cwd, python, position] = process.argv;
if (
	cwd === undefined ||
	python === undefined ||
	(position !== "before SQLite" && position !== "after SQLite")
) {
	throw new Error("Expected checkout, interpreter, and commit position");
}
const gate = gateStorage(
	await openNodeSqliteStorage(join(cwd, "durable.sqlite")),
	(write) =>
		write.type === "task" &&
		write.value.kind === "pi.tool" &&
		write.value.owner !== undefined &&
		write.value.state.outcome?.status === "completed" &&
		JSON.stringify(write.value.state.outcome.result) === '{"kind":"nested"}',
	position,
);
const { root } = await openMonty(
	cwd,
	python,
	[pythonCall("bash('echo first >> effects; echo first-output')\nbash('echo later >> effects')")],
	gate.storage,
);
await root.submit({ type: "input", content: "Run the script" }, context);
await gate.reached;
process.send?.("reached");
setInterval(() => {}, 1000);
