/**
 * board — the team as text: for the `telecom` tool, the `/telecom` command, and the brief the
 * model is handed when a new prompt starts.
 *
 * The team is every agent in the repository: the same checkout, or another worktree of it (a
 * lane, shown with where it works). A subagent is listed right under its parent on the board;
 * in a brief it folds into its parent's entry, since subagents come and go too often to be news.
 *
 * Briefs scale with the team by RELEVANCE: in a small team every peer is described, but past a
 * few peers only those whose work touches this agent's are (their claims or recent changes meet
 * the files it works with or its claims, it has talked with them, or they are its siblings), and
 * the rest share a one-line roster. Otherwise every task change would reach every agent, and the
 * team would pay for its own size squared.
 */
import { UNRESPONSIVE_MS } from "./awareness.ts";
import { lineOf } from "./family.ts";
import { claimMatcher, claimShown, claimsOverlap, isResource, laneRelativePattern, sameResource } from "./glob.ts";
import { callsignsOf, declaredCycles, jobNames, lineFor, lockLines } from "./locks.ts";
import { basename } from "node:path";
import { displayPath, inCheckout, type Lane, laneIn, laneName, type PlaceCache, placeOf, readBranch, sameRepo, workingCheckout } from "./project.ts";
import type { Presence } from "./transport.ts";
import { ago, clip, elapsed, plural, shortId } from "./util.ts";

const RECENT_SHOWN = 4;
/**
 * A brief shows at most this many of a peer's claim patterns (the board shows all): one agent
 * claiming every crate of a workspace made its line, repeated in each brief, the longest of all.
 */
const BRIEF_CLAIMS_SHOWN = 6;
/** A task is told in a brief up to this long; statuses may run longer, and the board shows them whole. */
const BRIEF_TASK_SHOWN = 140;
/** The board lists at most this many agents; a result the model reads must stay bounded. */
const MAX_LISTED = 25;
/** Family chains are short; this bounds a walk over hostile records. */
const MAX_DEPTH = 16;
/** With this many other agents or fewer, a brief describes each of them, relevant or not. */
const DESCRIBE_ALL_UP_TO = 3;
/** A brief describes at most this many agents in full; the rest go on the roster. */
const MAX_DESCRIBED = 6;
/** An idle peer is shown with how long it has been idle from this long on; "idle 3s" says nothing. */
const IDLE_SHOWN_AFTER_MS = 60_000;
/** A teammate's task, as the board's "Waiting on you" line quotes it. */
const WAITER_TASK_SHOWN = 60;

/**
 * Claim patterns as one list, those in one folder written once: `a/b/{x.ts,y.ts}`. An agent that
 * claims file by file (one held 92 claims) repeats each folder's path for every file in it, and
 * that was most of the largest boards. What is shown is itself a pattern for exactly those
 * files, so a claim of it meets each of them. Only a teammate's claims: an agent releases its own
 * by the patterns it made, so its own block shows those. Only folders two levels down or deeper
 * (a short prefix saves nothing), and never a pattern with braces or a comma of its own.
 */
function compactPatterns(patterns: readonly string[]): string {
	const groups = new Map<string, string[]>();
	const order: Array<{ kind: "dir"; dir: string } | { kind: "raw"; pattern: string }> = [];
	for (const pattern of patterns) {
		const slash = pattern.lastIndexOf("/");
		const dir = slash > 0 ? pattern.slice(0, slash) : "";
		const base = slash > 0 ? pattern.slice(slash + 1) : pattern;
		if (dir.includes("/") && base && !/[{},]/.test(pattern)) {
			let list = groups.get(dir);
			if (!list) {
				list = [];
				groups.set(dir, list);
				order.push({ kind: "dir", dir });
			}
			list.push(base);
		} else {
			order.push({ kind: "raw", pattern });
		}
	}
	return order
		.map((item) => {
			if (item.kind === "raw") return item.pattern;
			const bases = groups.get(item.dir) ?? [];
			return bases.length === 1 ? `${item.dir}/${bases[0]}` : `${item.dir}/{${bases.join(",")}}`;
		})
		.join(", ");
}

/**
 * A callsign, with the one its session had before it was renamed (`Presence.formerly`): what a
 * model read before the rename names this session by the old word, which another may hold now.
 */
function named(peer: Presence): string {
	return peer.formerly ? `${peer.callsign} (was ${peer.formerly})` : peer.callsign;
}

function label(peer: Presence, viewer: Presence, peers: readonly Presence[], brief = false): string {
	const name = !brief && peer.name && peer.name !== peer.callsign ? ` "${clip(peer.name, 30)}"` : "";
	let role = "";
	if (peer.role === "child") {
		const parent = peer.parent === viewer.id ? viewer : peers.find((p) => p.id === peer.parent);
		role = parent === viewer && peer.id !== viewer.id ? " (your subagent)" : parent ? ` (subagent of ${parent.callsign})` : " (subagent)";
	}
	// After the name, where a subagent's role goes (a subagent has no former callsign): the
	// transcript reads a board line as `callsign "name" (…) [state]` (render.ts, `PEER_LINE`).
	return `${peer.callsign}${name}${role}${peer.formerly ? ` (was ${peer.formerly})` : ""}`;
}

