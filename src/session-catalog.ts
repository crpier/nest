// Persist Nest session membership and project history without waking conversations.
import type { Context } from "@earendil-works/chord/context";
import { configure, defineDoc, defineDocFamily } from "@earendil-works/pi-durable";
import type { AgentChange, ConversationId, Cursor, EntryId, Harness, Tx } from "@earendil-works/pi-durable";
import type { NamedBase } from "./worktree-base.ts";

export type BranchLink = { id: ConversationId; parent: ConversationId; at: EntryId; title?: string };
export type SpawnLink = { id: ConversationId; spawner: ConversationId; at: EntryId };
export type SessionTree = {
	root: ConversationId;
	start: EntryId;
	branches: Array<BranchLink>;
	delegates?: Array<SpawnLink>;
	title?: string;
};
type SessionMember = {
	membership?: { root: ConversationId; start: EntryId };
	location?: Checkout;
	title?: string;
	titleRevision?: number;
	generatedTitle?: true;
	branchNaming?: "queued" | "dispatched" | "manual";
};
export type SessionTitleHit = { root: ConversationId; title: string };

/** Reject names that cannot be displayed as a single line in a session list. */
export class InvalidSessionTitle extends Error {
	constructor() {
		super("Session title must be a single line of 1–160 characters");
	}
}
/** Reject names that cannot be displayed as a single branch label. */
export class InvalidBranchTitle extends Error {
	constructor() {
		super("Branch title must be a single line of 1–160 characters");
	}
}

type ProjectSession = { id: ConversationId; checkout: string };
type Checkout = { checkout: string; project: string };

export const ProjectClaims = defineDocFamily<{ enabled?: true; base?: NamedBase }, null>({
	kind: "nest.project-claims",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({}),
	checkpointWhen: () => false,
});

export const ProjectChats = defineDocFamily<{ chats: Array<ProjectSession> }, null>({
	kind: "nest.project-chats",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({ chats: [] }),
	checkpointWhen: () => false,
});

const SharedSessionRequests = defineDocFamily<{ session?: ProjectSession }, null>({
	kind: "nest.shared-session-requests",
	version: 1,
	scope: "session",
	family: true,
	initial: () => ({}),
	checkpointWhen: () => false,
});

const Member = defineDoc<SessionMember>({
	kind: "nest.session-member",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => false,
});

export const Branches = defineDoc<{ branches: Array<BranchLink>; delegates?: Array<SpawnLink> }>({
	kind: "nest.session-branches",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ branches: [] }),
	checkpointWhen: () => false,
});

/** Direct session creation cannot use a shared checkout in a claim-enabled project. */
export class WorktreeRequired extends Error {
	constructor() {
		super("This project requires a fresh linked worktree");
	}
}

/** An explicit Git base cannot apply when creating a session in an existing shared checkout. */
export class WorktreeBaseRequiresOptIn extends Error {
	constructor() {
		super("A worktree base cannot be used for a shared checkout");
	}
}

/** A retry tries to reuse a project request ID for a different checkout or base. */
export class ProjectSessionRequestConflict extends Error {
	constructor(reason: "another-checkout" | "shared-base" | "different-base") {
		const messages = {
			"another-checkout": "Session request ID already belongs to another source checkout",
			"shared-base": "Session request ID already belongs to a shared checkout without a worktree base",
			"different-base": "Session request ID already selected a different worktree base",
		};
		super(messages[reason]);
	}
}

/** Register and list project sessions, and read a tree by any registered branch ID. */
export class SessionCatalog {
	readonly #harness: Harness;

	constructor(harness: Harness) {
		this.#harness = harness;
	}

