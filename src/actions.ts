/**
 * actions — the `execute` half of the `telecom` tool: one function per action, each given the
 * session state it acts on, already checked present. The static half (schema, model-facing text,
 * renderers) is `tool.ts`; it is fixed at registration (AGENTS.md, rule 1).
 */
import { join } from "node:path";
import { ownerOf, resolveTarget, stateHint, type Target, targetName } from "./address.ts";
import { UNRESPONSIVE_MS } from "./awareness.ts";
import { hostOf, OMP_TOOL_FIELDS } from "./host.ts";
import { MAX_ASK_TIMEOUT_MS } from "./config.ts";
import { blockedOnMe, lineOf, parentOf } from "./family.ts";
import {
	absolutePattern,
	canonicalPattern,
	claimKey,
	claimShown,
	claimsOverlap,
	coversCheckout,
	isOutsideClaim,
	isResource,
	isResourceName,
	laneRelativePattern,
	namesGlobLiterally,
	outsidePattern,
	resourceKey,
	sameResource,
} from "./glob.ts";
import type { InboundAsk } from "./ledger.ts";
import { broadcastText, entryTouches, LOG_SHOWN, renderLog } from "./log.ts";
import { callsignsOf, fitsBeside, holdsOf, jobNames, lineFor, nextInLine } from "./locks.ts";
import { displayPath, isWithin, laneIn, laneName, workingCheckout } from "./project.ts";
import { OFF_TEXT, type Runtime } from "./runtime.ts";
import {
	type AskDetails,
	type BoardDetails,
	type BroadcastDetails,
	type ClaimDetails,
	type ClaimRefusal,
	deliveryReport,
	fail,
	type LaneOverlapGroup,
	laneOverlapText,
	type LogDetails,
	ok,
	overlapClause,
	type Reached,
	type ReleaseDetails,
	type ReplyDetails,
	type SendDetails,
	type StatusDetails,
	TOOL_SPEC,
	type ToolAction,
	type ToolParams,
	type ToolResult,
} from "./tool.ts";
import { BLOCKED_CAP, type Claim, CLAIMS_CAP, type Envelope, GROUP_CAP, type Job, jobRuns, JOB_NOTE_CAP, JOBS_CAP, type Presence, QUEUED_CAP, readStartTicks, type Transport } from "./transport.ts";
import { ago, clip, setBounded, withoutSelfName } from "./util.ts";
import type { Waiting } from "./waiting.ts";

const CLAIM_NOTE_CAP = 120;
/** A lock holder's task, as a refused claim quotes it. */
const HOLDER_TASK_CAP = 80;
/** `~` or `~/…`: the home directory, never a folder of the checkout named `~`. */
const HOME_RELATIVE = /^~(?:[\\/]|$)/;
/** A claim pattern starting with `!`: claims have no exclusions, so it would match nothing. */
const NEGATED = /^!/;
/** Peers remembered by when this agent last ended their wait, or answered them (`unblockedAt`, `answeredAt`). */
const SENT_CAP = 64;
/** A process in `waitingFor`, with what it is if the agent says so: `pid:48211 develop CI`. */
const JOB_NAME = /^pid:\s*(\d+)(?:\s+(\S.*))?$/is;
/** A claim refused again for the same conflicts within this window is a blind retry. */
const CLAIM_RETRY_WINDOW_MS = 10 * 60_000;
/**
 * A path claim made this long after the task was last set points to that task: work that starts
 * with a claim is often new work, and an agent that just got a go-ahead keeps "on hold" as its
 * task while it works (peers then plan around a hold that ended).
 */
const TASK_STALE_MS = 3 * 60_000;
/** Worktrees remembered as explained (`everywhereHint`): an agent works in a handful. */
const SCOPES_EXPLAINED_CAP = 32;
/** A teammate's claims in another checkout that one claimed pattern overlaps, named in its result. */
const LANE_OVERLAPS_SHOWN = 4;

/** One `telecom` tool call, with the session state it acts on already checked present. */
interface ActionCall {
	me: Presence;
	net: Transport;
	params: ToolParams;
	/** `params.message`, trimmed. */
	message: string;
}

/** A claim pattern as stored, and the one checkout it binds in when the agent named one. */
interface Scoped {
	pattern: string;
	checkout?: string;
}

/** A peer's claim that holds back one of this agent's. */
interface Conflict {
	/** This agent's claim, by key (`claimKey`). */
	mine: string;
	/** This agent named the checkout its claim binds in. */
	scoped: boolean;
	/** `mine`, relative to the checkout it is written against. */
	relative: string;
	owner: Presence;
	theirs: string;
	/** The checkout the owner's claim names, if it names one. */
	theirsIn?: string;
	/** As results name them: this agent's claim and the owner's, and the owner's reason. */
	shown: { mine: string; theirs: string; note?: string };
}

/** A peer's claim in another checkout that one of this agent's overlaps: a note, not a conflict. */
interface LaneOverlap {
	/** This agent's claim, as shown. */
	mine: string;
	owner: string;
	/** The peer's claim, as shown, and relative to its checkout. */
	theirs: string;
	relative: string;
	note?: string;
	/** Where the peer's claim binds: "worktree /x/feature". */
	lane: string;
}

/** Lane overlaps grouped as a claim's result tells them (`laneOverlapText`): several in one worktree are one. */
function laneOverlapGroups(overlaps: readonly LaneOverlap[]): LaneOverlapGroup[] {
	const groups = new Map<string, LaneOverlap[]>();
	for (const o of overlaps) {
		const key = `${o.mine}\u0000${o.owner}\u0000${o.lane}`;
		groups.set(key, [...(groups.get(key) ?? []), o]);
	}
	return [...groups.values()].flatMap((group): LaneOverlapGroup[] => {
		const [first] = group;
		if (!first) return [];
		const { mine, owner, lane } = first;
		if (group.length === 1) return [{ mine, owner, lane, count: 1, theirs: first.theirs, ...(first.note ? { note: first.note } : {}) }];
		return [{ mine, owner, lane, count: group.length, named: group.slice(0, LANE_OVERLAPS_SHOWN).map((o) => o.relative) }];
	});
}

/** `params.paths`, trimmed, without blanks. */
function pathsOf(params: ToolParams): string[] {
	return (params.paths ?? []).map((p) => p.trim()).filter(Boolean);
}

function listAsks(asks: readonly InboundAsk[]): string {
	return asks.map((a) => `${a.id} (${a.fromCallsign})`).join(", ");
}

/** Why a claim outside the repository that overlaps a checkout of it was not made. */
function coversRepoRefusal(wide: readonly string[]): string {
	return `${wide.join(", ")} ${wide.length === 1 ? "overlaps" : "overlap"} a checkout of this repository, where claims are made inside it. Claim the paths you will change instead: inside a checkout relative to it, outside one by full path.`;
}

/** Why a claim naming a real folder or file with glob syntax in its name was not made. */
function literalGlobRefusal(literal: readonly string[]): string {
	return `${literal.join(", ")}: a folder or file on the way has *, ?, [ or { in its name, which a claim reads as a pattern, so it would guard nothing. Claim a path above it whose names have none, or take a lock instead: telecom({ action: "claim", paths: ["@notes"] }).`;
}

/** Why lock names were refused, and how to write a lock (or a path that starts with `@`). */
function badNameRefusal(names: readonly string[]): string {
	return `${names.map((n) => JSON.stringify(n)).join(", ")} ${names.length === 1 ? "is not a lock name" : "are not lock names"}: a lock is @ followed by letters, digits, ".", "_" or "-" (at most 48), such as "@cargo". To claim a path that starts with @, write it as "./@…".`;
}

/** Said when `timeoutSec` asked for more than an ask may wait: the result's number is the cap. */
function cappedNote(requestedMs: number, timeoutMs: number): string {
	return requestedMs > timeoutMs ? ` (the most an ask waits; you asked for ${Math.round(requestedMs / 1000)}s)` : "";
}

/** Why `!` patterns were not claimed: claims have no exclusions. */
function negatedRefusal(negated: readonly string[]): string {
	return `${negated.join(", ")}: a claim cannot exclude paths (a leading "!" is not supported), so ${negated.length === 1 ? "it" : "they"} would match nothing. To leave a file to a teammate, claim the files or folders around it instead of a glob that covers it.`;
}

/** `["@cargo", "@runtime"]`, for the exact call a result suggests. */
function listCall(names: readonly string[]): string {
	return `[${names.map((n) => JSON.stringify(n)).join(", ")}]`;
}

/** How a lock's holder is doing, for a peer refused or queued behind it. */
function holderState(peer: Presence, now: number): string {
	const state = now - peer.heartbeatAt > UNRESPONSIVE_MS ? `unresponsive, last seen ${ago(peer.heartbeatAt, now)}` : peer.state;
	return `${state}${peer.task ? `, task: ${clip(peer.task, HOLDER_TASK_CAP)}` : ""}`;
}

/** What a claim asked for, sorted before any check (`sortClaim`). */
interface ClaimRequest {
	/** What is asked for, by key (`claimKey`: a lock's name, a path as stored with the checkout it
	 *  names), in the order asked, without repeats. */
	patterns: string[];
	/** The path claims that name a checkout, by key. */
	scopes: Map<string, Scoped>;
	/** Refused as written: an outside path over a checkout, a path through a name with glob syntax,
	 *  a malformed lock name, a `!` pattern. */
	wide: string[];
	literal: string[];
	badNames: string[];
	negated: string[];
}

/** Why a lock is not this agent's to take now (`lockConflicts`). */
interface LockBlock {
	/** The rival: the lock's holder, or the first in line for it while it is free. */
	by: string;
	/** Held now; else free, with `by` first in line for it. */
	held: boolean;
	/** As a result says it: "held by … since …" or "free, but … is first in line for it and takes it now". */
	text: string;
}

/** The lock half of a claim, checked against holders and lines (`checkLocks`). */
interface LockCheck {
	/** Lock → why this agent cannot take it now. */
	held: Map<string, LockBlock>;
	/** The locks asked for that this agent cannot take now. */
	busy: string[];
	/** The rest: free, or already this agent's. */
	free: string[];
	/** Free locks left untaken: with `queue: false`, one busy lock leaves every lock not yet held. */
	leftFree: string[];
}

/** What a claim takes within `CLAIMS_CAP`, and what is left over (`fitClaims`). */
interface Fit {
	locks: string[];
	paths: string[];
	over: string[];
	/** Claims this agent holds that the call does not name. */
	others: number;
}

/** The process the claims made by one call last for (`processTie`). */
interface ProcessTie {
	/** `pid` as the call gave it. */
	asked: number | undefined;
	/** `asked`, when it names a process that runs. */
	pid: number | undefined;
	/** The process fields of a claim made over `prior` (the claim it replaces, if any). */
	tied(prior?: Claim): Pick<Claim, "pid" | "pidStart">;
	/** Processes a claim made again was tied to and that have exited: the agent is told, since the
	 *  heartbeat that would have told it finds nothing tied to them any more. */
	ended: Set<number>;
}