/** Peers in start order, each followed by its subagents, so a family reads as one block. */
export function familyOrder(list: readonly Presence[]): Presence[] {
	const ids = new Set(list.map((p) => p.id));
	const children = new Map<string, Presence[]>();
	const tops: Presence[] = [];
	for (const p of list) {
		if (p.parent && ids.has(p.parent)) children.set(p.parent, [...(children.get(p.parent) ?? []), p]);
		else tops.push(p);
	}
	const out: Presence[] = [];
	const done = new Set<string>();
	const visit = (p: Presence, depth: number): void => {
		if (done.has(p.id) || depth > MAX_DEPTH) return;
		done.add(p.id);
		out.push(p);
		for (const child of children.get(p.id) ?? []) visit(child, depth + 1);
	};
	for (const p of tops) visit(p, 0);
	// A parent cycle (only a hostile record could make one) still lists everyone.
	for (const p of list) if (!done.has(p.id)) out.push(p);
	return out;
}

export function liveClaims(peer: Presence, now: number): Presence["claims"] {
	return peer.claims.filter((c) => c.expiresAt > now);
}

/**
 * Where a peer works (`workingCheckout`): a worktree other than the one it started in, if its
 * edits say so, and then so is the branch it works on.
 */
function workplace(peer: Presence, cache?: PlaceCache): { checkout: string; lane: Lane; branch: string | undefined } {
	const checkout = workingCheckout(peer, cache);
	const read = checkout === peer.projectRoot ? undefined : readBranch(checkout);
	return { checkout, lane: laneIn(checkout, peer), branch: read ? clip(read, 100) : peer.branch };
}

/**
 * A peer's state with how long it has held it: `busy · bash 14m` (the long tool call it is in),
 * `idle 12m`. For the board, read on demand. Briefs show the bare state: a time there is stale by
 * the next turn, and would make every brief differ from the last.
 */
export function liveState(peer: Presence, now = Date.now()): string {
	if (peer.state === "busy") return `${peer.step ? `busy · ${peer.step.tool} ${elapsed(peer.step.since, now)}` : "busy"}${owes(peer)}`;
	const idle = idleFor(peer, now);
	// It got a message that started a run and never acted on it: its session may be stuck.
	const unread = peer.unreadSince !== undefined ? ` · unread ${elapsed(peer.unreadSince, now)}` : "";
	return `${idle ? `idle ${idle}` : "idle"}${unread}${owes(peer)}`;
}

/** ` · owes 3 asks`: answers a peer still owes its teammates (board only). */
function owes(peer: Presence): string {
	return peer.asksOwed ? ` · owes ${plural(peer.asksOwed, "ask")}` : "";
}

/** How long an idle peer has been idle ("12m"), once that is long enough to say; else null. */
export function idleFor(peer: Presence, now = Date.now()): string | null {
	if (peer.state !== "idle" || peer.stateSince === undefined || now - peer.stateSince < IDLE_SHOWN_AFTER_MS) return null;
	return elapsed(peer.stateSince, now);
}

/** A task as a brief tells it: the board has it whole, so a long one points there. */
function briefTask(task: string): string {
	return task.length > BRIEF_TASK_SHOWN ? `${clip(task, BRIEF_TASK_SHOWN)} (full: telecom board)` : task;
}

/**
 * Claim patterns as a brief lists them: the first `BRIEF_CLAIMS_SHOWN`, then how many more there
 * are and where to see them. Only the display is cut; `BriefState` keeps every claim, since updates
 * diff them.
 */
function claimsText(patterns: readonly string[], separator = ", "): string {
	if (patterns.length <= BRIEF_CLAIMS_SHOWN) return patterns.join(separator);
	return `${patterns.slice(0, BRIEF_CLAIMS_SHOWN).join(separator)}${separator}+${patterns.length - BRIEF_CLAIMS_SHOWN} more (telecom board)`;
}

/** One peer, as a block of lines, as `viewer` sees it. `peers` name a subagent's parent. `live`
 *  (the board) adds how long it has been busy in a step or idle (`liveState`). `brief` caps the
 *  claims line (`BRIEF_CLAIMS_SHOWN`); the board lists them all. */