	/** Register a shared project session or recover the one already accepted under this request ID. */
	createProjectSession(
		location: Checkout,
		agent: AgentChange,
		context: Context,
		request?: { requestId: string; base?: NamedBase },
	): Promise<ProjectSession> {
		return this.#harness.commit(async (tx) => {
			const receipt =
				request === undefined
					? undefined
					: await tx.doc(SharedSessionRequests, JSON.stringify([location.project, request.requestId]), null);
			const saved = receipt?.session;
			if (saved) {
				if (saved.checkout !== location.checkout) {
					throw new ProjectSessionRequestConflict("another-checkout");
				}
				if (request?.base) {
					throw new ProjectSessionRequestConflict("shared-base");
				}
				return { id: saved.id, checkout: saved.checkout };
			}
			if ((await tx.doc(ProjectClaims, location.project, null)).enabled) {
				throw new WorktreeRequired();
			}
			if (request?.base) {
				throw new WorktreeBaseRequiresOptIn();
			}
			const root = await tx.createConversation({ ownership: { kind: "ownerless" } });
			await configure(tx, root.id, { ...agent, cwd: location.checkout });
			await recordProjectSession(tx, root.id, location);
			const session = { id: root.id, checkout: location.checkout };
			if (receipt) {
				receipt.session = session;
			}
			return session;
		}, context);
	}

	/** Read project history, including sessions whose original checkout has gone away. */
	async projectSessions(project: string, context: Context) {
		return this.#harness.commit(async (tx) => {
			const { chats } = await tx.doc(ProjectChats, project, null);
			const sessions = [];
			for (const { id, checkout } of chats) {
				const { title } = await tx.doc(Member, id);
				sessions.push(title ? { id, checkout, title } : { id, checkout });
			}
			return sessions;
		}, context);
	}

	/** Enumerate all registered roots without resolving or re-opening their workspaces. */
	async *roots(context: Context) {
		let cursor: Cursor | undefined;
		do {
			const page = await this.#harness.commit(async (tx) => {
				const { items, next } = await tx.scanConversations({ order: "descending" }, 100, cursor);
				const roots = [];
				for (const { id } of items) {
					const { membership, title, location } = await tx.doc(Member, id);
					if (membership?.root === id) {
						roots.push({ id, title, ...location });
					}
				}
				return { roots, next };
			}, context);
			yield page.roots;
			cursor = page.next;
		} while (cursor !== undefined);
	}

	/** Set or clear a session name by any member ID; the name never enters model context. */
	setTitle(
		branch: ConversationId,
		title: string | null,
		context: Context,
	): Promise<SessionTitleHit | null | undefined> {
		const normalized = title?.trim();
		if (
			title !== null &&
			(!normalized || normalized.length > 160 || /[\r\n\u0085\u2028\u2029]/.test(title))
		) {
			throw new InvalidSessionTitle();
		}
		return this.#harness.commit(async (tx) => {
			if (!(await tx.conversation(branch))) {
				return;
			}
			const root = await sessionRoot(tx, branch);
			if (root === undefined) {
				return;
			}
			const member = await tx.doc(Member, root);
			member.titleRevision = (member.titleRevision ?? 0) + 1;
			delete member.generatedTitle;
			if (normalized === undefined) {
				delete member.title;
				return null;
			}
			member.title = normalized;
			return { root, title: normalized };
		}, context);
	}

	/** Name only the selected fork. A manual clear also suppresses automatic naming. */
	setBranchTitle(branch: ConversationId, title: string | null, context: Context) {
		const normalized = title?.trim();
		if (title !== null && (!normalized || !validBranchTitle(title))) {
			throw new InvalidBranchTitle();
		}
		return this.#harness.commit(async (tx) => {
			const link = await sessionForkLink(tx, branch);
			if (!link) {
				return;
			}
			(await tx.doc(Member, branch)).branchNaming = "manual";
			await writeBranchTitle(tx, link, normalized);
			return normalized === undefined ? null : { branch, title: normalized };
		}, context);
	}

	/** Find named sessions by case-insensitive title fragments regardless of word order. */
	async *searchTitles(query: string, context: Context): AsyncGenerator<SessionTitleHit> {
		const words = titleKey(query).trim().split(/\s+/);
		if (!words[0]) {
			throw new Error("Session title query is empty");
		}
		let cursor: Cursor | undefined;
		do {
			const page = await this.#harness.commit((tx) => tx.scanConversations({}, 100, cursor), context);
			for (const { id } of page.items) {
				const member = await this.#harness.snapshot(Member, id, context);
				if (member?.membership?.root === id && member.title) {
					const key = titleKey(member.title);
					if (words.every((word) => key.includes(word))) {
						yield { root: id, title: member.title };
					}
				}
			}
			cursor = page.next;
		} while (cursor !== undefined);
	}

	/** Read registered ancestry even when branches are busy or the workspace is gone. */
	sessionTree(branch: ConversationId, context: Context): Promise<SessionTree | undefined> {
		return this.#harness.commit(async (tx) => {
			if (!(await tx.conversation(branch))) {
				return undefined;
			}
			const { membership } = await tx.doc(Member, branch);
			if (!membership) {
				return undefined;
			}
			const { root } = membership;
			const { branches, delegates } = await tx.doc(Branches, root);
			const member = await tx.doc(Member, root);
			return {
				root,
				start: member.membership?.start ?? membership.start,
				...(member.title && { title: member.title }),
				branches: branches.map((link) => ({ ...link })),
				...(delegates && { delegates: delegates.map((link) => ({ ...link })) }),
			};
		}, context);
	}
}

/** Read whether a title can be generated or refreshed without replacing a user title. */
export async function titleControl(tx: Tx, root: ConversationId) {
	const { title, titleRevision, generatedTitle } = await tx.doc(Member, root);
	return { title, revision: titleRevision ?? 0, manual: title !== undefined && !generatedTitle };
}

/** Publish a generated title only if no manual edit won since the request. */
export async function commitGeneratedTitle(tx: Tx, root: ConversationId, revision: number, title: string) {
	const current = await titleControl(tx, root);
	if (current.manual || current.revision !== revision) {
		return false;
	}
	const member = await tx.doc(Member, root);
	member.title = title;
	member.generatedTitle = true;
	return true;
}

