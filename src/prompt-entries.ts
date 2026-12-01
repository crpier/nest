// Input metadata that must survive admission, queueing, and recovery.
import { defineEntry } from "@earendil-works/pi-durable";
import type { ConversationId, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import type { ResolvedCitation } from "./conversation-history.ts";

export type LoadedSkill = { name: string; text: string };
export type InspectionScope = {
	conversation: ConversationId;
	through: EntryId | null;
	runtimeCutoffMs?: number;
};

type SkillMetadata = { loadedSkills?: Array<LoadedSkill> };

export const BackgroundReportInput = defineEntry("nest.background-report-input");

export const SkilledInput = defineEntry<{ loadedSkills: Array<LoadedSkill> }>("nest.skilled-prompt");
export const CitedInput = defineEntry<
	SkillMetadata & { instruction: string; citations: Array<ResolvedCitation> }
>("nest.cited-prompt");
export const InspectionInput = defineEntry<SkillMetadata & InspectionScope>("nest.inspect-input");
export const LoopInput = defineEntry<{ revision: number; scheduledAt: number; instruction: string }>(
	"nest.loop-input",
);

export const GoalInput = defineEntry<{ revision: number; turn: number; objective: string }>(
	"nest.goal-input",
);

/** Read the skills pinned to an input, regardless of the input's other metadata. */
export function loadedSkills(entry: EntryRecord): ReadonlyArray<LoadedSkill> | undefined {
	if (SkilledInput.is(entry) || CitedInput.is(entry) || InspectionInput.is(entry)) {
		return entry.data.loadedSkills;
	}
}