function describePeer(
	peer: Presence,
	viewer: Presence,
	opts: { self?: boolean; now?: number; peers?: readonly Presence[]; waits?: boolean; live?: boolean; brief?: boolean } = {},
): string[] {
	const now = opts.now ?? Date.now();
	const lines: string[] = [];
	// Both walk up from the same files: one call's worth of caching, so no state outlives it.
	const cache: PlaceCache = new Map();
	// A path in no checkout of the repository (a scratch script, shared notes) says nothing about
	// this agent's work here, and would take a slot from a file that does.
	const places = [...peer.recent]
		.sort((a, b) => b.at - a.at)
		.map((r) => ({ r, place: placeOf(r.path, peer, cache) }))
		.filter((p) => p.place !== null)
		.slice(0, RECENT_SHOWN);
	const { checkout: working, lane, branch: branchName } = workplace(peer, cache);
	const where =
		working === viewer.projectRoot ? "" : sameRepo(lane, viewer) ? `  in ${laneName(lane)}` : `  in ${working}`;
	const branch = branchName ? ` on ${branchName}` : "";
	const you = opts.self ? " — you" : "";
	let state =
		!opts.self && now - peer.heartbeatAt > UNRESPONSIVE_MS
			? `unresponsive, last seen ${ago(peer.heartbeatAt, now)}`
			: opts.live && !opts.self
				? liveState(peer, now)
				: peer.state;
	if (opts.waits && peer.waitingOn?.length) {
		const on = peer.waitingOn.map((id) =>
			id === viewer.id ? "you" : ((opts.peers ?? []).find((p) => p.id === id)?.callsign ?? shortId(id)),
		);
		state += `, waiting on ${on.join(", ")}${peer.waitingSince ? ` (asked ${ago(peer.waitingSince, now)})` : ""}`;
	}
	// One routing address per peer in the brief. A second identifier can end up in handoffs
	// as the owner of a task. The full board keeps ids for disambiguation across projects.
	const id = opts.brief ? "" : `  id ${shortId(peer.id)}`;
	lines.push(`• ${label(peer, viewer, opts.peers ?? [], opts.brief)} [${state}]${branch}${where}${you}${id}`);
	if (peer.task) lines.push(`    task: ${opts.brief ? briefTask(peer.task) : peer.task}${peer.taskAt ? ` (${ago(peer.taskAt, now)})` : ""}`);
	// Declared waits and places in line for a lock: what holds this agent up.
	const waits = [...callsignsOf(peer.blockedOn ?? [], opts.peers ?? [], viewer.id), ...jobNames(peer)];
	if (waits.length > 0) lines.push(`    waiting for: ${waits.join(", ")}`);
	// Who waits on it, on the board: a teammate many wait on is where the team stalls.
	if (opts.live) {
		const waiters = [viewer, ...(opts.peers ?? [])].filter((p) => p.id !== peer.id && (p.blockedOn?.includes(peer.id) || p.waitingOn?.includes(peer.id)));
		const names = [...new Set(waiters.map((p) => (p.id === viewer.id ? "you" : p.callsign)))];
		if (names.length > 0) lines.push(`    waited on by: ${names.join(", ")}`);
	}
	if (peer.queued?.length) lines.push(`    queued for: ${peer.queued.map((q) => q.pattern).join(", ")}`);
	const claims = liveClaims(peer, now);
	if (claims.length > 0) {
		// Claims made together share their note: say it once per group, not once per path.
		// Within a group, the claims bound to one worktree name it once (`in wt: a, b`), not after
		// each path: an agent claiming files of its own worktree repeated "(in wt)" on every one.
		const byNote = new Map<string, Array<{ pattern: string; checkout?: string }>>();
		let room = opts.brief ? BRIEF_CLAIMS_SHOWN : claims.length;
		for (const c of claims) {
			const note = c.note ? clip(c.note, 60) : "";
			const group = byNote.get(note) ?? [];
			byNote.set(note, group);
			if (room-- > 0) group.push(c);
		}
		const groups = [...byNote].filter(([, list]) => list.length > 0);
		const hidden = claims.length - groups.reduce((n, [, list]) => n + list.length, 0);
		const listed = (patterns: readonly string[]): string => (opts.self ? patterns.join(", ") : compactPatterns(patterns));
		const shownGroup = (list: ReadonlyArray<{ pattern: string; checkout?: string }>): string => {
			const byCheckout = new Map<string, string[]>();
			for (const c of list) byCheckout.set(c.checkout ?? "", [...(byCheckout.get(c.checkout ?? "") ?? []), c.pattern]);
			return [...byCheckout]
				.map(([checkout, patterns]) =>
					checkout
						? patterns.length === 1
							? claimShown({ pattern: patterns[0] as string, checkout })
							: `in ${basename(checkout)}: ${listed(patterns)}`
						: listed(patterns),
				)
				.join(", ");
		};
		lines.push(
			`    claims: ${groups.map(([note, list]) => `${shownGroup(list)}${note ? ` — ${note}` : ""}`).join("; ")}${
				hidden > 0 ? `; +${hidden} more (telecom board)` : ""
			}`,
		);
	}
	// An agent knows what it changed itself: its own block leaves that out.
	if (places.length > 0 && !opts.self) {
		// Paths relative to the checkout they lie in, named once where it is not the one shown above:
		// by its folder name, as claims name it (the peer's line gives the path of the one it works in).
		const shown = places.map(({ r, place }) => {
			const path = place ? displayPath(r.path, place.checkout) : r.path;
			const elsewhere = place && place.checkout !== working ? ` in ${basename(place.checkout)}` : "";
			return `${path}${elsewhere} (${ago(r.at, now)})`;
		});
		lines.push(`    recently changed: ${shown.join(", ")}`);
	}
	return lines;
}