/** What every part of a claim's result needs: who claims, why, for which process, for how long. */
interface ClaimContext {
	me: Presence;
	/** The reason, as stored. */
	note: string;
	tie: ProcessTie;
	/** The claim TTL, in minutes. */
	ttl: number;
	/** A pattern as results show it (a path's checkout named). */
	shown: (pattern: string) => string;
}

/**
 * The process the claims made at `now` last for: the call's `pid`, else the one a live claim being
 * made again already had, while it still runs. One that has exited is not carried over: the claim
 * would be released for that exit moments after the result said it was renewed for the TTL (an
 * agent claiming a lock again for its next job, without a pid, was told "another 120 min" and then
 * "process … exited, stays yours for 2 min more").
 */
function processTie(asked: number | undefined, now: number): ProcessTie {
	// A pid that is not running (a job that already ended, a typo) is no reason to turn the claim
	// away: it is made as a normal claim, and the result says so.
	const pid = asked !== undefined && Number.isSafeInteger(asked) && asked > 0 && jobRuns(asked, null) ? asked : undefined;
	// Where the process started, so a reused pid is not mistaken for it.
	const pidStart = pid === undefined ? null : readStartTicks(pid);
	const ended = new Set<number>();
	const tied = (prior?: Claim): Pick<Claim, "pid" | "pidStart"> => {
		if (asked !== undefined) return pid !== undefined ? { pid, ...(pidStart ? { pidStart } : {}) } : {};
		if (!prior?.pid || prior.expiresAt <= now) return {};
		if (!jobRuns(prior.pid, prior.pidStart ?? null)) {
			ended.add(prior.pid);
			return {};
		}
		return { pid: prior.pid, ...(prior.pidStart ? { pidStart: prior.pidStart } : {}) };
	};
	return { asked, pid, tied, ended };
}

/** The process the claim of `me` with this key lasts for, if any. */
function claimPid(me: Presence, key: string): number | undefined {
	return me.claims.find((c) => claimKey(c) === key)?.pid;
}

/** Why the patterns refused as written were not claimed: a line per reason. */
function asWrittenRefusal({ wide, literal, badNames, negated }: ClaimRequest): string {
	return [
		wide.length > 0 ? coversRepoRefusal(wide) : "",
		literal.length > 0 ? literalGlobRefusal(literal) : "",
		badNames.length > 0 ? badNameRefusal(badNames) : "",
		negated.length > 0 ? negatedRefusal(negated) : "",
	]
		.filter(Boolean)
		.join("\n");
}

/** Why locks this agent cannot take now were not claimed with `queue: false`, and the call that waits. */
function noQueueRefusal({ held, busy, leftFree }: LockCheck): string {
	if (busy.length === 0) return "";
	const one = busy.length === 1;
	const why = busy.map((l) => `${l} is ${held.get(l)?.text}`).join("; ");
	const queue =
		leftFree.length > 0
			? `You are not in line (queue: false), and ${leftFree.join(", ")} ${leftFree.length === 1 ? "was" : "were"} left free: without a line, several locks are taken together or not at all. To take what is free now and wait for the rest — you get each, and are woken, when it frees: telecom({ action: "claim", paths: ${listCall([...leftFree, ...busy])} }).`
			: `You are not in line (queue: false). To wait for ${one ? "it" : "them"} — you get ${one ? "it" : "each"}, and are woken, when it frees: telecom({ action: "claim", paths: ${listCall(busy)} }).`;
	return `${why}. ${queue}`;
}

/**
 * Fit what a claim may take into `CLAIMS_CAP`: a record carries that many claims, and one made past
 * it would bind nobody (`transport.ts`). Locks first, since a path that does not fit can be claimed
 * as part of a folder.
 */
function fitClaims(me: Presence, replaced: ReadonlySet<Claim>, locks: readonly string[], paths: readonly string[]): Fit {
	const others = me.claims.filter((c) => !replaced.has(c)).length;
	let room = CLAIMS_CAP - others;
	const fits = (): boolean => room-- > 0;
	const grantedLocks = locks.filter(fits);
	const grantedPaths = paths.filter(fits);
	const over = [...locks, ...paths].filter((p) => !grantedLocks.includes(p) && !grantedPaths.includes(p));
	return { locks: grantedLocks, paths: grantedPaths, over, others };
}

/** Why each pattern a claim named was not taken, in the order its `refused` lists them. */
function claimRefusals(
	conflicts: readonly Conflict[],
	locks: LockCheck,
	lineFull: readonly string[] | null,
	fit: Fit,
	request: ClaimRequest,
	shown: (pattern: string) => string,
): ClaimRefusal[] {
	const as =
		(why: ClaimRefusal["why"]) =>
		(pattern: string): ClaimRefusal => ({ pattern, why });
	const held = conflicts.map(
		(c): ClaimRefusal => ({ pattern: c.shown.mine, why: "claimed", by: c.owner.callsign, theirs: c.shown.theirs, ...(c.shown.note ? { note: c.shown.note } : {}) }),
	);
	// In line, a busy lock is refused only when the line is full; with `queue: false`, for its rival.
	const busy = lineFull
		? lineFull.map(as("line-full"))
		: locks.busy.map((l): ClaimRefusal => {
				const block = locks.held.get(l);
				return { pattern: l, why: block?.held ? "held" : "first-in-line", ...(block ? { by: block.by } : {}) };
			});
	return [
		...held,
		...busy,
		...locks.leftFree.map(as("left-free")),
		...fit.over.map((p) => as("cap")(shown(p))),
		...request.wide.map(as("covers-checkout")),
		...request.literal.map(as("glob-name")),
		...request.badNames.map(as("lock-name")),
		...request.negated.map(as("negated")),
	];
}

/** Why claims past `CLAIMS_CAP` were not made, and how to make room. */
function capRefusal({ locks, paths, over, others }: Fit, shown: (pattern: string) => string): string {
	const granted = locks.length + paths.length;
	return `${over.map(shown).join(", ")}: one session holds at most ${CLAIMS_CAP} claims, and ${granted > 0 ? "with this " : ""}you hold ${others + granted}. Release what you are done with — telecom({ action: "release", paths: ["…"] }) — or claim a folder in place of its files, such as "src/auth/**".`;
}

