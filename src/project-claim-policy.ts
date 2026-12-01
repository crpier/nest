// Enable claims only across an idle project; existing sessions claim lazily on admission.
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import { BashJobs } from "./bash-jobs.ts";
import { hasPendingAdmission } from "./branch-admission.ts";
import { ClaudeInterruptions } from "./branch-claude.ts";
import { Delegate } from "./delegate-reports.ts";
import { ProjectChats, ProjectClaims, recordWorkspace, sessionMembers } from "./session-catalog.ts";
import { Settlement } from "./settlement-state.ts";

export type EnableClaimsResult = { status: "enabled" } | { status: "busy"; session: ConversationId };

/** Apply the opt-in and find existing session work on the same commit line as new admissions. */
export function enableProjectClaims(
	harness: Harness,
	project: string,
	context: Context,
): Promise<EnableClaimsResult> {
	return harness.commit(async (tx) => {
		const policy = await tx.doc(ProjectClaims, project, null);
		if (policy.enabled) {
			return { status: "enabled" };
		}
		const { chats } = await tx.doc(ProjectChats, project, null);
		for (const { id } of chats) {
			if ((await tx.doc(Settlement, id)).active) {
				return { status: "busy", session: id };
			}
			for (const branch of await sessionMembers(tx, id)) {
				if (
					(await hasPendingAdmission(tx, branch)) ||
					(await tx.doc(ClaudeInterruptions, branch)).requests.length
				) {
					return { status: "busy", session: id };
				}
				const { reports, cancellation } = await tx.doc(Delegate, branch);
				if (
					cancellation?.status === "draining" ||
					Object.values(reports).some((report) => report.status === "waiting")
				) {
					return { status: "busy", session: id };
				}
				const { jobs } = await tx.doc(BashJobs, branch);
				if (
					Object.values(jobs).some(
						(job) => job.state === "running" || (job.state === "interrupted" && !job.acknowledged),
					)
				) {
					return { status: "busy", session: id };
				}
			}
		}
		// Sessions created before claim support have a catalog entry but no workspace on their root.
		for (const { id, checkout } of chats) {
			await recordWorkspace(tx, id, { checkout, project });
		}
		policy.enabled = true;
		return { status: "enabled" };
	}, context);
}