/** Whom a board lists: this repository's team, or every agent on the machine. */
export type BoardScope = "project" | "machine";

export interface BoardInput {
	self: Presence;
	peers: readonly Presence[];
	scope: BoardScope;
	inboundAsks: ReadonlyArray<{ id: string; fromCallsign: string; text: string }>;
}

function addressLabel(self: Presence): string {
	return /^\d+$/.test(self.callsign) ? "session number" : "callsign";
}

/** The full board: the `telecom` tool's `board` action and the `/telecom` command. */
export function renderBoard(input: BoardInput): string {
	const { self, scope } = input;
	const root = self.projectRoot;
	const others = familyOrder(input.peers.filter((p) => p.id !== self.id && (scope === "machine" || sameRepo(p, self))));
	const lines: string[] = [];
	const where =
		scope === "machine"
			? "on this machine"
			: others.some((p) => p.projectRoot !== root)
				? `in ${root} and other checkouts of its repository`
				: `in ${root}`;
	lines.push(
		others.length === 0
			? `📡 Your ${addressLabel(self)} is ${self.callsign}. No other agent is live ${where}.`
			: `📡 Your ${addressLabel(self)} is ${self.callsign}. ${plural(others.length, "other agent")} live ${where}:`,
	);
	for (const peer of others.slice(0, MAX_LISTED)) lines.push(...describePeer(peer, self, { peers: input.peers, waits: true, live: true }));
	if (others.length > MAX_LISTED) lines.push(`… and ${others.length - MAX_LISTED} more`);
	lines.push("", ...describePeer(self, self, { self: true, peers: input.peers }));
	const team = [self, ...others.filter((p) => sameRepo(p, self))];
	const locks = lockLines(team, self.id, Date.now());
	// How a lock's line works is in the tool's description and the first claim's result.
	if (locks.length > 0) lines.push("", "Locks:", ...locks.map((l) => `  ${l}`));
	for (const cycle of declaredCycles(team)) {
		const names = callsignsOf(cycle, team, "");
		lines.push("", `⚠ Wait cycle: ${names.join(" → ")} — each declared it waits for the next, so none of them moves until one goes ahead.`);
	}
	// Who declared it waits for this agent, longest first: where the team is held up on it.
	const waiters = others
		.filter((p) => sameRepo(p, self) && p.blockedOn?.includes(self.id))
		.sort((a, b) => (a.blockedSince ?? Infinity) - (b.blockedSince ?? Infinity))
		.slice(0, MAX_LISTED);
	if (waiters.length > 0) {
		const now = Date.now();
		const entries = waiters.map((p) => `${p.callsign}${p.blockedSince ? ` ${elapsed(p.blockedSince, now)}` : ""}${p.task ? ` — ${clip(p.task, WAITER_TASK_SHOWN)}` : ""}`);
		lines.push("", `Waiting on you: ${entries.join("; ")}`);
	}
	if (input.inboundAsks.length > 0) {
		lines.push("", `Unanswered asks (a peer counts on your answer — reply with action "reply"):`);
		for (const ask of input.inboundAsks) {
			lines.push(`  ${ask.id} from ${ask.fromCallsign}: ${clip(ask.text, 120)}`);
		}
	}
	if (scope === "project") {
		const elsewhere = input.peers.filter((p) => p.id !== self.id && !sameRepo(p, self)).length;
		if (elsewhere > 0) lines.push("", `(${plural(elsewhere, "more agent")} in other projects — scope "machine" lists them)`);
	}
	return lines.join("\n");
}

/** What a brief is about: membership, callsigns, tasks, claims and where each peer works — not
 *  every file touched (relevant file changes reach the agent as change notices instead). */
export interface BriefState {
	/**
	 * Per unit: `task`, `claims` and `lanes` (the checkouts and branches it works in) as this agent was
	 * last TOLD them (a far peer's changes are held back, and must still read as news once it comes
	 * near), `holders` the session holding each current claim, `members` its folded subagents, and
	 * `described`: whether it was described in full (not only named on the roster).
	 */
	peers: Map<
		string,
		{
			callsign: string;
			task: string;
			claims: string[];
			lanes: string[];
			holders: Map<string, string>;
			members: string[];
			described: boolean;
			/** The locks it waits in line for, and whom it declared it waits for, as last told. */
			queued: string[];
			waits: string[];
		}
	>;
	/** When the last full brief was sent; 0 asks for one (a compaction or a new callsign). */
	fullAt: number;
	/** When the last brief or update was sent. */
	toldAt: number;
}