/** Check the title boundary before storing either user or model text. */
export function validBranchTitle(title: string) {
	const length = title.trim().length;
	// oxlint-disable-next-line eslint/no-control-regex
	return length > 0 && length <= 160 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(title);
}

async function sessionForkLink(tx: Tx, branch: ConversationId) {
	const root = await sessionRoot(tx, branch);
	if (root !== undefined && root !== branch) {
		return (await tx.doc(Branches, root)).branches.find(({ id }) => id === branch);
	}
}

/** Read whether this fork is still eligible for its one automatic naming request. */
export async function canNameBranch(tx: Tx, branch: ConversationId) {
	const member = await tx.doc(Member, branch);
	return member.branchNaming === undefined && (await sessionForkLink(tx, branch)) !== undefined;
}

/** Advance the durable naming claim so a restarted task cannot dispatch twice. */
export async function advanceBranchNaming(tx: Tx, branch: ConversationId, stage: "queued" | "dispatched") {
	const member = await tx.doc(Member, branch);
	if (member.branchNaming !== (stage === "queued" ? undefined : "queued")) {
		return false;
	}
	member.branchNaming = stage;
	return true;
}

/** Publish the model's label only if a manual change hasn't superseded it. */
export async function publishBranchTitle(tx: Tx, branch: ConversationId, title: string) {
	if ((await tx.doc(Member, branch)).branchNaming === "dispatched") {
		const link = await sessionForkLink(tx, branch);
		if (link) {
			await writeBranchTitle(tx, link, title);
		}
	}
}

async function writeBranchTitle(tx: Tx, link: BranchLink, title: string | undefined) {
	if (link.title === title) {
		return;
	}
	if (title === undefined) {
		delete link.title;
	} else {
		link.title = title;
	}
	// Wake the fork's clients through the progress stream without storing the label in the transcript.
	await tx.appendEntry(link.id, { kind: "nest.branch-title-changed" });
}

function titleKey(title: string): string {
	return title.normalize("NFKC").toLowerCase();
}

/** Record project history and session ancestry in the creation transaction. */
export async function recordProjectSession(
	tx: Tx,
	id: ConversationId,
	{ project, checkout }: Checkout,
): Promise<void> {
	const catalog = await tx.doc(ProjectChats, project, null);
	catalog.chats.push({ id, checkout });
	await recordSessionStart(tx, id);
	await recordWorkspace(tx, id, { project, checkout });
}

/** Associate a session root with its fixed canonical checkout. */
export async function recordWorkspace(tx: Tx, root: ConversationId, location: Checkout): Promise<void> {
	(await tx.doc(Member, root)).location = location;
}

/** Read the fixed checkout of an existing project session. */
export async function sessionWorkspace(tx: Tx, root: ConversationId) {
	return (await tx.doc(Member, root)).location;
}

/** Give each new session an ancestry point before its first model-visible message. */
export async function recordSessionStart(tx: Tx, root: ConversationId): Promise<void> {
	const member = await tx.doc(Member, root);
	const start = await tx.appendEntry(root, { kind: "nest.session-start" });
	member.membership = { root, start: start.id };
}

/** Resolve the root of a registered branch without waking it. */
export async function sessionRoot(tx: Tx, branch: ConversationId) {
	return (await tx.doc(Member, branch)).membership?.root;
}

/** Return the marker inherited from the selected branch's session, not its oldest user prompt. */
export async function sessionStart(tx: Tx, branch: ConversationId) {
	return (await tx.doc(Member, branch)).membership?.start;
}

/** Join the source session atomically with the creation of a fork. */
export async function recordSessionFork(tx: Tx, link: BranchLink): Promise<void> {
	const { membership } = await tx.doc(Member, link.parent);
	if (!membership) {
		return;
	}
	const member = await tx.doc(Member, link.id);
	member.membership = membership;
	const catalog = await tx.doc(Branches, membership.root);
	catalog.branches.push(link);
}

/** Join the workspace session without giving a delegate its spawner's history. */
export async function recordSessionDelegate(tx: Tx, root: ConversationId, link: SpawnLink): Promise<void> {
	const start = await tx.appendEntry(link.id, { kind: "nest.session-start" });
	(await tx.doc(Member, link.id)).membership = { root, start: start.id };
	const catalog = await tx.doc(Branches, root);
	if (catalog.delegates) {
		catalog.delegates.push(link);
	} else {
		catalog.delegates = [link];
	}
}

/** Enumerate workspace members, including delegates that have no ancestry edge. */
export async function sessionMembers(tx: Tx, root: ConversationId): Promise<Array<ConversationId>> {
	const { branches, delegates } = await tx.doc(Branches, root);
	return [root, ...branches.map(({ id }) => id), ...(delegates?.map(({ id }) => id) ?? [])];
}
