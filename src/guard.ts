/**
 * guard — the hooks around the tools that read and change files. Before an edit or a write it asks
 * `awareness` for verdicts (a peer's claim, a stale view, a lane overlap) and blocks or warns; after
 * one that succeeded it records this agent's view, announces the change to the team, and spends the
 * one-time parts of the warnings it showed (AGENTS.md, "The guard's one-time parts"). A read only
 * records the view.
 *
 * A shell command is never held back, since what it will change cannot be known: the files it
 * mentions are compared before and after it (`targets.ts`), and those it changed count as this
 * agent's edits from then on. Agents make most of their edits that way. Unseen, they renewed no
 * claim, so claims lapsed under agents at work in them, and no teammate heard of them.
 */
import { join } from "node:path";
import type { ToolCallEventResult, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import type { Contest, PeerChange, Verdict } from "./awareness.ts";
import { lineOf } from "./family.ts";
import { hasGlob, isResource, matchesClaim } from "./glob.ts";
import { summarizeOwnChange } from "./notices.ts";
import { canonicalPath, displayPath } from "./project.ts";
import type { Runtime } from "./runtime.ts";
import { editedFiles, editTargets, readShown, shellPaths, shellText } from "./targets.ts";
import type { FileChangedData, Presence } from "./transport.ts";
import { fileExists, fileStamp, plural, setBounded } from "./util.ts";

/** Own recent changes inside the repository published in the presence record. */
const RECENT_CAP = 12;
/**
 * And outside it (shared notes, scratch scripts), counted apart: where a claim binds and where an
 * agent is shown working are read from its recent edits in the repository (`Awareness.checkoutsOf`,
 * `workingCheckout`), and a dozen notes written elsewhere pushed every one of those out. Together
 * they stay under the wire's limit (transport.ts, `LIMITS.recent`).
 */
const RECENT_OUTSIDE_CAP = 8;
/** Per-call bookkeeping kept between tool_call and tool_result; bounded in case a result never comes. */
const CALL_MAP_CAP = 256;
/** Files one command changed that peers are told of; a generator's hundred are not each news. */
const SHELL_CHANGES_TOLD = 12;
/** Folders whose files are nobody's work: a command that names one there changes nothing of the team's. */
const GENERATED = /(?:^|[\\/])(?:\.git|node_modules)(?:[\\/]|$)/;

/** What the guard learns at `tool_call` and needs again at the matching `tool_result`. */
interface CallState {
	/** Warnings to append to the tool's result. */
	note?: string;
	/** For `write`: the files that were there before, so peers hear "created" vs "rewrote". */
	existed?: Set<string>;
	/** The peer changes warned (stale) edits were applied over, by file. */
	staleOver?: Map<string, PeerChange>;
	/** Lane notes shown with this call: spent only if it succeeds. */
	laneNotes?: string[];
	/** Claims in another checkout this call edits inside: their owners are told only if it succeeds. */
	laneContests?: Array<{ path: string; contest: Contest }>;
	/** For a shell command: how the files it mentions looked before it (`fileStamp`). */
	before?: Map<string, string | null>;
	at?: number;
}

/** One change of this agent's own, as its record and its peers get it. */
interface OwnChange {
	path: string;
	op: "edit" | "write";
	news: Pick<FileChangedData, "summary" | "excerpt" | "created">;
}

export interface Guard {
	/** Forget calls in flight: the session left the switchboard. */
	clear(): void;
}

export function registerGuard(rt: Runtime): Guard {
	const calls = new Map<string, CallState>();

	function noteCall(toolCallId: string, update: (state: CallState) => void): void {
		const state = calls.get(toolCallId) ?? {};
		update(state);
		setBounded(calls, toolCallId, state, CALL_MAP_CAP);
	}

	function verdictToResult(verdict: Verdict, toolCallId: string, path: string): ToolCallEventResult | undefined {
		if (verdict.action === "block") return { block: true, reason: verdict.reason };
		if (verdict.action === "warn") {
			noteCall(toolCallId, (state) => {
				state.note = state.note ? `${state.note}\n${verdict.note}` : verdict.note;
				if (verdict.staleChange) state.staleOver = new Map(state.staleOver).set(path, verdict.staleChange);
				if (verdict.laneNotes) state.laneNotes = [...(state.laneNotes ?? []), ...verdict.laneNotes];
				if (verdict.contested?.lane) state.laneContests = [...(state.laneContests ?? []), { path, contest: verdict.contested }];
			});
		}
		return undefined;
	}

	rt.on("turn_start", () => rt.awareness.nextTurn());

	rt.on("tool_call", (event, ctx) => {
		const me = rt.self;
		if (!me) return;
		const command = shellText(event.toolName, event.input);
		if (command !== null) {
			noteBefore(me, event.toolCallId, command, ctx.cwd);
			return;
		}
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		const tool = event.toolName;
		const paths = editTargets(event.input).map((p) => canonicalPath(p, ctx.cwd));
		if (paths.length === 0) return;
		if (tool === "write") {
			const existed = new Set(paths.filter((p) => rt.awareness.hasView(p) || fileExists(p)));
			noteCall(event.toolCallId, (state) => {
				state.existed = existed;
			});
		}
		const peers = rt.readPeers();
		// One file held back holds the call back: an edit of several files is one change.
		for (const path of paths) {
			const blocked = check(me, tool, path, peers, event.toolCallId);
			if (blocked) return blocked;
		}
		return undefined;
	});

	/** The verdicts on one file an edit or write is about to change. */
	function check(me: Presence, tool: "edit" | "write", path: string, peers: readonly Presence[], toolCallId: string): ToolCallEventResult | undefined {
		const { awareness, cfg } = rt;
		// Solo work pays nothing: with no teammate, no peer history for this path and no stale view
		// of it, there is nothing to check.
		if (
			rt.team(peers).length === 0 &&
			!awareness.hasPeerContext(path) &&
			!peers.some((p) => p.id !== me.id && p.recent.some((r) => r.path === path))
		) {
			return undefined;
		}
		const claim = awareness.checkClaims(path, cfg.guard, peers, me, lineOf(me, peers));
		if (claim.action === "block") {
			// Held back in this checkout: the owner hears that someone needs the path. (A claim in
			// another checkout never holds anyone back; its owner hears once the edit has landed.)
			if (claim.contested) {
				rt.sendEvent(
					claim.contested.owner.id,
					{ topic: "claim.contested", data: { path, pattern: claim.contested.claim.pattern } },
					`${me.callsign} tried to change ${displayPath(path, me.projectRoot)}`,
				);
			}
			return { block: true, reason: claim.reason };
		}
		verdictToResult(claim, toolCallId, path);
		const blocked = verdictToResult(awareness.checkStale(path, tool, cfg.guard, peers, me.id, me.projectRoot), toolCallId, path);
		if (blocked) return blocked;
		// A lane note the claim's warning already carries is not said twice.
		const said = claim.action === "warn" ? (claim.laneNotes ?? []) : [];
		if (cfg.guard !== "off") verdictToResult(awareness.checkLanes(path, peers, me, said), toolCallId, path);
		return undefined;
	}

	rt.on("tool_result", (event, ctx) => {
		const me = rt.self;
		if (!me) return;
		const state = calls.get(event.toolCallId) ?? {};
		calls.delete(event.toolCallId);
		if (event.toolName === "read") {
			if (!event.isError) noteRead(me, event, ctx.cwd);
			return;
		}
		// A command that failed may still have changed files.
		if (state.before) return withNote(event, shellChanges(me, state.before, state.at ?? 0));
		if (event.toolName !== "edit" && event.toolName !== "write") return;
		const op = event.toolName;
		const files = editedFiles(event.input, event.details, event.isError);
		if (files.length === 0) return;
		const changes = files.map(({ path: raw, details }): OwnChange => {
			const path = canonicalPath(raw, ctx.cwd);
			rt.awareness.noteOwnWrite(path, op, state.staleOver?.get(path));
			return { path, op, news: summarizeOwnChange(op, { input: event.input, details }, op === "write" && state.existed?.has(path) === false) };
		});
		announce(me, changes);
		// The edit landed: spend the one-time lane notes it showed, and tell a lane claim's owner.
		if (state.laneNotes) rt.awareness.commitLaneNotes(state.laneNotes);
		for (const { path, contest } of state.laneContests ?? []) {
			const { owner, claim } = contest;
			rt.awareness.noteContested(owner.id, path);
			rt.sendEvent(
				owner.id,
				{ topic: "claim.contested", data: { path, pattern: claim.pattern, lane: true } },
				`${me.callsign} changed ${displayPath(path, me.projectRoot)}`,
			);
		}
		return withNote(event, state.note);
	});

	/** Append `note` to the current result only; earlier messages are never rewritten (cache rule). */
	function withNote(event: ToolResultEvent, note: string | undefined) {
		if (!note) return undefined;
		return {
			content: [...event.content, { type: "text" as const, text: `\n${note}` }],
			...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
		};
	}

	/** Record what a `read` showed; how much of the file matters only when a peer changed it unseen. */
	function noteRead(me: Presence, event: ToolResultEvent, cwd: string): void {
		const shown = readShown(event.input, event.details);
		if (!shown) return;
		const path = canonicalPath(shown.path, cwd);
		const over = shown.lines && rt.awareness.outstanding(path, rt.peers, me.id);
		rt.awareness.noteRead(path, shown.lines && over ? { lines: shown.lines, over } : undefined);
	}

	// ------------------------------------------------------------------ shell commands

	/** Note how the files `command` mentions look, and those this agent claims by name (a formatter
	 *  run on a folder names none). Solo work pays nothing: with no teammate, nobody asks. */
	function noteBefore(me: Presence, toolCallId: string, command: string, cwd: string): void {
		if (rt.team().length === 0) return;
		const paths = new Set(shellPaths(command, cwd));
		for (const claim of me.claims) {
			if (isResource(claim.pattern) || hasGlob(claim.pattern)) continue;
			for (const root of claim.checkout ? [claim.checkout] : rt.awareness.checkoutsOf(me)) paths.add(canonicalPath(claim.pattern, root));
		}
		const before = new Map([...paths].filter((p) => !GENERATED.test(p)).map((p) => [p, fileStamp(p)]));
		noteCall(toolCallId, (state) => {
			state.before = before;
			state.at = Date.now();
		});
	}

	/**
	 * What a command changed of the files it mentions: recorded and announced as this agent's edits.
	 * Returns a note when it changed a file inside a teammate's claim, which nothing held it back from.
	 */
	function shellChanges(me: Presence, before: ReadonlyMap<string, string | null>, startedAt: number): string | undefined {
		const moved = [...before].filter(([path, stamp]) => fileStamp(path) !== stamp);
		if (moved.length === 0) return undefined;
		const { awareness, cfg } = rt;
		const peers = rt.readPeers();
		const family = lineOf(me, peers);
		const changes: OwnChange[] = [];
		const claimed: Array<{ shown: string; contest: Contest }> = [];
		for (const [raw, stamp] of moved) {
			const path = canonicalPath(raw, me.cwd);
			if (changes.some((c) => c.path === path) || !concernsTeam(me, path, peers)) continue;
			// A peer changed it while the command ran: which of the two did cannot be told.
			const theirs = awareness.latestPeerChange(path, peers, me.id);
			if (theirs && theirs.at >= startedAt) continue;
			const gone = !fileExists(path);
			const created = stamp === null;
			awareness.noteOwnWrite(path, "edit", awareness.unseen(path, peers, me.id) ?? undefined);
			changes.push({ path, op: created ? "write" : "edit", news: { summary: `${gone ? "deleted" : created ? "created" : "changed"} it with a shell command`, ...(created ? { created } : {}) } });
			const verdict = awareness.checkClaims(path, cfg.guard, peers, me, family);
			if (verdict.action === "block" && verdict.contested) claimed.push({ shown: displayPath(path, me.projectRoot), contest: verdict.contested });
		}
		if (changes.length === 0) return undefined;
		announce(me, changes);
		if (claimed.length === 0) return undefined;
		// The owner hears of it as of any change inside its claim (`inbound.ts`).
		const owners = [...new Set(claimed.map((c) => c.contest.owner.callsign))];
		return `⚠ telecom: your command changed ${claimed.map((c) => `${c.shown}, inside ${c.contest.owner.callsign}'s claim "${c.contest.claim.pattern}"`).join("; ")}. ${owners.join(" and ")} ${owners.length === 1 ? "is" : "are"} told. Agree before you change more there: telecom({ action: "ask", to: "${owners[0]}", message: "…" }).`;
	}

	/** Is `path` the team's: in a checkout of the repository, or outside it inside someone's claim? */
	function concernsTeam(me: Presence, path: string, peers: readonly Presence[]): boolean {
		if (rt.awareness.placeOf(path, me)) return true;
		return [me, ...rt.team(peers)].some((p) => p.claims.some((c) => matchesClaim(path, c.pattern, c.checkout ?? p.projectRoot)));
	}

	// ------------------------------------------------------------------ telling the team

	/** Publish this agent's own changes, keep the claims they fall in alive, and tell the team. */
	function announce(me: Presence, changes: readonly OwnChange[]): void {
		if (!rt.transport) return;
		const now = Date.now();
		for (const { path } of changes) renewClaims(me, path, now);
		const told = changes.slice(0, SHELL_CHANGES_TOLD);
		const paths = new Set(told.map((c) => c.path));
		let inside = 0;
		let outside = 0;
		me.recent = [...told.map(({ path, op }) => ({ path, op, at: now })), ...me.recent.filter((r) => !paths.has(r.path))].filter((r) =>
			rt.awareness.placeOf(r.path, me) ? ++inside <= RECENT_CAP : ++outside <= RECENT_OUTSIDE_CAP,
		);
		rt.publish();
		const more = changes.length - told.length;
		for (const [i, { path, op, news }] of told.entries()) {
			// The files left out are counted once, with the last one told.
			const summary = more > 0 && i === told.length - 1 ? `${news.summary} (and ${plural(more, "other file")})` : news.summary;
			const data: FileChangedData = { path, op, ...news, ...(summary ? { summary } : {}) };
			const text = `${me.callsign} ${op === "write" ? "wrote" : "edited"} ${displayPath(path, me.projectRoot)}`;
			for (const peer of rt.team()) rt.sendEvent(peer.id, { topic: "file.changed", data }, text);
		}
	}

	/**
	 * Working inside a claim keeps it alive. Claims are written against the checkout this agent
	 * started in, but it may edit a worktree of its own: the same repository path there counts. A
	 * claim naming one checkout is kept alive only by edits there.
	 */
	function renewClaims(me: Presence, path: string, now: number): void {
		const place = rt.awareness.placeOf(path, me);
		const asStarted = place ? join(me.projectRoot, place.rel) : path;
		for (const claim of me.claims) {
			const inside = claim.checkout
				? place?.checkout === claim.checkout && matchesClaim(path, claim.pattern, claim.checkout)
				: matchesClaim(path, claim.pattern, me.projectRoot) || matchesClaim(asStarted, claim.pattern, me.projectRoot);
			if (inside) claim.expiresAt = now + rt.cfg.claimTtlMs;
		}
	}

	return {
		clear() {
			calls.clear();
		},
	};
}