/** What makes a peer relevant to this agent. */
export interface Focus {
	/** The files this agent works with (canonical paths in its own checkout). */
	paths: ReadonlySet<string>;
	/** Sessions this agent messaged or heard from directly lately (`CONTACT_NEAR_MS`). */
	contacts: ReadonlySet<string>;
}

const NO_FOCUS: Focus = { paths: new Set(), contacts: new Set() };

/**
 * An update that would only say peers moved on to new tasks or to another worktree waits until
 * this long after the last one, or until there is other news to carry it. Agents re-state their
 * task often and may edit in two checkouts by turns, and an update for each costs every teammate
 * a message about nothing they must act on.
 */
export const TASK_ONLY_HOLD_MS = 5 * 60_000;

/** `@cargo (yours)` or `@cargo (held by charlie)`: a lock as an update names it. */
function lockHolderText(name: string, self: Presence, all: readonly Presence[], now: number): string {
	if (liveClaims(self, now).some((c) => sameResource(c.pattern, name))) return `${name} (yours)`;
	const holder = all.find((p) => liveClaims(p, now).some((c) => sameResource(c.pattern, name)));
	return holder ? `${name} (held by ${holder.callsign})` : name;
}

/** The locks this agent holds that others wait in line for: worth knowing, to release them soon. */
function yourLocks(self: Presence, all: readonly Presence[], now: number): string | null {
	const lines = liveClaims(self, now)
		.filter((c) => isResource(c.pattern))
		.map((c) => ({ name: c.pattern, line: lineFor(c.pattern, all).filter((w) => w.peer.id !== self.id) }))
		.filter((l) => l.line.length > 0)
		.map((l) => `${l.name} (queue: ${l.line.map((w) => w.peer.callsign).join(", ")})`);
	return lines.length > 0 ? `Your locks others wait for: ${lines.join("; ")}. Release each as soon as you are done.` : null;
}

/** Teammates that declared they wait for this agent: worth knowing, to give them what they need. */
function waitingOnYou(self: Presence, team: readonly Presence[]): string | null {
	const line = lineOf(self, team);
	const names = team.filter((p) => !line.has(p.id) && p.blockedOn?.includes(self.id)).map((p) => p.callsign);
	if (names.length === 0) return null;
	return `Waiting on you: ${names.join(", ")}. Give each what it needs: telecom({ action: "send", to: "${names[0]}", message: "…", unblocks: true }).`;
}

/** One entry of a brief: a peer, and the subagents folded into it. */
interface Unit {
	peer: Presence;
	subagents: Presence[];
}

/**
 * Whom a brief is about. Other agents' subagents fold into their top-level parent's entry: they
 * come and go too often to be team news, though their claims are listed (they bind like anyone's).
 * This agent's own line — its parent chain and its subagents — is left out: it knows them, and a
 * lone user's subagents cost no tokens. Its siblings are listed on their own, since they work in
 * parallel with it.
 */
function briefUnits(self: Presence, team: readonly Presence[]): Unit[] {
	const line = lineOf(self, team);
	const byId = new Map(team.map((p) => [p.id, p]));
	const units = new Map<string, Unit>();
	for (const p of team) {
		if (line.has(p.id)) continue;
		let top = p;
		for (let depth = 0; depth < MAX_DEPTH; depth++) {
			const parent = top.parent ? byId.get(top.parent) : undefined;
			if (!parent || line.has(parent.id)) break;
			top = parent;
		}
		const unit = units.get(top.id) ?? { peer: top, subagents: [] };
		if (top !== p) unit.subagents.push(p);
		units.set(top.id, unit);
	}
	return [...units.values()].sort((a, b) => a.peer.startedAt - b.peer.startedAt);
}

/** A unit's claims, a subagent's marked with its callsign: the brief's record of who holds what. */
function unitClaims(unit: Unit, now: number): string[] {
	return [...claimHolders(unit, now).keys()].sort();
}

/** Each of a unit's claims, as the brief shows it, with the session that holds it. */
function claimHolders(unit: Unit, now: number): Map<string, string> {
	const holders = new Map<string, string>();
	for (const c of liveClaims(unit.peer, now)) holders.set(claimShown(c), unit.peer.id);
	for (const s of unit.subagents) for (const c of liveClaims(s, now)) holders.set(`${claimShown(c)} (by ${s.callsign})`, s.id);
	return holders;
}