export function registerTool(rt: Runtime, waiting: Waiting): void {
	/** The last claim refused for a conflict: an identical retry is told nothing has changed. */
	let lastClaimRefusal: { key: string; at: number } | null = null;
	/** Worktrees whose full-path claim was explained (`everywhereHint`), and at which compaction. */
	const scopeExplained = new Map<string, number>();
	/** The task (by when it was set) a claim result last pointed to: once per task is enough. */
	let taskPointedAt: number | undefined;
	/**
	 * When this agent last ended each peer's wait on it (`unblocks: true`), and when it last
	 * answered that peer's ask. Its record may not show it yet: agents often send the go-ahead and
	 * set their own status in one batch of calls. A plain message (an FYI) ends nothing, so it is
	 * not kept: the wait it leaves in place is real.
	 */
	const unblockedAt = new Map<string, number>();
	const answeredAt = new Map<string, number>();
	const note = (map: Map<string, number>, id: string) => setBounded(map, id, Date.now(), SENT_CAP);

	/**
	 * `peers`, without the waits on this agent that it ended since they began: by `unblocks`
	 * (`ended`), or also by answering (`answered`), which is enough to drop a "waits for you" hint
	 * but not a wait cycle.
	 */
	function withoutEnded(me: Presence, peers: readonly Presence[], by: "unblocked" | "answered"): Presence[] {
		return peers.map((p) => {
			if (!p.blockedOn?.includes(me.id) || p.blockedSince === undefined) return p;
			const at = Math.max(unblockedAt.get(p.id) ?? 0, by === "answered" ? (answeredAt.get(p.id) ?? 0) : 0);
			if (at < p.blockedSince) return p;
			return { ...p, blockedOn: p.blockedOn.filter((id) => id !== me.id) };
		});
	}

	/** After a path claim: the task peers see, when it may no longer say what this agent does. */
	function staleTaskHint(me: Presence, now: number): string {
		if (!me.task || me.taskAt === undefined || now - me.taskAt < TASK_STALE_MS || taskPointedAt === me.taskAt) return "";
		// Solo work pays nothing (AGENTS.md, rule 2): nobody reads the task.
		if (rt.team().length === 0) return "";
		taskPointedAt = me.taskAt;
		return `Peers still see your task as "${clip(me.task, 120)}" (set ${ago(me.taskAt, now)}). If this claim starts other work, say so: telecom({ action: "status", message: "…" }).`;
	}

	function boardAction({ me, params }: ActionCall): ToolResult {
		return ok<BoardDetails>(rt.boardText(params.scope ?? "project"), { callsign: me.callsign, peers: rt.team().map((p) => p.callsign) });
	}

	/**
	 * Set the task peers see, and whom this agent waits for (`waitingFor`, published as `blockedOn`).
	 * Waits outlive a new status (progress reports were dropping waits their agents still had):
	 * `waitingFor` replaces them, `[]` clears them, and a message marked `unblocks` ends one.
	 */
	function statusAction({ me, params, message }: ActionCall): ToolResult {
		const declaring = params.waitingFor !== undefined;
		if (!message && !declaring) {
			const waited = [...(me.blockedOn?.length ? callsignsOf(me.blockedOn, rt.readPeers(), me.id) : []), ...jobNames(me)];
			const names = waited.length > 0 ? waited : null;
			const waits = names ? `; waiting for ${names.join(", ")}` : "";
			return ok<StatusDetails>(`your task as peers see it: ${me.task ?? "(none)"}${waits}`, {
				task: "read",
				...(me.task ? { current: me.task } : {}),
				...(names ? { waitingFor: names } : {}),
			});
		}
		const peers = rt.readPeers();
		const ids: string[] = [];
		const jobs: Job[] = [];
		/** Processes named that do not run. Most had finished in the seconds since the agent started
		 *  them: refused for one, the call lost its new task and its other waits, and was sent again. */
		const finished = new Set<number>();
		for (const name of (params.waitingFor ?? []).map((w) => w.trim()).filter(Boolean)) {
			const job = JOB_NAME.exec(name);
			if (job) {
				const pid = Number(job[1]);
				if (jobs.some((j) => j.pid === pid)) continue;
				if (!jobRuns(pid, null)) {
					finished.add(pid);
					continue;
				}
				const pidStart = readStartTicks(pid);
				const note = clip(job[2] ?? "", JOB_NOTE_CAP);
				jobs.push({ ...(me.jobs?.find((j) => j.pid === pid) ?? { pid, ...(pidStart ? { pidStart } : {}), since: Date.now() }), ...(note ? { note } : {}) });
				continue;
			}
			// A placeholder or a shell expression, sent before the pid was known.
			if (/^pid:/i.test(name)) return fail(`waitingFor: "${clip(name, 40)}" names no process. Write its number, and what it is if you like: "pid:48211 develop CI". Nothing was changed.`);
			const target = resolveTarget(name, me, peers);
			if (!target.ok) return fail(`waitingFor: ${target.reason} Nothing was changed.`);
			if (!ids.includes(target.peer.id)) ids.push(target.peer.id);
		}
		if (ids.length > BLOCKED_CAP) {
			return fail(`waitingFor names ${ids.length} agents, and at most ${BLOCKED_CAP} are kept. Name the ones you are blocked on right now. Nothing was changed.`);
		}
		if (jobs.length > JOBS_CAP) return fail(`waitingFor names ${jobs.length} processes, and at most ${JOBS_CAP} are kept. Wait for one script that runs them all. Nothing was changed.`);
		const waited = (me.blockedOn?.length ?? 0) > 0 || (me.jobs?.length ?? 0) > 0;
		if (message) rt.setTask(me, message, true);
		const cut = message !== "" && me.task !== message;
		if (declaring) {
			// The age of a wait is of the set, so the same set declared again keeps it.
			const same = ids.length === (me.blockedOn?.length ?? 0) && ids.every((id) => me.blockedOn?.includes(id));
			if (ids.length > 0) {
				me.blockedOn = ids;
				if (!same || me.blockedSince === undefined) me.blockedSince = Date.now();
			} else {
				delete me.blockedOn;
				delete me.blockedSince;
			}
			if (jobs.length > 0) me.jobs = jobs;
			else delete me.jobs;
		}
		// Declaring resets the stall timers: only when the agent says something about its waits. A
		// wait on this agent that it ended since (`unblocks`) closes no cycle.
		const cycle = declaring ? waiting.declare(withoutEnded(me, peers, "unblocked")) : null;
		rt.publish();
		const kept = me.blockedOn ?? [];
		const names = [...callsignsOf(kept, peers, me.id), ...jobNames(me)];
		// The task is not said back: the agent just wrote it, and over a day the echo was most of
		// what `status` returned. Only when peers see less than it wrote, and then as what they
		// see, not as a correction: told it was cut, a model sends the status again.
		const task = message ? `status set${cut ? ` — peers see: ${me.task}` : ""}` : "task unchanged";
		// How a wait works is explained once per context (`Runtime.firstTime`), like the rest below.
		const waits = declaring
			? names.length > 0
				? ` · waiting for ${names.join(", ")}${
						ids.length > 0 && rt.firstTime("wait")
							? ". You are woken when one of them finishes a run or leaves. The wait lasts until one sends you a message that unblocks you, or you clear it with waitingFor: []; status keeps it."
							: ""
					}${jobs.length > 0 && rt.firstTime("wait-pid") ? `${ids.length > 0 ? "" : "."} You are woken when a process exits, so end your run rather than poll it. Your claims stay yours meanwhile.` : ""}`
				: waited
					? " · no longer waiting for anyone"
					: ""
			: names.length > 0 && message
				? ` · still waiting for ${names.join(", ")}`
				: "";
		// Said every time: an agent that ends its run on this wait would never be woken.
		const ended =
			finished.size > 0
				? `\n${finished.size === 1 ? "Process" : "Processes"} ${[...finished].join(", ")} ${finished.size === 1 ? "is" : "are"} not running, so nothing will wake you for ${finished.size === 1 ? "it: it has finished, or this is not its pid. Read its result" : "them: they have finished, or these are not their pids. Read their results"} now.`
				: "";
		// A new task wakes no one: whoever waits on this agent hears it is done from a message.
		// One it ended or answered since needs no hint to do so. The call is given once per wait.
		const waiters = rt.team(withoutEnded(me, peers, "answered")).filter((p) => p.blockedOn?.includes(me.id));
		const one = waiters.length === 1;
		const waitedOn =
			message && waiters.length > 0
				? `\n${waiters.map((p) => p.callsign).join(", ")} ${one ? "waits" : "wait"} for you.${
						rt.firstTime(`waiters:${waiters.map((p) => `${p.id}@${p.blockedSince ?? 0}`).join(",")}`)
							? ` If this is what ${one ? "it needs" : "they need"}, tell ${one ? "it" : "them"}: telecom({ action: "send", to: "${waiters[0]?.callsign}", message: "…", unblocks: true }).`
							: ""
					}`
				: "";
		// What the wait clause above said, as a fact.
		const waitsDone = declaring ? (names.length > 0 ? "declared" : waited ? "cleared" : undefined) : names.length > 0 && message ? "kept" : undefined;
		return ok<StatusDetails>(`${task}${waits}${ended}${waitedOn}${cycle ? `\n${cycle.text}` : ""}`, {
			task: message ? "set" : "unchanged",
			...(names.length > 0 ? { waitingFor: names } : {}),
			...(waitsDone ? { waits: waitsDone } : {}),
			...(finished.size > 0 ? { finished: [...finished] } : {}),
			...(waitedOn ? { waiters: waiters.map((p) => p.callsign) } : {}),
			...(cycle ? { cycle: cycle.cycle } : {}),
		});
	}

	/** The checks `send` and `ask` share: a target (`to`, or whoever owns `paths`) and a message. */
	function messageTarget({ me, params, message }: ActionCall): Target {
		const paths = pathsOf(params);
		if (!params.to?.trim() && paths.length === 0) {
			return { ok: false, reason: `"${params.action}" needs \`to\` (an address from the board), or \`paths\` to reach whoever claims or last changed them` };
		}
		if (!message) return { ok: false, reason: `"${params.action}" needs a \`message\`` };
		const peers = rt.readPeers();
		if (params.to?.trim()) return resolveTarget(params.to, me, peers);
		// A path outside the repository as claims store it, so a claim there is found.
		const asClaimed = paths.map((p) => {
			const scoped = claimPattern(me, p);
			return isOutsideClaim(scoped.pattern, me.projectRoot) ? scoped.pattern : p;
		});
		return ownerOf(asClaimed, params.action, me, peers);
	}

	/**
	 * Whom a `send` goes to: one agent (as `messageTarget` finds it), or several named in `to`
	 * with commas. In a team of more than two, a decision often needs two or three teammates to
	 * read the same words; one call keeps them in one thread instead of near-copies.
	 */
	function sendTargets(call: ActionCall): Array<Target & { ok: true }> | string {
		const raw = call.params.to?.trim() ?? "";
		const names = raw.split(",").map((n) => n.trim()).filter(Boolean);
		const peers = rt.readPeers();
		if (names.length <= 1) {
			// "bravo," names one agent: the stray comma is not part of the name, unless a session's
			// whole name holds it.
			const one = names[0];
			const bare = one !== undefined && one !== raw && !resolveTarget(raw, call.me, peers).ok;
			const target = messageTarget(bare ? { ...call, params: { ...call.params, to: one } } : call);
			return target.ok ? [target] : target.reason;
		}
		if (!call.message) return `"${call.params.action}" needs a \`message\``;
		// A session name may itself hold a comma: the whole of `to` naming one agent wins.
		const whole = resolveTarget(raw, call.me, peers);
		if (whole.ok) return [whole];
		const targets: Array<Target & { ok: true }> = [];
		for (const name of names) {
			// Naming oneself among the recipients is harmless: the others still get it.
			if (name.replace(/^@/, "").toLowerCase() === call.me.callsign) continue;
			const target = resolveTarget(name, call.me, peers);
			if (!target.ok) return `${target.reason} Nothing was sent.`;
			if (!targets.some((t) => t.peer.id === target.peer.id)) targets.push(target);
		}
		if (targets.length === 0) return "that is you — a message to yourself would arrive as your own turn";
		if (targets.length > GROUP_CAP) {
			return `\`to\` names ${targets.length} agents, and one message goes to at most ${GROUP_CAP}. Nothing was sent. To tell the whole team: telecom({ action: "broadcast", message: "…" }).`;
		}
		return targets;
	}

	/**
	 * Whom a `send` copies (`cc`): teammates who only need to know. Each copy is information, read
	 * at the recipient's next step or run and never starting one (rule 8). Before `cc`, a group
	 * message woke every idle recipient, and in a five-agent team most of those runs made no tool
	 * call: a leader copied on reviews woke for each to write "nothing for me to decide". A name
	 * also in `to` stays there (asked beats told); the caller itself falls away.
	 */
	function ccTargets(call: ActionCall, asked: ReadonlyArray<Target & { ok: true }>): Array<Target & { ok: true }> | string {
		const raw = call.params.cc?.trim() ?? "";
		if (!raw) return [];
		const peers = rt.readPeers();
		// A session name may itself hold a comma: the whole of `cc` naming one agent wins.
		const whole = raw.includes(",") ? resolveTarget(raw, call.me, peers) : null;
		const names = whole?.ok ? [raw] : raw.split(",").map((n) => n.trim()).filter(Boolean);
		const copies: Array<Target & { ok: true }> = [];
		for (const name of names) {
			if (name.replace(/^@/, "").toLowerCase() === call.me.callsign) continue;
			const target = resolveTarget(name, call.me, peers);
			if (!target.ok) return `cc: ${target.reason} Nothing was sent.`;
			if (asked.some((t) => t.peer.id === target.peer.id) || copies.some((t) => t.peer.id === target.peer.id)) continue;
			copies.push(target);
		}
		return copies;
	}

	function sendAction(call: ActionCall): ToolResult {
		// Only copies: a note several teammates should have, that none has to act on.
		const ccOnly = !call.params.to?.trim() && pathsOf(call.params).length === 0 && Boolean(call.params.cc?.trim());
		const targets = ccOnly ? (call.message ? [] : `"send" needs a \`message\``) : sendTargets(call);
		if (typeof targets === "string") return fail(targets);
		const copies = ccTargets(call, targets);
		if (typeof copies === "string") return fail(copies);
		const everyone = [...targets, ...copies];
		if (everyone.length === 0) return fail("that is you — a message to yourself would arrive as your own turn");
		if (everyone.length > GROUP_CAP) {
			return fail(`\`to\` and \`cc\` name ${everyone.length} agents, and one message goes to at most ${GROUP_CAP}. Nothing was sent. To tell the whole team: telecom({ action: "broadcast", message: "…" }).`);
		}
		if (call.params.unblocks === true && targets.length === 0) {
			const names = copies.map((t) => t.peer.callsign).join(", ");
			return fail(`\`unblocks\` ends the wait of whom \`to\` names, and a cc is information only. Nothing was sent. If this is what they wait for: telecom({ action: "send", to: "${names}", message: "…", unblocks: true }).`);
		}
		const defer = call.params.interrupt === false;
		const shared: Partial<Envelope> = {
			...(everyone.length > 1 ? { group: everyone.map((t) => t.peer.callsign) } : {}),
			...(copies.length > 0 ? { cc: copies.map((t) => t.peer.callsign) } : {}),
		};
		// What the sender says of its timing and of a wait concerns whom it asks; a copy is passive.
		const asking: Partial<Envelope> = {
			...shared,
			...(defer ? { defer: true as const } : {}),
			...(call.params.unblocks === true ? { unblocks: true as const } : {}),
		};
		const telling: Partial<Envelope> = { ...shared, fyi: true };
		const reached: string[] = [];
		const shown: string[] = [];
		const sent: Reached[] = [];
		const failed: string[] = [];
		const reasons: string[] = [];
		for (const [i, target] of everyone.entries()) {
			const fyi = i >= targets.length;
			const delivery = call.net.deliver(rt.envelope(target.peer.id, "message", call.message, fyi ? telling : asking));
			if (!delivery.ok) {
				failed.push(target.peer.callsign);
				reasons.push(delivery.reason);
				continue;
			}
			rt.noteContact(target.peer.id);
			if (call.params.unblocks === true && !fyi) note(unblockedAt, target.peer.id);
			reached.push(target.peer.callsign);
			const hint = stateHint(target.peer, call.me, rt.peers, { deferred: defer, fyi });
			shown.push(`${fyi ? "cc " : ""}${targetName(target)} (${hint})`);
			sent.push({ to: target.peer.callsign, ...(target.via ? { via: target.via } : {}), hint, ...(fyi ? { cc: true as const } : {}) });
		}
		const only = everyone.length === 1 && targets.length === 1 ? targets[0] : undefined;
		if (only) return reached.length > 0 ? ok<SendDetails>(`sent to ${shown[0]}`, { to: only.peer.callsign, sent }) : fail(reasons[0] ?? "not delivered");
		if (reached.length === 0) return fail(`not delivered to anyone: ${reasons.join("; ")}`, { failed });
		const missed = failed.length > 0 ? `\nNot delivered to ${failed.join(", ")}: ${reasons.join("; ")}` : "";
		// That each recipient sees the others is said once per context.
		const seen = rt.firstTime("send-group") ? " Each sees who else got it." : "";
		return ok<SendDetails>(`sent to ${shown.join("; ")}.${seen}${missed}`, { reached, failed, sent });
	}

	/**
	 * Whom an ask goes to. Each ask has its own handle and answer, so it goes to one agent; several
	 * in `to` are refused with the call for each. Read as one name, the list was refused as "no live
	 * agent answers to \"alpha, bravo\". In this project: alpha, bravo", which named the very agents.
	 */
	function askTarget(call: ActionCall): Target {
		// Resolved as `send` resolves several: duplicates, the caller itself and a stray comma fall
		// away, an unknown name is refused as such, and one agent left is simply asked.
		if (!call.params.to?.includes(",")) return messageTarget(call);
		const targets = sendTargets(call);
		if (typeof targets === "string") return { ok: false, reason: targets };
		const [first] = targets;
		if (targets.length === 1 && first) return first;
		const names = targets.map((t) => t.peer.callsign);
		const each = names.map((n) => `telecom({ action: "ask", to: "${n}", message: "…" })`).join(", ");
		return {
			ok: false,
			reason: `an ask goes to one agent, and each answer comes back on its own handle. Nothing was sent. Ask each: ${each}. For one message they all read: telecom({ action: "send", to: "${names.join(", ")}", message: "…" }).`,
		};
	}

	/**
	 * Deliver an ask and return: nothing waits on the answer (`ledger.ts`). It arrives as a reply
	 * message, which wakes this agent; if none comes within the timeout, it is told, passively.
	 */
	function askAction(call: ActionCall): ToolResult {
		const target = askTarget(call);
		if (!target.ok) return fail(target.reason);
		// Agents wrote `ask` with `cc` in every long session (a question to the lead, its reviewer
		// copied), and each was refused and written out again. A copy is what it is for a `send`:
		// information, never a wake-up. The answer still comes back to the asker alone.
		const copies = ccTargets(call, [target]);
		if (typeof copies === "string") return fail(copies);
		if (copies.length >= GROUP_CAP) {
			return fail(`\`to\` and \`cc\` name ${copies.length + 1} agents, and one message goes to at most ${GROUP_CAP}. Nothing was sent. Copy fewer, or ask without \`cc\`.`);
		}
		const { me, net, params, message } = call;
		const peer = target.peer;
		const peers = rt.readPeers();
		if (blockedOnMe(me, peer, peers)) {
			// The parent (or a foreground ancestor further up) is inside its `subagent` tool call,
			// waiting for this very run: it reads the ask only after this run ends, when the answer
			// can no longer help it.
			const parent = parentOf(me, peers);
			const who = parent?.id === peer.id ? "your parent session" : "above you in a chain of foreground subagents";
			return fail(
				`${peer.callsign} is ${who}, and it is blocked waiting for your run to end, so it cannot read an ask until you finish. Decide yourself and state the assumption in your final answer, or end your run with the question. If you have pi-subagents' contact_supervisor tool, it reaches ${parent?.callsign ?? "your parent"} mid-run: contact_supervisor({ reason: "need_decision", message: "…" }).`,
			);
		}
		const requested = params.timeoutSec && params.timeoutSec > 0 ? params.timeoutSec * 1000 : rt.cfg.askTimeoutMs;
		const timeoutMs = Math.min(requested, MAX_ASK_TIMEOUT_MS);
		const capped = cappedNote(requested, timeoutMs);
		// `async`: an older peer would otherwise read it as an ask whose sender is blocked.
		const env = rt.envelope(peer.id, "ask", message, { async: true });
		const sent = net.deliver(env);
		if (!sent.ok) return fail(sent.reason);
		// Tracked after delivery: an answer is drained on a later tick, never within this call.
		rt.ledger.track(env.id, { to: peer.id, toCallsign: peer.callsign, text: message }, timeoutMs);
		rt.noteContact(peer.id);
		// How an ask works is said once per context; the handle and the peer's state every time.
		// A capped timeout is said every time: it is about this call.
		const seconds = Math.round(timeoutMs / 1000);
		const how = rt.firstTime("ask")
			? `\nCarry on with other work: the answer arrives as a message and wakes you; if none comes within ${seconds}s${capped}, you are told.`
			: capped
				? `\nOpen for ${seconds}s${capped}.`
				: "";
		const hint = stateHint(peer, me, rt.peers);
		const { copied, missed } = copyAsk(call, peer.callsign, copies);
		const told = copied.map((c) => `; cc ${c.to} (${c.hint})`).join("");
		const lost = missed.length > 0 ? `\nThe ask was sent, but not its copy to ${missed.map((m) => `${m.to}: ${m.reason}`).join("; ")}` : "";
		return ok<AskDetails>(`asked ${targetName(target)} (${hint}) — handle ${env.id}${told}${how}${lost}`, {
			to: peer.callsign,
			askId: env.id,
			...(target.via ? { via: target.via } : {}),
			hint,
			...(copied.length > 0 ? { copied } : {}),
			...(missed.length > 0 ? { failed: missed.map((m) => m.to) } : {}),
		});
	}

	/**
	 * An ask's copies (`cc`), each an ordinary `cc` message, which every telecom version on the wire
	 * reads. It says who answers: a question with nothing else said invites everyone who reads it.
	 */
	function copyAsk(call: ActionCall, asked: string, copies: ReadonlyArray<Target & { ok: true }>): { copied: Reached[]; missed: Array<{ to: string; reason: string }> } {
		const copied: Reached[] = [];
		const missed: Array<{ to: string; reason: string }> = [];
		const text = `${call.message}\n\n(An ask to ${asked}, who answers ${call.me.callsign}.)`;
		const cc = copies.map((c) => c.peer.callsign);
		for (const { peer } of copies) {
			const sent = call.net.deliver(rt.envelope(peer.id, "message", text, { group: [asked, ...cc], cc, fyi: true }));
			if (!sent.ok) {
				missed.push({ to: peer.callsign, reason: sent.reason });
				continue;
			}
			rt.noteContact(peer.id);
			copied.push({ to: peer.callsign, hint: stateHint(peer, call.me, rt.peers, { fyi: true }), cc: true });
		}
		return { copied, missed };
	}

	function replyAction(call: ActionCall): ToolResult {
		const { me, net, params, message } = call;
		if (!message) return fail('"reply" needs a `message`');
		if (params.cc?.trim()) {
			return fail(`\`cc\` goes with send and ask: a reply goes to whom asked. Nothing was sent. Reply without it, then tell the others: telecom({ action: "send", to: "${params.cc.trim()}", message: "…" }), or use send with to and cc instead of reply.`);
		}
		const outstanding = rt.ledger.inbound();
		let askId = params.askId?.trim() ?? "";
		if (!askId && params.to?.trim()) {
			// `to` names whom the reply is for: the one ask that peer has waiting, never another
			// peer's that happens to be the only one open.
			const target = resolveTarget(params.to, me, rt.readPeers());
			if (!target.ok) return fail(target.reason);
			const theirs = outstanding.filter((a) => a.from === target.peer.id);
			if (theirs.length > 1) return fail(`which ask? ${target.peer.callsign} has ${theirs.length} waiting. Pass askId: ${listAsks(theirs)}`);
			const only = theirs[0];
			if (only) askId = only.id;
			else {
				// No ask of theirs is open: what the model wants is for them to read this, so it goes
				// as a message rather than coming back refused.
				const sent = sendAction(call);
				if (sent.isError) return sent;
				const text = sent.content[0]?.text ?? "";
				return ok<SendDetails>(`no ask from ${target.peer.callsign} was waiting, so this went as a message: ${text}`, { ...(sent.details as unknown as SendDetails), asMessage: true });
			}
		}
		if (!askId && outstanding.length === 1) askId = (outstanding[0] as InboundAsk).id;
		if (!askId) {
			return fail(
				outstanding.length === 0
					? "no inbound ask is waiting — use send for an ordinary message"
					: `which ask? Pass askId: ${listAsks(outstanding)}`,
			);
		}
		const ask = outstanding.find((a) => a.id === askId);
		// The handle of an ask this agent sent, not one asked of it: models reply on their own ask's
		// handle to tell its peer more. What they want is for the peer to read it, so it goes as a
		// message to whom the ask went.
		const own = ask ? null : rt.ledger.sentTo(askId);
		const named = own && params.to?.trim() ? resolveTarget(params.to, me, rt.readPeers()) : null;
		if (own && (!named || (named.ok && named.peer.id === own.to))) {
			// By its id: the callsign may be another session's by now.
			if (!rt.readPeers().some((p) => p.id === own.to)) {
				return fail(`"${askId}" is your own ask to ${own.toCallsign}, who is gone — their session ended, so nothing was sent. telecom({ action: "board" }) shows who is here.`);
			}
			const sent = sendAction({ ...call, params: { ...params, to: own.to } });
			if (sent.isError) return sent;
			return ok<SendDetails>(`"${askId}" is your own ask to ${own.toCallsign}, so this went to them as a message: ${sent.content[0]?.text ?? ""}`, {
				...(sent.details as unknown as SendDetails),
				asMessage: true,
			});
		}
		let to: Presence | undefined;
		if (ask) {
			to = rt.readPeers().find((p) => p.id === ask.from);
			if (!to) {
				rt.ledger.resolveInbound(askId);
				rt.updateStatus();
				return fail(`${ask.fromCallsign} is gone — their session ended before your reply`);
			}
		} else if (params.to) {
			// An answer to an ask this session no longer tracks (it was reloaded, or it expired).
			const target = resolveTarget(params.to, me, rt.readPeers());
			if (!target.ok) return fail(target.reason);
			to = target.peer;
		} else {
			return fail(
				`no inbound ask has the handle "${askId}". ${
					outstanding.length
						? `Waiting: ${listAsks(outstanding)}.`
						: `None is waiting: it was answered, withdrawn, or asked of this session before it restarted. To answer anyway, name the asker: telecom({ action: "reply", askId: "${askId}", to: "…", message: "…" }).`
				}`,
			);
		}
		const sent = net.deliver(rt.envelope(to.id, "answer", message, { answerTo: askId, ...(params.unblocks === true ? { unblocks: true as const } : {}) }));
		if (!sent.ok) return fail(sent.reason);
		// A failed delivery leaves the handle available for a retry, including inferred replies.
		rt.ledger.resolveInbound(askId);
		rt.noteContact(to.id);
		note(answeredAt, to.id);
		if (params.unblocks === true) note(unblockedAt, to.id);
		rt.updateStatus();
		return ok<ReplyDetails>(`replied to ${to.callsign}`, { to: to.callsign, askId });
	}

	function broadcastAction({ me, net, params, message }: ActionCall): ToolResult {
		if (!message) return fail('"broadcast" needs a `message`');
		const scope = params.scope ?? "project";
		const peers = scope === "machine" ? rt.readPeers().filter((p) => p.id !== me.id) : rt.team(rt.readPeers());
		if (peers.length === 0) return fail(`no other agent is live ${scope === "machine" ? "on this machine" : "in this project"}`);
		const paths = pathsOf(params);
		const { reached, failed } = rt.deliverEach(net, peers, "broadcast", message, paths.length > 0 ? { paths } : {});
		if (reached.length > 0) rt.logEntry("broadcast", broadcastText(message, paths), paths);
		const about = paths.length > 0 ? ` — about ${paths.join(", ")}: agents working there get it now, the rest at their next prompt` : "";
		return ok<BroadcastDetails>(`broadcast to ${deliveryReport(reached, failed)}${about}`, { reached, failed });
	}

	/**
	 * Peers' claims that overlap `patterns`. Claims conflict where both bind in one checkout: a claim
	 * naming its checkout binds there, any other in every checkout its owner works in (where it
	 * started, and where its edits landed). In separate checkouts they are only worth a note (the
	 * files are separate until the merge). This agent's lineal family never conflicts: a subagent
	 * may claim part of its parent's claim, and the other way round.
	 */
	function claimConflicts(
		me: Presence,
		patterns: readonly Scoped[],
		now: number,
	): { conflicts: Conflict[]; lanes: LaneOverlap[] } {
		const conflicts: Conflict[] = [];
		const lanes: LaneOverlap[] = [];
		const peers = rt.readPeers();
		const family = lineOf(me, peers);
		const mineIn = rt.awareness.checkoutsOf(me);
		for (const peer of rt.team(peers)) {
			if (family.has(peer.id)) continue;
			const theirsIn = rt.awareness.checkoutsOf(peer);
			for (const theirs of peer.claims) {
				if (theirs.expiresAt <= now) continue;
				const pattern = laneRelativePattern(theirs.pattern, theirs.checkout ?? peer.projectRoot);
				const where = theirs.checkout ? [theirs.checkout] : [...theirsIn];
				for (const mine of patterns) {
					const relative = laneRelativePattern(mine.pattern, mine.checkout ?? me.projectRoot);
					const shown = { mine: claimShown(mine), theirs: claimShown(theirs), ...(theirs.note ? { note: theirs.note } : {}) };
					if (pattern === null || relative === null) {
						// Outside the repository there is one copy, and no lanes: two claims there that
						// overlap always conflict. An outside claim never overlaps one inside.
						if (pattern === null && relative === null && claimsOverlap(mine.pattern, theirs.pattern, me.projectRoot)) {
							conflicts.push({ mine: claimKey(mine), scoped: true, relative: mine.pattern, owner: peer, theirs: theirs.pattern, shown });
						}
						continue;
					}
					if (!claimsOverlap(relative, pattern, me.projectRoot)) continue;
					const shared = where.some((c) => (mine.checkout ? c === mine.checkout : mineIn.has(c)));
					// A whole worktree claimed in another checkout is that copy, not repository paths.
					const wholeCopy = (c: Scoped) => c.checkout !== undefined && coversCheckout(c.pattern, c.checkout);
					if (!shared && (wholeCopy(theirs) || wholeCopy(mine))) continue;
					if (!shared) {
						lanes.push({
							mine: claimShown(mine),
							owner: peer.callsign,
							theirs: claimShown(theirs),
							relative: pattern,
							...(theirs.note ? { note: theirs.note } : {}),
							lane: laneName(laneIn(theirs.checkout ?? workingCheckout(peer), peer)),
						});
					} else conflicts.push({ mine: claimKey(mine), scoped: mine.checkout !== undefined, relative, owner: peer, theirs: theirs.pattern, ...(theirs.checkout ? { theirsIn: theirs.checkout } : {}), shown });
				}
			}
		}
		return { conflicts, lanes };
	}

	/**
	 * A claim pattern as it is stored: as given when it lies in the checkout this agent started in.
	 * An absolute path into another worktree of the repository (agents often start in the main
	 * checkout and work in one of their own) is stored relative to it, and binds in that checkout
	 * only: the agent named the copy it works on. A path outside the repository is stored absolute:
	 * it has one copy, which the claim covers wherever its owner works (teams keep notes and
	 * scripts beside the repository, and refusing claims there left them unguarded).
	 */
	function claimPattern(me: Presence, pattern: string): Scoped {
		// `~/x` is no path of the checkout, though it reads as a relative one.
		const written = absolutePattern(pattern, me.projectRoot);
		// Resolved as the guard resolves the paths it checks: a symlink or `~` names the same files.
		const path = canonicalPattern(pattern, me.projectRoot);
		if (!HOME_RELATIVE.test(pattern.trim()) && isWithin(written, me.projectRoot)) {
			// Through a symlink inside the checkout, no edit has the path as written: it is claimed as
			// what it leads to. Any other pattern is kept as the agent wrote it.
			if (absolutePattern(path, me.projectRoot) === written) return { pattern };
			if (isWithin(path, me.projectRoot)) return { pattern: displayPath(path, me.projectRoot) };
		}
		// A worktree named whole is that checkout. `placeOf` places a path by the folder it lies
		// in, which for a worktree's own folder is whatever holds it: outside the repository, so
		// the claim was refused as one over a checkout. Asked about a path inside it instead.
		const whole = rt.awareness.placeOf(join(path, ".git"), me);
		const place = whole?.checkout === path ? whole : rt.awareness.placeOf(path, me);
		if (!place) return { pattern: outsidePattern(path) };
		const rel = displayPath(path, place.checkout);
		return place.checkout === me.projectRoot ? { pattern: rel } : { pattern: rel, checkout: place.checkout };
	}

	/** Every checkout of the repository this agent knows to be in use: its own, and its teammates'. */
	function knownCheckouts(me: Presence): Set<string> {
		const all = new Set([me.projectRoot, ...rt.awareness.checkoutsOf(me)]);
		for (const peer of rt.team(rt.readPeers())) {
			all.add(peer.projectRoot);
			for (const c of rt.awareness.checkoutsOf(peer)) all.add(c);
		}
		return all;
	}

	/**
	 * A relative claim made by an agent that works in a worktree other than the checkout it started
	 * in binds in both, and holds back teammates working in the one it left. Say how to name the
	 * worktree: agents rarely type the full path unasked. Explained in full once per worktree (and
	 * again after a compaction); after that, only the call, since every claim would repeat it.
	 */
	function everywhereHint(me: Presence, unscoped: readonly string[]): string {
		if (unscoped.length === 0) return "";
		const here = rt.awareness.ownCheckout(me);
		if (here === me.projectRoot) return "";
		// Only worth its tokens when the claim can hold back a teammate working in another checkout.
		if (!rt.team().some((p) => workingCheckout(p) !== here)) return "";
		const relative = unscoped.map((p) => laneRelativePattern(p, me.projectRoot)).filter((p): p is string => p !== null);
		if (relative.length === 0) return "";
		const paths = listCall(relative.map((p) => join(here, p)));
		if (scopeExplained.get(here) === rt.compactions) return ` Only your worktree? Claim ${paths} instead.`;
		setBounded(scopeExplained, here, rt.compactions, SCOPES_EXPLAINED_CAP);
		return ` It binds in every checkout you work in, ${me.projectRoot} included. If your change is only in ${laneName(laneIn(here, me))}, claim it there instead: telecom({ action: "claim", paths: ${paths} }).`;
	}

	/**
	 * How to narrow a refused claim to the checkout this agent works in, when its owner's claim binds
	 * only because both agents started in the same checkout: they work in different worktrees.
	 */
	function scopeHint(me: Presence, conflicts: readonly Conflict[]): string {
		const here = rt.awareness.ownCheckout(me);
		if (here === me.projectRoot) return "";
		const apart = conflicts.filter((c) => !c.scoped && (c.theirsIn ?? workingCheckout(c.owner)) !== here);
		if (apart.length === 0) return "";
		const paths = [...new Set(apart.map((c) => join(here, c.relative)))];
		const owners = [...new Set(apart.map((c) => c.owner.callsign))];
		return ` You work in ${laneName(laneIn(here, me))} and ${owners.join(", ")} in another checkout: the claims meet only because a claim made with a relative path binds in every checkout its owner has worked in. If your change is only in yours, claim it there: telecom({ action: "claim", paths: ${listCall(paths)} }).`;
	}

	/**
	 * The locks among `names` this agent cannot take now: held by a rival (its lineal family shares,
	 * as with paths, and unlike a path claim a lock binds across lanes), or free with others in line
	 * before this agent (they take it within a moment; claiming it would jump the line).
	 */
	function lockConflicts(me: Presence, names: readonly string[], slots: number | undefined, now: number): Map<string, LockBlock> {
		const conflicts = new Map<string, LockBlock>();
		if (names.length === 0) return conflicts;
		const rivals = lockRivals(me);
		for (const name of names) {
			// A lock this agent holds is its own to claim again, whoever is in line for it: a holder
			// renewing it (for its next job) was told the lock was free and the first waiter's.
			if (me.claims.some((c) => c.expiresAt > now && sameResource(c.pattern, name))) continue;
			const holds = holdsOf(name, rivals, now, rt.awakeSince);
			const hold = holds[0];
			if (hold && !fitsBeside(slots, holds)) {
				const { peer, claim } = hold;
				const beside = holds.length > 1 ? ` and ${holds.slice(1).map((h) => h.peer.callsign).join(", ")}` : "";
				conflicts.set(name, {
					by: peer.callsign,
					held: true,
					text: `held by ${peer.callsign}${beside} since ${ago(claim.since, now)} (${holderState(peer, now)})${claim.note ? ` — ${claim.note}` : ""}`,
				});
				continue;
			}
			const first = nextInLine(name, [me, ...rivals], me.id, now);
			if (first && first.peer.id !== me.id) {
				conflicts.set(name, { by: first.peer.callsign, held: false, text: `${hold ? `shared by ${holds.map((h) => h.peer.callsign).join(", ")} with room for more` : "free"}, but ${first.peer.callsign} is first in line for it and takes it now` });
			}
		}
		return conflicts;
	}

	/**
	 * The teammates whose locks bind this agent: all but its lineal family. The last read, settled
	 * against the debounced team (`presentNow`): a holder whose record one read missed still holds
	 * its lock, and a waiter still has its place, so a claim never jumps either.
	 */
	function lockRivals(me: Presence): Presence[] {
		const present = rt.presentNow(rt.peers);
		const family = lineOf(me, present);
		return rt.team(present).filter((p) => !family.has(p.id));
	}

	/**
	 * Let a teammate go first in the lines for `locks` (`behind`): this agent takes the place right
	 * after it. Teams settle whose turn is next by what the jobs unlock, which a line in order of
	 * arrival cannot know, and an agent could only step back by leaving the line and joining at its
	 * end. A place is its time (`QueueEntry.since`), so every telecom version reads the move, and it only
	 * ever gets later: nobody gets ahead of a waiter this way. Returns the teammate and the lines this
	 * agent moved back in, or why not.
	 */
	function stepBehind(me: Presence, name: string, locks: readonly string[], now: number): { peer: Presence; moved: string[] } | string {
		if (locks.length === 0) return "`behind` is about the line for an @lock, and `paths` names none. Name the lock too, or leave `behind` out.";
		if ([me.callsign, me.id].includes(name.trim().replace(/^@/, "").toLowerCase())) return "`behind` names you. Name the teammate in line whom you let go first.";
		const target = resolveTarget(name, me, rt.readPeers());
		if (!target.ok) return `behind: ${target.reason}`;
		const { peer } = target;
		const mine = locks.filter((l) => me.claims.some((c) => c.expiresAt > now && sameResource(c.pattern, l)));
		if (mine.length > 0) {
			return `you hold ${mine.join(", ")}, so you are not in line for ${mine.length === 1 ? "it" : "them"}. To pass ${mine.length === 1 ? "it" : "them"} on to ${peer.callsign}, if it is in line: telecom({ action: "release", paths: ${listCall(mine)}, to: "${peer.callsign}" }).`;
		}
		const rivals = lockRivals(me);
		const placeOf = (lock: string): number | undefined => lineFor(lock, rivals).find((w) => w.peer.id === peer.id)?.since;
		// Whoever holds the lock is ahead of its whole line already.
		const missing = locks.filter((l) => placeOf(l) === undefined && !holdsOf(l, rivals, now, rt.awakeSince).some((h) => h.peer.id === peer.id));
		if (missing.length > 0) {
			return `${peer.callsign} is not in line for ${missing.join(", ")}, so there is no place behind it. Have it claim first: telecom({ action: "send", to: "${peer.callsign}", message: "claim ${missing.join(", ")}, I let you go first" }).`;
		}
		const moved: string[] = [];
		for (const lock of locks) {
			const theirs = placeOf(lock);
			if (theirs === undefined) continue;
			const place = me.queued?.find((q) => sameResource(q.pattern, lock));
			if (place && place.since <= theirs) {
				place.since = theirs + 1;
				moved.push(lock);
			} else if (!place && (me.queued?.length ?? 0) < QUEUED_CAP) {
				// Joining now is behind it anyway, but for two claims in one millisecond.
				me.queued = [...(me.queued ?? []), { pattern: lock, since: Math.max(now, theirs + 1) }];
			}
		}
		return { peer, moved };
	}

	/** Put this agent in line for `names` (or keep its place); what it is told about each. */
	function joinLines(
		me: Presence,
		names: readonly string[],
		conflicts: ReadonlyMap<string, LockBlock>,
		slots: number | undefined,
		now: number,
	): { queued: string[]; full: string[]; text: string[] } {
		const queued: string[] = [];
		const full: string[] = [];
		const line = me.queued ?? [];
		for (const name of names) {
			const place = line.find((q) => sameResource(q.pattern, name));
			if (!place) {
				if (line.length >= QUEUED_CAP) {
					full.push(name);
					continue;
				}
				line.push({ pattern: name, since: now, ...(slots ? { slots } : {}) });
			} else if (slots) place.slots = slots;
			queued.push(name);
		}
		if (line.length > 0) me.queued = line;
		const everyone = [me, ...lockRivals(me)];
		const text = queued.map((name) => {
			const order = lineFor(name, everyone).map((w) => w.peer);
			const ahead = order.slice(0, Math.max(0, order.findIndex((p) => p.id === me.id))).map((p) => p.callsign);
			// Every time: it is not held. Once per context: that waiting needs no polling, and the way out.
			const how = rt.firstTime("queue")
				? ` You get it, and are woken, when it frees, so there is nothing to poll. Leave the line with telecom({ action: "release", paths: ["${name}"] }), or let a teammate in it go first: claim again with \`behind\` naming them.`
				: " You are woken when it is.";
			return `queued for ${name}${conflicts.has(name) ? `, ${conflicts.get(name)?.text}` : ""}${ahead.length > 0 ? `; ahead of you: ${ahead.join(", ")}` : ""}. Not yours yet.${how}`;
		});
		if (full.length > 0) {
			text.push(`Not queued for ${full.join(", ")}: you are already in line for ${QUEUED_CAP} locks. Leave one first: telecom({ action: "release", paths: ["…"] }).`);
		}
		return { queued, full, text };
	}

	/** Sort what a claim asked for: lock names, path patterns as stored, and what is refused as written. */
	function sortClaim(me: Presence, asked: readonly string[]): ClaimRequest {
		const request: ClaimRequest = { patterns: [], scopes: new Map(), wide: [], literal: [], badNames: [], negated: [] };
		const { patterns } = request;
		const checkouts = knownCheckouts(me);
		for (const raw of asked) {
			if (NEGATED.test(raw)) {
				request.negated.push(raw);
				continue;
			}
			if (isResource(raw)) {
				const name = raw.trim();
				if (!isResourceName(name)) request.badNames.push(raw);
				else if (!patterns.includes(resourceKey(name))) patterns.push(resourceKey(name));
				continue;
			}
			const scoped = claimPattern(me, raw);
			const outside = isOutsideClaim(scoped.pattern, me.projectRoot);
			// An outside claim over a checkout would hold back edits in it that its claims govern.
			if (outside && [...checkouts].some((c) => claimsOverlap(scoped.pattern, c, me.projectRoot))) request.wide.push(raw);
			else if (outside && namesGlobLiterally(scoped.pattern)) request.literal.push(raw);
			else if (!patterns.includes(claimKey(scoped))) {
				patterns.push(claimKey(scoped));
				if (scoped.checkout) request.scopes.set(claimKey(scoped), scoped);
			}
		}
		return request;
	}

	/**
	 * Why paths a teammate's claim holds back were not claimed, and whom to ask. The same refusal
	 * again within `CLAIM_RETRY_WINDOW_MS` is a blind retry, and is told that nothing has changed.
	 */
	function heldRefusal(me: Presence, conflicts: readonly Conflict[], now: number): string {
		if (conflicts.length === 0) return "";
		const held = new Set(conflicts.map((c) => c.mine));
		const owners = [...new Set(conflicts.map((c) => c.owner.callsign))];
		// The owners' claims are part of the key: one that was narrowed since is news, and a retry
		// after it is not blind.
		const blocking = conflicts.map((c) => `${c.owner.callsign}\u0002${c.theirs}\u0002${c.theirsIn ?? ""}`);
		const key = `${[...held].sort().join("\u0000")}\u0001${[...new Set(blocking)].sort().join("\u0000")}`;
		const repeated = lastClaimRefusal?.key === key && now - lastClaimRefusal.at < CLAIM_RETRY_WINDOW_MS;
		lastClaimRefusal = { key, at: now };
		return `${conflicts.map((c) => overlapClause(c.shown.mine, c.owner.callsign, c.shown.theirs, c.shown.note)).join("; ")}. ${
			repeated ? `Nothing has changed since this was last refused: retrying will not help. ` : ""
		}Ask ${owners.join(" or ")} to release or split it — telecom({ action: "ask", to: "${owners[0]}", message: "…" }) — or pick other work.${scopeHint(me, conflicts)}`;
	}

	/** Check the locks a claim asks for: those this agent cannot take now, and those `queue: false` leaves free. */
	function checkLocks(me: Presence, locks: readonly string[], queue: boolean, slots: number | undefined, now: number): LockCheck {
		const held = lockConflicts(me, locks, slots, now);
		const busy = locks.filter((l) => held.has(l));
		// Without a line to stand in, several locks are taken together or not at all: an agent that
		// asks for a lane and its runtime wants both, and each time it got one of two it released it
		// seconds later, having held up whoever claimed it meanwhile. A lock it holds is renewed.
		const free = locks.filter((l) => !held.has(l));
		const holds = (pattern: string): boolean => me.claims.some((c) => c.pattern === pattern && c.expiresAt > now);
		const leftFree = !queue && busy.length > 0 ? free.filter((l) => !holds(l)) : [];
		return { held, busy, free, leftFree };
	}

	/**
	 * The claims this agent holds that claiming `path` takes the place of: the same one, made again;
	 * else the same path claimed another way. Naming one checkout narrows a claim made for all, as
	 * `everywhereHint` advises, and claiming it for all takes in the checkouts it binds in. The same
	 * path in another worktree is another claim.
	 */
	function replacedBy(me: Presence, path: Scoped): Claim[] {
		const same = me.claims.filter((c) => c.pattern === path.pattern);
		const exact = same.filter((c) => c.checkout === path.checkout);
		if (path.checkout) return exact.length > 0 ? exact : same.filter((c) => !c.checkout);
		const everywhere = rt.awareness.checkoutsOf(me);
		return same.filter((c) => !c.checkout || everywhere.has(c.checkout));
	}

	/** Store the path claims granted. What each replaces is judged by what was held before the call. */
	function writePathClaims(me: Presence, paths: readonly Scoped[], note: string, tie: ProcessTie, now: number): void {
		const replaced = paths.map((path) => ({ path, prior: replacedBy(me, path) }));
		const gone = new Set(replaced.flatMap((r) => r.prior));
		me.claims = me.claims.filter((c) => !gone.has(c));
		for (const { path, prior: [prior] } of replaced) {
			const { pattern, checkout } = path;
			me.claims.push({ pattern, since: now, expiresAt: now + rt.cfg.claimTtlMs, ...(note ? { note } : {}), ...(checkout ? { checkout } : {}), ...tie.tied(prior) });
		}
	}

	/** Store the locks granted and leave their lines; returns those this agent already held (renewed). */
	function writeLocks(me: Presence, locks: readonly string[], note: string, tie: ProcessTie, slots: number | undefined, now: number): string[] {
		const renewed: string[] = [];
		const rivals = lockRivals(me);
		for (const name of locks) {
			// Claiming a lock again renews it and keeps its `since`: that decides a race, and says how
			// long it has been held. Edits never renew a lock; only this does. An expired claim stays
			// in the record until the heartbeat, but holds nothing: claiming after it is a new claim,
			// or its old `since` would beat the waiter who took the lock meanwhile.
			const prior = me.claims.find((c) => c.pattern === name && c.expiresAt > now);
			if (prior) renewed.push(name);
			const why = note || prior?.note;
			// Shared with others now, it stays shared: taken back for itself, it would throw one of them out.
			const shared = prior?.slots !== undefined && holdsOf(name, rivals, now, rt.awakeSince).length > 0;
			const seats = shared ? Math.max(prior.slots ?? 1, slots ?? 1) : (slots ?? prior?.slots);
			me.claims = me.claims.filter((c) => c.pattern !== name);
			me.claims.push({ pattern: name, since: prior?.since ?? now, expiresAt: now + rt.cfg.claimTtlMs, ...(why ? { note: why } : {}), ...(prior ? { renewedAt: now } : {}), ...(seats && seats > 1 ? { slots: seats } : {}), ...tie.tied(prior) });
			me.handing = me.handing?.filter((h) => !sameResource(h.pattern, name));
			// Claimed again after its process exited: it is kept for the next job (`releaseExited`).
			rt.exitGrace.delete(name);
			me.queued = me.queued?.filter((q) => !sameResource(q.pattern, name));
		}
		if (me.queued?.length === 0) delete me.queued;
		if (!me.handing?.length) delete me.handing;
		return renewed;
	}

	/**
	 * The line for the path claims made: what they last for, lane overlaps, and where a relative claim
	 * binds. How a claim works is said once per context (`Runtime.firstTime`): on every call it was
	 * most of what `claim` returned. What this claim lasts for is said every time.
	 */
	function pathsLine(context: ClaimContext, granted: readonly string[], unscoped: readonly string[], overlaps: readonly LaneOverlapGroup[]): string {
		const { me, note, tie, ttl, shown } = context;
		// Made again without a pid, a claim keeps the process it had: say so, or the agent reads the TTL.
		const carried = new Map<number, string[]>();
		if (tie.pid === undefined) {
			for (const p of granted) {
				const held = claimPid(me, p);
				if (held !== undefined) carried.set(held, [...(carried.get(held) ?? []), shown(p)]);
			}
		}
		const still = [...carried]
			.map(([held, names]) => (names.length === granted.length ? ` Still kept while process ${held} runs.` : ` ${names.join(", ")}: still kept while process ${held} runs.`))
			.join("");
		const how = rt.firstTime("claim")
			? ` Peers editing there are held back and you are told. Release with telecom({ action: "release" }) when done; ${tie.pid !== undefined ? `kept while process ${tie.pid} runs` : `idle claims expire after ${ttl} min`}.${still}`
			: tie.pid !== undefined
				? ` Kept while process ${tie.pid} runs.`
				: still;
		const overlap =
			overlaps.length > 0
				? ` Note: ${laneOverlapText(overlaps)}. Your checkouts are separate, so both claims stand, but the work meets when the branches merge; agree on one owner if it may conflict.`
				: "";
		return `claimed ${granted.map(shown).join(", ")}${note ? ` — ${note}` : ""}.${how}${overlap}${everywhereHint(me, unscoped)}`;
	}

	/** The lines for the locks taken and renewed: whose they are now, and for how long. */
	function lockLines(context: ClaimContext, taken: readonly string[], kept: readonly string[]): string[] {
		const { me, note, tie, ttl } = context;
		const lines: string[] = [];
		if (taken.length > 0) {
			const shared = [...new Set(taken.map((l) => me.claims.find((c) => c.pattern === l)?.slots))].filter((n) => n !== undefined);
			const held = `claimed ${taken.join(", ")}${shared.length > 0 ? ` (${shared.join(", ")} slots, shared with whoever claims it with slots too)` : ""}${note ? ` — ${note}` : ""}: `;
			if (tie.pid !== undefined) {
				lines.push(
					`${held}yours while process ${tie.pid} runs${
						rt.firstTime("lock-pid")
							? `. When it exits, the lock is released: at once if you are idle, and ${rt.exitGraceText()} later if you are working, so a next job can keep it (claim it again with that job's pid). Others who claim it wait in line.`
							: "."
					}`,
				);
			} else {
				lines.push(
					`${held}yours until you release it${
						rt.firstTime("lock")
							? ` — telecom({ action: "release", paths: ${listCall(taken)} }) — and others who claim it wait in line. It stays yours while you are working; once you are idle, it lapses ${ttl} min after you claimed it unless you claim it again (\`pid\` keeps it while a background job runs).`
							: "."
					}`,
				);
			}
		}
		// Each renewed lock with what it now lasts for: a lock made again without a pid keeps a process
		// that still runs (`ProcessTie.tied`).
		const byPid = new Map<number | undefined, string[]>();
		for (const l of kept) byPid.set(claimPid(me, l), [...(byPid.get(claimPid(me, l)) ?? []), l]);
		for (const [held, names] of byPid) {
			lines.push(`renewed ${names.join(", ")}: ${held !== undefined ? `yours while process ${held} runs` : `yours for another ${ttl} min`}.`);
		}
		return lines;
	}

	/**
	 * Claim paths and `@name` locks. A path claim binds where its checkout says (`claimConflicts`), and
	 * one a teammate's claim holds back is refused; a lock binds across lanes, and one held puts this
	 * agent in line (`joinLines`) unless `queue: false`. A refused pattern never costs the others.
	 */
	function claimAction({ me, params, message }: ActionCall): ToolResult {
		const asked = pathsOf(params);
		if (asked.length === 0) return fail('"claim" needs `paths` — project-relative paths or globs, or a lock name such as "@cargo"');
		const request = sortClaim(me, asked);
		const { patterns, scopes } = request;
		const scopedOf = (key: string): Scoped => scopes.get(key) ?? { pattern: key };
		const shown = (pattern: string): string => (isResource(pattern) ? pattern : claimShown(scopedOf(pattern)));
		// Like a held path below, a refused pattern does not cost the others.
		const away = asWrittenRefusal(request);
		const asWritten = [...request.wide, ...request.literal, ...request.badNames, ...request.negated];
		if (patterns.length === 0) return fail(away, { refused: asWritten });
		const now = Date.now();
		const tie = processTie(params.pid, now);
		const queue = params.queue !== false;
		const slots = params.slots !== undefined && params.slots > 1 ? params.slots : undefined;
		let behind: { peer: Presence; moved: string[] } | undefined;
		if (params.behind?.trim()) {
			const step = queue ? stepBehind(me, params.behind, patterns.filter(isResource), now) : "`behind` gives you a place in line, and queue: false asks for none. Leave one of them out.";
			if (typeof step === "string") return fail(`${step} Nothing was changed.`);
			behind = step;
		}
		// A held path does not cost the free ones: models that got an all-or-nothing refusal tended
		// to drop the whole claim and edit unclaimed.
		const paths = patterns.filter((p) => !isResource(p));
		const { conflicts, lanes } = claimConflicts(me, paths.map(scopedOf), now);
		const held = new Set(conflicts.map((c) => c.mine));
		const locks = checkLocks(me, patterns.filter(isResource), queue, slots, now);
		const fit = fitClaims(
			me,
			new Set(patterns.flatMap((p) => replacedBy(me, scopedOf(p)))),
			locks.free.filter((l) => !locks.leftFree.includes(l)),
			paths.filter((p) => !held.has(p)),
		);
		// A held lock is waited for unless the call says not to: nearly every refusal was followed
		// by the same claim with `queue: true`, and agents that skipped it negotiated by message.
		const line = queue ? joinLines(me, locks.busy, locks.held, slots, now) : null;
		const refused = [...held, ...(line ? line.full : locks.busy), ...locks.leftFree, ...fit.over].map((p) => scopedOf(p).pattern).concat(asWritten);
		const refusal = [heldRefusal(me, conflicts, now), line ? "" : noQueueRefusal(locks)].filter(Boolean).join("\n");
		const full = fit.over.length > 0 ? capRefusal(fit, shown) : "";
		const queuedText = line?.text ?? [];
		if (fit.paths.length === 0 && fit.locks.length === 0 && (line?.queued.length ?? 0) === 0) {
			return fail([refusal, full, away, ...queuedText].filter(Boolean).join("\n"), { refused });
		}
		// Stored without closing punctuation (a clip "…" stays): it is quoted mid-sentence elsewhere.
		const note = message ? clip(message, CLAIM_NOTE_CAP).replace(/[\s.!?]+$/, "") : "";
		writePathClaims(me, fit.paths.map(scopedOf), note, tie, now);
		const renewed = writeLocks(me, fit.locks, note, tie, slots, now);
		rt.publish();
		// Another session may have taken a free lock at this same moment: the earlier claim keeps it,
		// and this one goes first in line.
		const lost = fit.locks.length > 0 ? waiting.settleRaces(rt.readPeers()) : [];
		rt.updateStatus();
		const taken = fit.locks.filter((l) => !lost.includes(l) && !renewed.includes(l));
		const kept = renewed.filter((l) => !lost.includes(l));
		// Logged once the races are settled: a lock lost at once was never held. A renewal is not
		// logged: the holder and its `since` stay the same, and the entry that ends the hold (a
		// release, an expiry, a handoff) says when it ended, so one per renewal would only bury
		// what teammates need under a line every few minutes for as long as a build runs.
		const claimed = [...fit.paths, ...taken];
		if (claimed.length > 0) rt.logEntry("claim", `claimed ${claimed.map(shown).join(", ")}${note ? ` — ${note}` : ""}`, claimed.map((p) => scopedOf(p).pattern));
		const context: ClaimContext = { me, note, tie, ttl: rt.claimTtlMinutes(), shown };
		const overlaps = laneOverlapGroups(lanes);
		const lines: string[] = [];
		if (fit.paths.length > 0) lines.push(pathsLine(context, fit.paths, fit.paths.filter((p) => !scopes.has(p)), overlaps));
		lines.push(...lockLines(context, taken, kept));
		if (tie.ended.size > 0) {
			const pids = [...tie.ended];
			const one = pids.length === 1;
			lines.push(`${one ? "process" : "processes"} ${pids.join(", ")} had already exited, so ${one ? "it no longer holds this claim" : "they no longer hold these claims"}.`);
		}
		if (lost.length > 0) {
			lines.push(`${lost.join(", ")}: another agent took ${lost.length === 1 ? "it" : "them"} at the same moment, first. You are first in line, and woken when it frees.`);
		}
		if (tie.asked !== undefined && tie.pid === undefined && lines.length > 0) {
			lines.push(`pid ${tie.asked} is not running, so this is a normal claim: idle claims expire after ${context.ttl} min.`);
		}
		// Only where it still waits: stepping behind a waiter that does not respond can get it the lock.
		const moved = behind?.moved.filter((l) => line?.queued.includes(l)) ?? [];
		if (behind && moved.length > 0) lines.push(`moved behind ${behind.peer.callsign} in line for ${moved.join(", ")}.`);
		lines.push(...queuedText);
		// A claim for several locks that found one held takes the others and waits in line for it.
		// A job that needs them together then holds locks it cannot use, and whoever needs only
		// those waits behind an idle holder: in real sessions over a third of such claims were
		// undone by a release within minutes. Said once per context, like every how-it-works.
		if (taken.length > 0 && line && line.queued.length > 0 && rt.firstTime("partial-locks")) {
			lines.push(
				`You hold ${taken.join(", ")} while you wait in line for ${line.queued.join(", ")}. If your job needs them together, free what you hold until then, so nobody waits behind a lock you cannot use yet: telecom({ action: "release", paths: ${listCall(taken)} }).`,
			);
		}
		if (fit.paths.length > 0) {
			const stale = staleTaskHint(me, now);
			if (stale) lines.push(stale);
		}
		if (refusal) lines.push(`Not claimed: ${refusal}`);
		if (full) lines.push(`Not claimed: ${full}`);
		if (away) lines.push(`Not claimed: ${away}`);
		return ok<ClaimDetails>(lines.join("\n"), {
			claims: me.claims.map((c) => c.pattern),
			claimed: fit.paths.map(shown),
			...(taken.length > 0 ? { taken } : {}),
			...(kept.length > 0 ? { renewed: kept } : {}),
			...(refused.length > 0 ? { refused, notClaimed: claimRefusals(conflicts, locks, line?.full ?? null, fit, request, shown) } : {}),
			...(lanes.length > 0 ? { laneOverlaps: lanes.length, overlaps } : {}),
			...(line && line.queued.length > 0 ? { queued: line.queued, ...(behind ? { behind: behind.peer.callsign } : {}) } : {}),
			...(lost.length > 0 ? { lost } : {}),
		});
	}

	/** The claims a release of `path` gives up: the one it names exactly, else the same path claimed
	 *  another way (a relative path for a claim in one worktree, or a full path for one in all). */
	function releasedBy(me: Presence, path: Scoped): Claim[] {
		const same = me.claims.filter((c) => c.pattern === path.pattern);
		const exact = same.filter((c) => c.checkout === path.checkout);
		if (exact.length > 0) return exact;
		return path.checkout ? same.filter((c) => !c.checkout) : same;
	}

	function releaseAction({ me, params }: ActionCall): ToolResult {
		// A path is released as it was claimed: an absolute one into a worktree names its relative
		// pattern there.
		const named = pathsOf(params).map((p): Scoped => (isResource(p) ? { pattern: resourceKey(p) } : claimPattern(me, p)));
		const wanted = named.map((n) => n.pattern);
		const releasing = named.length === 0 ? me.claims : me.claims.filter((c) => named.some((n) => releasedBy(me, n).includes(c)));
		// Releasing a lock this agent only waits for leaves the line.
		const leaving = (me.queued ?? []).filter((q) => wanted.length === 0 || wanted.some((w) => sameResource(w, q.pattern)));
		if (releasing.length === 0 && leaving.length === 0) {
			// Nothing held is nothing to undo: a release "just in case" is harmless, not an error.
			if (me.claims.length === 0) return ok<ReleaseDetails>("you hold no claims — nothing to release", { released: [], claims: [] });
			// Nor is a lock that is no longer this agent's: it lapsed, went with its process or was
			// released before, and the agent only makes sure. Refused, it got a list of its other
			// claims back, none of which a lock's name could have meant.
			if (wanted.every(isResource)) {
				return ok<ReleaseDetails>(`you do not hold ${wanted.join(", ")} — nothing to release`, { released: [], claims: me.claims.map((c) => c.pattern) });
			}
			return fail(`none of those match your claims: ${me.claims.map((c) => c.pattern).join(", ")}`);
		}
		let next: Presence | undefined;
		if (params.to?.trim()) {
			const passed = passTo(me, params.to, releasing);
			if (typeof passed === "string") return fail(`${passed} Nothing was released.`);
			next = passed;
		}
		if (leaving.length > 0) {
			me.queued = (me.queued ?? []).filter((q) => !leaving.includes(q));
			if (me.queued.length === 0) delete me.queued;
		}
		const names = releasing.map(claimShown);
		let told: string[] = [];
		if (next) {
			rt.releaseClaims(me, releasing, `passed to ${next.callsign}`, next.id);
			rt.noteContact(next.id);
		} else if (names.length > 0) told = rt.releaseClaims(me, releasing);
		else rt.publish();
		const left = leaving.map((q) => q.pattern);
		const parts = [
			next ? `released ${names.join(", ")} to ${next.callsign}, who takes ${names.length === 1 ? "it" : "them"} now and is woken` : "",
			!next && names.length > 0 ? `released ${names.join(", ")}${told.length ? ` — told ${told.join(", ")}, who had been waiting` : ""}` : "",
			left.length > 0 ? `left the queue for ${left.join(", ")}` : "",
		].filter(Boolean);
		return ok<ReleaseDetails>(parts.join("; "), {
			released: names,
			...(left.length > 0 ? { leftQueue: left } : {}),
			...(told.length > 0 ? { told } : {}),
			...(next ? { passedTo: next.callsign } : {}),
			claims: me.claims.map((c) => c.pattern),
		});
	}

	/**
	 * Whom a release passes its locks to (`to`): a teammate already in line for every one of them.
	 * Agents settled the order among themselves ("yours next, before echo"), which the line could not
	 * follow, so they kept the lock in one name and told each other whose turn it was. Never someone
	 * who did not ask: it would hold a lock it does not know of. A string says why not.
	 */
	function passTo(me: Presence, to: string, releasing: readonly Claim[]): Presence | string {
		const target = resolveTarget(to, me, rt.readPeers());
		if (!target.ok) return target.reason;
		const { peer } = target;
		const paths = releasing.filter((c) => !isResource(c.pattern)).map((c) => c.pattern);
		const locks = releasing.filter((c) => isResource(c.pattern)).map((c) => c.pattern);
		if (locks.length === 0) return `\`to\` passes on an @lock you hold, and this names none.`;
		if (paths.length > 0) return `\`to\` passes on @locks only, and ${paths.join(", ")} ${paths.length === 1 ? "is a path" : "are paths"}. Name the locks: telecom({ action: "release", paths: ${listCall(locks)}, to: "${peer.callsign}" }).`;
		const present = rt.presentNow(rt.peers);
		const missing = locks.filter((l) => !lineFor(l, present).some((w) => w.peer.id === peer.id));
		if (missing.length === 0) return peer;
		const line = lineFor(missing[0] ?? "", rt.team(present)).map((w) => w.peer.callsign);
		return `${peer.callsign} is not in line for ${missing.join(", ")}${line.length > 0 ? ` (in line: ${line.join(", ")})` : ""}, so it would hold a lock it does not know of. Have it claim first: telecom({ action: "send", to: "${peer.callsign}", message: "claim ${missing.join(", ")}, I pass it to you next" }).`;
	}

	/** The team log: what was broadcast, set, claimed and released, and who came and went. */
	function logAction({ me, params }: ActionCall): ToolResult {
		const wanted = pathsOf(params);
		const all = rt.teamLog();
		const matching = wanted.length > 0 ? all.filter((e) => entryTouches(e, wanted, me.projectRoot)) : all;
		const shown = matching.slice(-LOG_SHOWN);
		const text = renderLog(shown, { self: me.id, total: matching.length, paths: wanted });
		return ok<LogDetails>(text, { entries: shown.length, total: matching.length });
	}

	const actions: Record<ToolAction, (call: ActionCall) => ToolResult | Promise<ToolResult>> = {
		board: boardAction,
		status: statusAction,
		send: sendAction,
		ask: askAction,
		reply: replyAction,
		broadcast: broadcastAction,
		claim: claimAction,
		release: releaseAction,
		log: logAction,
	};

	rt.pi.registerTool({
		...TOOL_SPEC,
		// omp offers extension tools only on discovery, and asks before running them, unless told.
		...(hostOf(rt.pi) === "omp" ? OMP_TOOL_FIELDS : {}),
		renderCall: (args, theme, last) => TOOL_SPEC.renderCall(args, theme, last, rt.knownCallsigns()),
		renderResult: (result, options, theme, last) => TOOL_SPEC.renderResult(result, options, theme, last, rt.knownCallsigns()),
		async execute(_toolCallId, params) {
			if (!rt.enabled) return fail(OFF_TEXT);
			if (!rt.self || !rt.transport) {
				return fail(
					rt.unavailable
						? `the switchboard is unavailable: ${rt.unavailable}`
						: "this session is not connected yet (it connects at session start)",
				);
			}
			// Schema validation should rule this out, but a model can still send anything.
			if (!Object.hasOwn(actions, params.action)) return fail(`unknown action "${String(params.action)}"`);
			const message = withoutSelfName(params.message?.trim() ?? "", rt.self.callsign);
			return actions[params.action]({ me: rt.self, net: rt.transport, params, message });
		},
	});
}