/** Does `member`'s work touch this agent's? */
function touches(member: Presence, self: Presence, focus: Focus, now: number): boolean {
	if (focus.contacts.has(member.id)) return true;
	// Waits bind two agents whatever files they work on: one declared it waits for the other, or
	// waits in line for a lock the other holds.
	if (member.blockedOn?.includes(self.id) || self.blockedOn?.includes(member.id)) return true;
	const holds = (holder: Presence, waiter: Presence) =>
		(waiter.queued ?? []).some((q) => liveClaims(holder, now).some((c) => sameResource(c.pattern, q.pattern)));
	if (holds(self, member) || holds(member, self)) return true;
	if (member.parent !== undefined && member.parent === self.parent) return true;
	const otherLane = member.projectRoot !== self.projectRoot;
	for (const r of member.recent) {
		const mine = otherLane ? inCheckout(r.path, member.projectRoot, self.projectRoot) : r.path;
		if (mine && focus.paths.has(mine)) return true;
	}
	for (const claim of liveClaims(member, now)) {
		const pattern = otherLane ? laneRelativePattern(claim.pattern, member.projectRoot) : claim.pattern;
		if (pattern === null) continue;
		if (liveClaims(self, now).some((c) => claimsOverlap(c.pattern, pattern, self.projectRoot))) return true;
		const inside = claimMatcher(pattern, self.projectRoot);
		for (const path of focus.paths) if (inside(path)) return true;
	}
	return false;
}

function unitTouches(unit: Unit, self: Presence, focus: Focus, now: number): boolean {
	return touches(unit.peer, self, focus, now) || unit.subagents.some((s) => touches(s, self, focus, now));
}

/** A unit as one roster entry: who, what, what they hold, and whom they wait for. */
function rosterEntry(unit: Unit, now: number, waits: readonly string[] = []): string {
	const claims = unitClaims(unit, now);
	const folded = unit.subagents.length > 0 ? ` +${plural(unit.subagents.length, "subagent")}` : "";
	return `${named(unit.peer)} [${unit.peer.state}]${unit.peer.task ? ` ${clip(unit.peer.task, 40)}` : ""}${folded}${
		claims.length > 0 ? ` (claims ${claimsText(claims)})` : ""
	}${waits.length > 0 ? ` — waiting for ${waits.join(", ")}` : ""}`;
}

/**
 * Every checkout a unit works in, as an update names each: `on lane-b in worktree /repo-b`. Its
 * recent edits in the repository say where (none: where it started). A set, not the newest edit's
 * checkout: agents keep notes in the main checkout and code in a worktree, and edit both by turns,
 * so the newest edit flips between them all day and each flip was an update about nothing new.
 */
function laneTexts(peer: Presence): string[] {
	const cache: PlaceCache = new Map();
	const checkouts = new Set<string>();
	for (const r of peer.recent) {
		const place = placeOf(r.path, peer, cache);
		if (place) checkouts.add(place.checkout);
	}
	if (checkouts.size === 0) checkouts.add(peer.projectRoot);
	return [...checkouts].sort().map((checkout) => {
		const read = checkout === peer.projectRoot ? undefined : readBranch(checkout);
		const branch = read ? clip(read, 100) : checkout === peer.projectRoot ? peer.branch : undefined;
		return `${branch ? `on ${branch} ` : ""}in ${laneName(laneIn(checkout, peer))}`;
	});
}

function stateOf(units: readonly Unit[], now: number, described: ReadonlySet<string>, self: Presence, all: readonly Presence[]): BriefState["peers"] {
	return new Map(
		units.map((u) => [
			u.peer.id,
			{
				// Names only, never times: an update compares these, and a clock must not make news.
				queued: (u.peer.queued ?? []).map((q) => q.pattern),
				waits: callsignsOf(u.peer.blockedOn ?? [], all, self.id),
				callsign: u.peer.callsign,
				task: u.peer.task ?? "",
				claims: unitClaims(u, now),
				lanes: laneTexts(u.peer),
				holders: claimHolders(u, now),
				members: u.subagents.map((s) => s.id),
				described: described.has(u.peer.id),
			},
		]),
	);
}

function describeUnit(unit: Unit, self: Presence, peers: readonly Presence[], now: number): string[] {
	const lines = describePeer(unit.peer, self, { now, peers, brief: true });
	if (unit.subagents.length === 0) return lines;
	const subagents = unit.subagents.map((s) => `${s.callsign} [${s.state}]${s.task ? ` ${clip(s.task, 50)}` : ""}`);
	lines.push(`    subagents: ${subagents.join("; ")}`);
	const claims = unit.subagents.flatMap((s) =>
		liveClaims(s, now).map((c) => `${claimShown(c)}${c.note ? ` — ${clip(c.note, 60)}` : ""} (${s.callsign})`),
	);
	if (claims.length > 0) lines.push(`    subagent claims: ${claimsText(claims, "; ")}`);
	return lines;
}

/**
 * The brief a new prompt starts with. The first one (and the first after a compaction, which may
 * have dropped it from the context) describes the team: every peer in a small team, else the
 * peers whose work touches this agent's (`focus`), with the rest on a roster line. After that
 * only the changes are sent — joins, leaves, claims taken or released, a callsign change, and
 * task changes and moves to another worktree or branch of the peers that touch this agent's work
 * — and nothing at all when nothing changed. The full brief is not repeated on a timer: the
 * first one and every update since are still in the context. A rostered peer whose work comes
 * near this agent's is described once, when it does. Returns the text to send (or null) and the
 * state to compare the next brief against.
 */
export function renderBrief(
	self: Presence,
	peers: readonly Presence[],
	previous: BriefState | null,
	focus: Focus = NO_FOCUS,
): { text: string | null; summary: string; state: BriefState } {
	const now = Date.now();
	const team = peers.filter((p) => p.id !== self.id && sameRepo(p, self));
	const all = [self, ...team];
	const units = briefUnits(self, team);
	const everyone = units.length <= DESCRIBE_ALL_UP_TO;
	const relevant = new Set(units.filter((u) => everyone || unitTouches(u, self, focus, now)).map((u) => u.peer.id));
	const summary = units
		.map((u) => `${u.peer.callsign} (${u.peer.state}${u.peer.task ? `: ${clip(u.peer.task, 40)}` : ""})`)
		.join(" · ");
	if (!previous && units.length === 0) return { text: null, summary, state: { peers: new Map(), fullAt: 0, toldAt: 0 } };
	const parent = self.parent ? peers.find((p) => p.id === self.parent) : undefined;
	const address = `your ${addressLabel(self)} is ${self.callsign}${parent ? ` (subagent of ${parent.callsign})` : ""}`;
	// Earlier messages may still use the old address even after someone else takes it.
	const renamed = self.formerly ? ` (formerly ${self.formerly}, which may now belong to another session)` : "";

	if (!previous || (units.length > 0 && previous.fullAt === 0)) {
		const described = units.filter((u) => relevant.has(u.peer.id)).slice(0, MAX_DESCRIBED);
		const ids = new Set(described.map((u) => u.peer.id));
		const roster = units.filter((u) => !ids.has(u.peer.id));
		const folded = units.reduce((n, u) => n + u.subagents.length, 0);
		const others = `${plural(units.length, "other agent")}${folded > 0 ? ` (and ${plural(folded, "subagent")})` : ""}`;
		const lines = [
			`📡 Telecom — ${address}${renamed}. ${others} ${units.length === 1 && folded === 0 ? "is" : "are"} working in this ${
				units.some((u) => u.peer.projectRoot !== self.projectRoot) ? "repository" : "project"
			} right now:`,
		];
		for (const unit of described) lines.push(...describeUnit(unit, self, all, now));
		if (roster.length > 0) {
			const listed = roster.slice(0, MAX_LISTED).map((u) => rosterEntry(u, now, callsignsOf(u.peer.blockedOn ?? [], all, self.id)));
			if (roster.length > MAX_LISTED) listed.push(`… and ${roster.length - MAX_LISTED} more`);
			lines.push(`${described.length > 0 ? "Also here, not near your work so far" : "None of them is near your work so far"}: ${listed.join("; ")}`);
		}
		lines.push(
			"Stay out of their claimed paths, re-read files they changed before editing, and use the telecom tool to coordinate when your work overlaps theirs.",
		);
		const waitedFor = yourLocks(self, all, now);
		if (waitedFor) lines.push(waitedFor);
		const waiters = waitingOnYou(self, team);
		if (waiters) lines.push(waiters);
		// An agent put to work by a peer's message (no prompt of its own) has no task to show, and
		// its teammates' briefs then say nothing about what it does.
		if (!self.task) {
			lines.push(
				'Peers see no task for you: once you know what you are working on, set it with telecom({ action: "status", message: "…" }).',
			);
		}
		return { text: lines.join("\n"), summary, state: { peers: stateOf(units, now, ids, self, all), fullAt: now, toldAt: now } };
	}

	const current = stateOf(units, now, new Set(), self, all);
	const described = new Set<string>();
	let describedNow = 0;
	const describe = (unit: Unit, label: string): string[] => {
		described.add(unit.peer.id);
		describedNow++;
		return describeUnit(unit, self, all, now).map((l, i) => (i === 0 ? l.replace(/^• /, `• ${label}: `) : l));
	};
	const changes: string[] = [];
	/** Far units whose news was held back: what this agent still knows of their task, claims and lane. */
	const held = new Map<string, { task: string; claims: string[]; lanes: string[]; queued: string[]; waits: string[] }>();
	/** Near units whose task or lane changed: what this agent was told before. */
	const moves = new Map<string, { task: string; lanes: string[] }>();
	/** The update lines that only say a peer moved on (task or lane). */
	let moveLines = 0;
	// A subagent folded into a unit last time, now a unit of its own: its parent left, it stayed.
	const foldedInto = new Map<string, string>();
	for (const before of previous.peers.values()) for (const id of before.members) foldedInto.set(id, before.callsign);
	for (const unit of units) {
		const peer = unit.peer;
		const before = previous.peers.get(peer.id);
		const after = current.get(peer.id);
		if (!after) continue;
		const near = relevant.has(peer.id) && describedNow < MAX_DESCRIBED;
		if (!before) {
			const parentLeft = foldedInto.get(peer.id);
			const label = parentLeft ? `carries on after ${parentLeft} left` : "joined";
			changes.push(...(near ? describe(unit, label) : [`• ${label}: ${rosterEntry(unit, now)}`]));
			continue;
		}
		if (before.described) described.add(peer.id);
		if (before.callsign !== after.callsign) changes.push(`• ${before.callsign} is now called ${after.callsign}`);
		if (near && !before.described) {
			// The description carries its task and claims, so nothing below is repeated.
			changes.push(...describe(unit, "now working near you"));
			continue;
		}
		const name = before.callsign !== after.callsign ? `${before.callsign} (now ${after.callsign})` : after.callsign;
		if (!relevant.has(peer.id)) {
			// Far from this agent's work: its task and new claims are not news yet. The guard still
			// stops an edit inside its claims, and a claim over this agent's files makes it near.
			// A release of a claim this agent was told about is news: it may be keeping out of it.
			const dropped = before.claims.filter((c) => !after.claims.includes(c) && !isResource(c));
			if (dropped.length) changes.push(`• ${name} released ${claimsText(dropped)}`);
			held.set(peer.id, {
				task: before.task,
				claims: before.claims.filter((c) => after.claims.includes(c)),
				lanes: before.lanes ?? [],
				queued: before.queued ?? [],
				waits: before.waits ?? [],
			});
			continue;
		}
		const newTask = before.task !== after.task && after.task !== "";
		if (newTask) changes.push(`• ${name} is now on: ${briefTask(after.task)}`);
		// Where its claims bind and its copies of files lie: the full brief said, so a move is news.
		// A checkout it works in that this agent was not told of. One it stopped working in is not
		// news: its claims, which are what binds, are reported on their own.
		const newLanes = after.lanes.filter((l) => !(before.lanes ?? []).includes(l));
		const newLane = newLanes.length > 0;
		if (newLane) changes.push(`• ${name} now works ${newLanes.join(", and ")}`);
		if (newTask || newLane) {
			moves.set(peer.id, { task: before.task, lanes: before.lanes ?? [] });
			moveLines += Number(newTask) + Number(newLane);
		}
		// Locks change hands every few minutes in a busy team, and an update for each costs every
		// teammate a line about a job it is not part of. Whoever needs a lock learns its holder by
		// claiming it (which waits in line, and is woken when it frees), so taking and releasing one is not news;
		// someone queuing for this agent's own lock is (it should release it soon).
		const added = after.claims.filter((c) => !before.claims.includes(c) && !isResource(c));
		const dropped = before.claims.filter((c) => !after.claims.includes(c) && !isResource(c));
		if (added.length) changes.push(`• ${name} claimed ${claimsText(added)}`);
		if (dropped.length) changes.push(`• ${name} released ${claimsText(dropped)}`);
		const inLine = after.queued.filter(
			(q) => !(before.queued ?? []).includes(q) && liveClaims(self, now).some((c) => sameResource(c.pattern, q)),
		);
		if (inLine.length) changes.push(`• ${name} queued for ${inLine.map((q) => lockHolderText(q, self, all, now)).join(", ")}`);
		// A new declared wait is news; one cleared is not (the agent is simply back at work).
		if (after.waits.length > 0 && after.waits.join(", ") !== (before.waits ?? []).join(", ")) {
			changes.push(`• ${name} is waiting for ${after.waits.join(", ")}`);
		}
	}
	// Every session still here, folded or not: a leaving unit's claims held by one of them are not free.
	const present = new Set(units.flatMap((u) => [u.peer.id, ...u.subagents.map((s) => s.id)]));
	for (const [id, before] of previous.peers) {
		if (current.has(id)) continue;
		const free = [...before.holders.keys()].filter((c) => !present.has(before.holders.get(c) ?? id)).sort();
		changes.push(`• ${before.callsign} left${free.length ? ` (its claims ${claimsText(free)} are free)` : ""}`);
	}
	// The comparison is done, so `current` becomes the new state as is: building it again would walk
	// every unit's checkouts and read its branch a second time.
	for (const [id, entry] of current) entry.described = described.has(id);
	const state = { peers: current, fullAt: previous.fullAt, toldAt: previous.toldAt };
	for (const [id, told] of held) {
		const entry = state.peers.get(id);
		if (entry) Object.assign(entry, told);
	}
	// Only peers moving on, soon after the last update: hold it (as not yet told) for the next one.
	// A peer that moved back meanwhile is then no news at all.
	if (changes.length > 0 && changes.length === moveLines && now - previous.toldAt < TASK_ONLY_HOLD_MS) {
		for (const [id, told] of moves) {
			const entry = state.peers.get(id);
			if (entry) Object.assign(entry, told);
		}
		return { text: null, summary, state };
	}
	if (changes.length === 0) return { text: null, summary, state };
	state.toldAt = now;
	const head =
		units.length === 0
			? `📡 Telecom — team update (${address}): no other agents remain in this project.`
			: `📡 Telecom — team update (${address}):`;
	return { text: [head, ...changes].join("\n"), summary, state };
}
