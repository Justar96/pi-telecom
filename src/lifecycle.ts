/**
 * lifecycle — joining and leaving the switchboard, and the loop that keeps this session on it.
 *
 * `connect` publishes this agent's record (keeping what a reloaded runtime parked for it) and
 * starts the loop; `stop` ends it, and either parks the state for the runtime a `/reload` brings
 * or removes the record and tells the peers waiting on this agent. The loop (`tick`, AGENTS.md
 * "The loop") drains the inbox, keeps the record written, refreshes the team, flushes notices,
 * expires asks and heartbeats. The session hooks here follow pi's lifecycle: start, shutdown,
 * compaction, renames and model changes.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { childCallsign, mustYield, pickCallsign, reclaimable } from "./callsign.ts";
import { UNRESPONSIVE_MS } from "./awareness.ts";
import { readConfig } from "./config.ts";
import { detectLineage, parentOf } from "./family.ts";
import { claimKey, claimShown, isResource } from "./glob.ts";
import type { Guard } from "./guard.ts";
import type { Inbound } from "./inbound.ts";
import type { AsyncAsk, EndedAsync, LateAsk } from "./ledger.ts";
import { findProjectRoot, findRepo, readBranch, sameRepo } from "./project.ts";
import { MESSAGE_TYPES } from "./render.ts";
import { hasRun, rememberedCallsign, rememberedEnabled, rememberedTask, type Runtime } from "./runtime.ts";
import {
	type Claim,
	type Job,
	jobRuns,
	openTransport,
	type Presence,
	processStartTicks,
	type QueueEntry,
	type RecentFile,
	transportRoot,
	WIRE_VERSION,
} from "./transport.ts";
import { clip, messageOf, plural } from "./util.ts";
import type { Waiting } from "./waiting.ts";

/** The team is re-read every this many ticks; the inbox is drained on every tick. */
const TEAM_REFRESH_TICKS = 2;
/** Joins seen in the first ticks are the team as it was at startup, not news (departures always are). */
const STARTUP_TICKS = 2;
/** A reload handoff older than this belongs to a runtime that did not come back. */
const HANDOFF_MAX_AGE_MS = 5 * 60_000;
/** How long the notice of a lapsed claim waits for others about to lapse (`tellLapsed`). */
const EXPIRY_NOTICE_HOLD_MS = 60_000;
/** A tick this late means the process was paused: the machine slept, or a call blocked it. */
const PAUSE_MS = 30_000;
/** The expired path claims a notice names, in characters. */
const EXPIRED_SHOWN = 400;
/**
 * While this agent is busy, each lock it holds is kept at least this far from expiring. A lock
 * guards a job (a build, a test run) that usually runs inside the agent's run, often in one long
 * tool call the agent cannot interrupt to renew it: a lock that lapsed there was handed to the
 * next in line while the job still ran. Once the agent is idle, the lock lapses as before.
 */
const LOCK_BUSY_HOLD_MS = 5 * 60_000;
/** A run that never ends must not hold a lock forever: past this long since the lock was last
 *  claimed, only claiming it again keeps it. The same bound applies to a claim kept for a process or for a
 *  wait on a teammate: a job or a wait that outlasts it needs a fresh claim. */
const LOCK_BUSY_MAX_MS = 12 * 60 * 60_000;

/**
 * A declared wait holds its owner's claims only while the awaited teammate is at work: busy, idle
 * for less than this, or idle behind a background job (a claim tied to a process). Waits last as
 * long as nobody clears them, so one that is forgotten must not hold files: once the teammate has
 * done nothing for this long, the claims lapse by their time again and the wait notices
 * (`waiting.ts`) have already pointed it out.
 */
const WAIT_HOLD_IDLE_MS = 30 * 60_000;

/** What a runtime parks for its replacement on `/reload`. */
interface Handoff {
	pid: number;
	at: number;
	callsign: string;
	/** The callsign before a rename teammates may still know this session by (`Presence.formerly`). */
	formerly?: string;
	startedAt: number;
	claims: Claim[];
	task?: string;
	taskAt?: number;
	/** The task was set with `status` or by a team task, not taken from a prompt. */
	taskExplicit?: boolean;
	inboundAsks: Array<{ id: string; from: string; fromCallsign: string; text: string; at: number; async?: true }>;
	contesters: Array<[string, Array<[string, string]>]>;
	/** Asks whose answer now arrives late: it must still wake the replacement runtime. */
	abandonedAsks?: Array<[string, LateAsk]>;
	/** Asks still open: the replacement still says when one goes unanswered. */
	asyncAsks?: Array<[string, AsyncAsk]>;
	/** Asks this session sent, so a reply on one's handle after a reload still reaches its peer. */
	sentAsks?: unknown[];
	/** Places in line for locks, and declared waits: a reload must not lose them. */
	queued?: QueueEntry[];
	blockedOn?: string[];
	blockedSince?: number;
	jobs?: Job[];
	/** Since when it is idle: a reload is no run, and whoever waits for this agent must not take it
	 *  for the end of one (`waiting.ts`, `wakeDeclared`). */
	idleSince?: number;
	/** Recent edits: they say in which checkouts a relative claim binds (`Awareness.checkoutsOf`). */
	recent?: RecentFile[];
}

export interface Lifecycle {
	/** Join the switchboard as this session; null when it could not (`rt.unavailable` says why). */
	connect(ctx: ExtensionContext): Presence | null;
	/** Leave it: remove the record and tell whoever waits on this agent, or with `keepLine` (a
	 *  reload) park the state for the next runtime and leave the record in place. */
	stop(keepLine?: boolean): void;
}

/**
 * A session that started outside git is grouped by its folder alone. When `git init` (or a
 * clone) later makes that folder a checkout, its worktrees' agents must find it in their
 * repository. Only the repository is re-read: the checkout stays, since claims and views are
 * spelled relative to it, and a session in a subfolder keeps its folder.
 */
export function adoptRepo(me: Presence): void {
	if (me.repo !== me.projectRoot) return;
	const repo = findRepo(me.projectRoot);
	if (repo !== me.projectRoot) me.repo = repo;
}

export function registerLifecycle(rt: Runtime, inbound: Inbound, guard: Guard, waiting: Waiting): Lifecycle {
	let timer: ReturnType<typeof setInterval> | null = null;
	let tickCount = 0;
	/** When the heartbeat last ran. Its own clock: `rt.lastHeartbeat` moves with every write of the
	 *  record, and an agent that writes often (edits, long steps) would otherwise never expire a
	 *  claim, nor keep a busy agent's locks (`holdLocks`). */
	let lastBeat = 0;
	/** When the last tick ran, to notice a pause (`afterPause`). */
	let lastTick = 0;
	/** The team as of the last refresh, with each member's role (subagents come and go quietly)
	 *  and callsign (the human is told who left by name). */
	let teamIds = new Map<string, { role: Presence["role"]; callsign: string }>();

	// ------------------------------------------------------------------ the loop

	/**
	 * pi invalidates an extension's API when it disposes the session (every `pi.*` call throws
	 * from then on). A host that disposes without `session_shutdown` — or stops waiting for it, as
	 * pi-subagents does with a finished child after a timeout — would otherwise leave this timer
	 * heartbeating a dead session for as long as the process lives.
	 */
	function runtimeDisposed(): boolean {
		try {
			rt.pi.getSessionName();
			return false;
		} catch {
			return true;
		}
	}

	function tick(): void {
		const transport = rt.transport;
		const me = rt.self;
		if (!transport || !me) return;
		if (runtimeDisposed()) {
			stop();
			return;
		}
		tickCount++;
		const late = Date.now() - lastTick;
		lastTick = Date.now();
		if (late > PAUSE_MS) rt.step("pause", () => afterPause(me, late));
		// A throw from a timer is an uncaught exception, and the process it would take down may be
		// the parent's pi or a runner hosting other subagents. Each step is caught on its own: a
		// step that keeps failing (an unreadable inbox) must not stop the heartbeat, without which
		// peers stop honoring this agent's claims, or the ask timeouts, without which an ask hangs.
		rt.step("inbound", () => {
			const drained = transport.drain(me.id, (env) => inbound.receive(env));
			for (const failure of drained.failed) rt.report("inbound", failure);
		});
		rt.step("releases", () => waiting.afterDrain());
		if (!rt.self) return; // handling may have backed this session off
		rt.step("held", () => rt.releaseHeld());
		rt.step("jobs", () => checkJobs(me));
		// The last write of our record failed (on Windows, a reader held the file): peers still see
		// the record before it, so write it again now.
		if (rt.presenceFailures > 0) rt.step("presence", () => rt.publish());
		rt.step("step", () => rt.publishStep());
		if (tickCount % TEAM_REFRESH_TICKS === 0) rt.step("team", refreshTeam);
		rt.step("notices", () => inbound.flushNotices());
		rt.step("log", () => rt.flushLog());
		rt.step("asks", () => {
			for (const ask of rt.ledger.expire(Date.now())) {
				tellUnanswered(ask, `No reply within ${Math.round(ask.timeoutMs / 1000)}s. If one comes later, it still arrives as a message. Decide without it, or ask again: telecom({ action: "ask", to: "${ask.toCallsign}", message: "…" }).`);
			}
		});
		rt.step("wakes", () => rt.checkWakes());
		if (Date.now() - lastBeat >= rt.cfg.heartbeatMs) {
			lastBeat = Date.now();
			rt.step("heartbeat", heartbeat);
		}
	}

	/**
	 * This process ran nothing for `late` ms: the machine slept. That time counts for no claim, or
	 * every claim due meanwhile would lapse at once, among them the lock of a job that slept too and
	 * goes on now. Peers wait for this record before they take one (`rt.awakeSince`, `holdsOf`).
	 */
	function afterPause(me: Presence, late: number): void {
		const now = Date.now();
		rt.awakeSince = now;
		for (const claim of me.claims) if (claim.expiresAt > now - late) claim.expiresAt += late;
		for (const grace of rt.exitGrace.values()) grace.until += late;
		rt.publish();
	}

	/** A background process this agent waits for exited (`status` with `waitingFor: ["pid:…"]`): wake
	 *  it, in one notice with the claims that process kept. */
	function checkJobs(me: Presence): void {
		if (!me.jobs?.length) return;
		const over = me.jobs.filter((j) => !jobRuns(j.pid, j.pidStart ?? null));
		if (over.length === 0) return;
		me.jobs = me.jobs.filter((j) => !over.includes(j));
		if (me.jobs.length === 0) delete me.jobs;
		rt.publish();
		releaseExited(me, Date.now(), over);
	}

	function refreshTeam(): void {
		const me = rt.self;
		if (!me) return;
		const peers = rt.readPeers();
		const mine = peers.find((p) => p.id === me.id);
		if (mine && mine.pid !== process.pid) {
			// This same session is open in another live pi process (`pi -c` in two terminals). Two
			// writers of one record and two readers of one inbox would garble both, so the younger
			// process steps back and the older keeps the line.
			const theirsOlder = mine.startedAt < me.startedAt || (mine.startedAt === me.startedAt && mine.pid < process.pid);
			if (theirsOlder) {
				backOff(openElsewhere(mine.pid));
				return;
			}
			rt.publish();
		} else if (!mine) {
			// Our record vanished (a sweep raced a rewrite, or the runtime dir was cleaned): restore it.
			rt.publish();
		}
		// Departures are debounced (`settleDepartures`): a record missing from one read may be back on
		// the next, and a false leave would fail asks to the peer and tell everyone it left and joined.
		// The footer and widget redrawn below, and the briefs, show this same team.
		const present = rt.settleTeam(peers, true);
		const live = new Set(present.map((p) => p.id));
		for (const ask of rt.ledger.failPeerGone((id) => !live.has(id))) {
			tellUnanswered(ask, "Their session ended before it answered. Decide without it, or ask whoever took over their work.");
		}
		const gone = new Set(rt.ledger.inbound().map((ask) => ask.from).filter((id) => !live.has(id)));
		if (gone.size > 0) rt.ledger.dropInboundFrom(gone);
		if (mustYield(me, peers)) {
			const old = me.callsign;
			const briefed = (rt.briefState?.fullAt ?? 0) > 0;
			yieldCallsign(me, peers);
			rt.notifyUser(`telecom: callsign ${old} was taken; you are now ${me.callsign}`);
			if (briefed) tellOwnRename(me, present);
		}
		const mates = rt.team(present);
		const ids = new Map(mates.map((p) => [p.id, { role: p.role, callsign: p.callsign }]));
		// Subagents come and go with every delegation; their arrivals are not news for the human.
		// Keyed by session, so a peer that renames itself has neither left nor joined.
		const joined = mates.filter((p) => !teamIds.has(p.id) && p.role !== "child");
		const left = [...teamIds].filter(([id, was]) => !ids.has(id) && was.role !== "child").map(([id, was]) => rt.seenAs.get(id) ?? was.callsign);
		teamIds = ids;
		if (joined.length > 0 || left.length > 0) {
			// Only joins wait out the startup ticks: a session that started alongside this one is the
			// team as it was, not news. A departure is always news, since connect already knew the
			// peer. Ticks are not time: a loaded machine may tick only twice before a peer leaves.
			const news = tickCount > STARTUP_TICKS ? joined : [];
			const parts: string[] = [];
			if (left.length) parts.push(`${left.join(", ")} left`);
			if (news.length) parts.push(`${news.map((p) => p.callsign).join(", ")} joined`);
			if (parts.length) rt.notifyUser(`telecom: ${parts.join("; ")}`);
			// Not held for the startup ticks: a model briefed already compares with its brief.
			tellTeamNews(me, present);
		}
		// Locks freed and teammates moved: the waits this agent declared or queued for. Races for a
		// lock are judged on this read alone: a record kept only because it is departing must not
		// win one (`Waiting.refresh`).
		rt.step("waiting", () => waiting.refresh(present, peers));
		rt.updateStatus();
	}

	/**
	 * An ask ended without an answer. Nothing waits on it, so this is news,
	 * not a reason to start a turn: passive (AGENTS.md, rule 8).
	 */
	function tellUnanswered(ask: EndedAsync, why: string): void {
		rt.inject(
			MESSAGE_TYPES.reply,
			`**📡 ${ask.toCallsign} did not answer your ask** "${clip(ask.text, 80)}" (${ask.id})\n\n${why}`,
			{ fromCallsign: ask.toCallsign, tone: "warning" },
			"passive",
		);
	}

	/**
	 * A teammate joined or left while this agent is in a run: tell the model now, not at its next
	 * prompt, which may be an hour away. It is the brief's own update (`nextBrief`), so the next
	 * brief does not repeat it, and it follows the brief's relevance rules. Passive: an idle agent
	 * is not woken for it (rule 8) and hears it in its next brief instead. Only an agent that was
	 * briefed already, and is not due a full brief (after a compaction), which its next prompt sends.
	 */
	function tellTeamNews(me: Presence, present: readonly Presence[]): void {
		if (me.state !== "busy" || !rt.briefState || rt.briefState.fullAt === 0) return;
		const update = rt.nextBrief(me, present);
		if (update.text) rt.inject(MESSAGE_TYPES.brief, update.text, update.details, "passive");
	}

	/**
	 * This agent lost its callsign in the middle of a run: its context still has the old one, which
	 * another agent answers to. `yieldCallsign` made a full brief due; send it now rather than at the
	 * next prompt, since `tellTeamNews` also stays silent for as long as one is due. Passive, and
	 * only for an agent that was told the old callsign; an idle one hears it in its next brief.
	 */
	function tellOwnRename(me: Presence, present: readonly Presence[]): void {
		if (me.state !== "busy") return;
		const brief = rt.nextBrief(me, present);
		if (brief.text) rt.inject(MESSAGE_TYPES.brief, brief.text, brief.details, "passive");
	}

	/** Converge on unique callsigns: the younger of two sessions with the same word moves. */
	function yieldCallsign(me: Presence, peers: readonly Presence[]): void {
		const taken = new Set(rt.team(peers).map((p) => p.callsign));
		// In number mode lineage still lives in the parent field, independent of the address.
		const parent = rt.cfg.numbers ? undefined : parentOf(me, peers);
		// Teammates know a session that has run by its word; one that has not told nobody. The
		// first name they knew stays, should it move twice.
		if (me.role !== "child" && me.provisional === false) me.formerly ??= me.callsign;
		me.callsign = parent ? childCallsign(parent.callsign, taken) : pickCallsign(taken, undefined, rt.cfg.numbers ? me.id : undefined);
		if (me.formerly === me.callsign) delete me.formerly;
		rt.persistCallsign();
		// A brief sent before convergence may still tell the model to use the other session's address.
		rt.requestFullBrief();
		rt.publish();
	}

	/** Is a teammate responsive and doing something? Unknown activity (an older peer) counts as at work. */
	function atWork(peer: Presence, now: number): boolean {
		if (now - peer.heartbeatAt > UNRESPONSIVE_MS) return false;
		if (peer.state === "busy" || peer.stateSince === undefined || now - peer.stateSince <= WAIT_HOLD_IDLE_MS) return true;
		return (peer.jobs?.length ?? 0) > 0 || peer.claims.some((c) => c.expiresAt > now && c.pid !== undefined);
	}

	/**
	 * Keep claims from lapsing while something still stands behind them: a busy agent's locks (they
	 * guard a job that runs inside its run, `LOCK_BUSY_HOLD_MS`), every claim tied to a process that
	 * still runs (`Claim.pid`: a background build outlives the run that started it, and an idle agent
	 * has nothing else to renew with), and every claim of an agent that declared a wait on a
	 * teammate that is at work (`atWork`; a freeze while it waits has no edits to renew a path claim)
	 * or on a process of its own that still runs. An unknown liveness counts as alive. Never past
	 * `LOCK_BUSY_MAX_MS` since it was last claimed. A busy agent's path claims are not held: edits
	 * inside renew them, those made through a shell too (`guard.ts`).
	 */
	function holdClaims(me: Presence, now: number): void {
		const frozen = (me.jobs?.length ?? 0) > 0 || (me.blockedOn ?? []).some((id) => rt.present.some((p) => p.id === id && atWork(p, now)));
		for (const claim of me.claims) {
			if (claim.expiresAt <= now || now - (claim.renewedAt ?? claim.since) >= LOCK_BUSY_MAX_MS) continue;
			const held = frozen || (me.state === "busy" && isResource(claim.pattern)) || (claim.pid !== undefined && jobRuns(claim.pid, claim.pidStart ?? null));
			if (held) claim.expiresAt = Math.max(claim.expiresAt, now + Math.min(LOCK_BUSY_HOLD_MS, rt.cfg.claimTtlMs));
		}
	}

	/** What the model is told of claims released for a process that exited. */
	function exitedText(process: string, patterns: readonly string[]): string {
		const one = patterns.length === 1;
		return `Process ${process} exited, so ${clip(patterns.join(", "), EXPIRED_SHOWN)} ${one ? "is" : "are"} released. Claim again if you still need ${one ? "it" : "them"}.`;
	}

	/**
	 * Release the claims whose process has exited, as `release` would (peers held back, and those in
	 * line for a lock, are told at once), and tell the model in one line. Expired or not: the exit
	 * is the better reason. A busy agent keeps its locks a while longer (`Runtime.exitGraceMs`): a
	 * job that ended inside its run is often followed by the next one, and claiming the lock again
	 * for it keeps the lock (`claimAction` ends the grace); it is told so at once, and without that
	 * claim the lock is released when the time is up. An idle agent cannot claim again, so the
	 * first in line gets its lock at once.
	 *
	 * A job's end is told as a `wake`: the agent tied the claim to the job to hear when it ends, and is usually the
	 * one to act next (read the result, report it, start the next run). As a passive notice an idle
	 * holder slept on with the job long finished: in one team's day, at least an hour of finished
	 * jobs sat unreported until a teammate happened to message the holder. Everything one heartbeat
	 * finds is one notice, so jobs ending together cost one wake-up. `awaited`: processes this agent
	 * waits for that exited (`checkJobs`), told here with the claims they kept.
	 */
	function releaseExited(me: Presence, now: number, awaited: readonly Job[] = []): void {
		// With what its owner said it is: woken by a bare number, an agent with several watchers
		// running had to look up which of them ended.
		const named = (pid: number): string => {
			const note = awaited.find((j) => j.pid === pid)?.note;
			return note ? `${pid} (${note})` : String(pid);
		};
		// Asked once per process: a process dying between two of its claims' checks had one claim
		// released now and the rest a heartbeat later, as two notices for one exit.
		const runs = new Map<string, boolean>();
		const running = (c: Claim): boolean => {
			const key = `${c.pid}:${c.pidStart ?? ""}`;
			let alive = runs.get(key);
			if (alive === undefined) {
				alive = c.pid !== undefined && jobRuns(c.pid, c.pidStart ?? null);
				runs.set(key, alive);
			}
			return alive;
		};
		const gone = me.claims.filter((c) => c.pid !== undefined && !running(c));
		/** What this heartbeat tells, as one notice: exits that end together cost one turn, not one each. */
		const told: Array<{ heading: string; text: string; line: string }> = [];
		/** A job ended: the holder acts on that, so it is woken. A lock's grace running out is not news
		 *  of that kind (the exit was told, with the time), so alone it is passive. */
		let fresh = false;
		for (const pid of new Set(gone.map((c) => c.pid))) {
			if (pid === undefined) continue;
			const tied = gone.filter((c) => c.pid === pid);
			const kept = me.state === "busy" ? tied.filter((c) => isResource(c.pattern)) : [];
			const freed = tied.filter((c) => !kept.includes(c));
			for (const claim of kept) {
				delete claim.pid;
				delete claim.pidStart;
				rt.exitGrace.set(claim.pattern, { until: now + rt.exitGraceMs(), pid });
			}
			if (freed.length > 0) rt.releaseClaims(me, freed, `process ${pid} exited`);
			const locks = kept.map((c) => c.pattern);
			const one = locks.length === 1;
			const text = [
				freed.length > 0 ? exitedText(named(pid), freed.map(claimShown)) : "",
				locks.length === 0
					? ""
					: // How the grace works is said once per context; after that, the two choices in a line.
						rt.firstTime("exit-grace")
						? `${locks.join(", ")} ${one ? "stays" : "stay"} yours for ${rt.exitGraceText()} more, for a next job: claim ${one ? "it" : "them"} again with that job's pid to keep ${one ? "it" : "them"}. Done with ${one ? "it" : "them"}? Release now, since others may be in line: telecom({ action: "release", paths: ${JSON.stringify(locks)} }).`
						: `${locks.join(", ")} ${one ? "stays" : "stay"} yours for ${rt.exitGraceText()} more: claim again with the next job's pid, or release.`,
			]
				.filter(Boolean)
				.join(" ");
			const heading = freed.length > 0 ? `${plural(freed.length, "claim")} released` : `process ${named(pid)} exited`;
			told.push({ heading, text, line: freed.length > 0 ? text : `Process ${named(pid)} exited. ${text}` });
			fresh = true;
		}
		for (const { pid } of awaited) {
			if (gone.some((c) => c.pid === pid)) continue;
			const text = "You were waiting for it: read its result and carry on.";
			told.push({ heading: `process ${named(pid)} exited`, text, line: `Process ${named(pid)} exited. ${text}` });
			fresh = true;
		}
		// Locks kept for a next job that did not come.
		const over = new Map<number, string[]>();
		for (const [pattern, grace] of rt.exitGrace) {
			if (!me.claims.some((c) => c.pattern === pattern)) rt.exitGrace.delete(pattern);
			else if (now >= grace.until) over.set(grace.pid, [...(over.get(grace.pid) ?? []), pattern]);
		}
		for (const [pid, patterns] of over) {
			rt.releaseClaims(me, me.claims.filter((c) => patterns.includes(c.pattern)), `process ${pid} exited`);
			const text = exitedText(String(pid), patterns);
			told.push({ heading: `${plural(patterns.length, "claim")} released`, text, line: text });
		}
		const only = told.length === 1 ? told[0] : undefined;
		if (told.length === 0) return;
		const content = only ? `**📡 ${only.heading}**\n\n${only.text}` : `**📡 processes exited**\n\n${told.map((t) => t.line).join("\n")}`;
		rt.inject(MESSAGE_TYPES.claim, content, {}, fresh ? "wake" : "passive");
	}

	/** Claims that lapsed and the model was not yet told of (`tellLapsed`). */
	const lapsedUntold: { claim: Claim; at: number }[] = [];

	/**
	 * One notice for claims lapsing close together. Claims made together lapse heartbeats apart,
	 * and each lapse was its own notice: a run of them for one idle spell. While another claim is
	 * due within `EXPIRY_NOTICE_HOLD_MS` (or a quarter of the TTL), the notice waits for it, at
	 * most that long after the first lapse. A claim made again meanwhile is no news.
	 */
	function tellLapsed(me: Presence, now: number): void {
		for (let i = lapsedUntold.length - 1; i >= 0; i--) {
			const untold = lapsedUntold[i]?.claim;
			if (untold && me.claims.some((c) => claimKey(c) === claimKey(untold))) lapsedUntold.splice(i, 1);
		}
		const oldest = lapsedUntold[0]?.at;
		if (oldest === undefined) return;
		// A quarter of the TTL at most: claims made together are seconds apart, not a TTL.
		const hold = Math.min(EXPIRY_NOTICE_HOLD_MS, rt.cfg.claimTtlMs / 4);
		const more = me.claims.some((c) => c.expiresAt <= now + hold);
		if (more && now - oldest < hold) return;
		const lapsed = [...new Set(lapsedUntold.splice(0).map((l) => claimShown(l.claim)))];
		const paths = lapsed.filter((p) => !isResource(p));
		const locks = lapsed.filter((p) => isResource(p));
		const count = lapsed.length;
		// Two kinds, told apart: a path claim is kept by edits inside it, a lock only by a run in
		// progress or by claiming it again, and a lock matches no path, so it is never "unused".
		const minutes = rt.claimTtlMinutes();
		const why = [
			paths.length > 0 ? `No edits inside ${paths.length === 1 ? "it" : "them"} for ${minutes} minutes, so peers may work there now.` : "",
			locks.length > 0
				? `${locks.join(", ")} ${locks.length === 1 ? "was" : "were"} not claimed again within ${minutes} minutes while you were idle, so the next in line may take ${locks.length === 1 ? "it" : "them"} now.`
				: "",
		]
			.filter(Boolean)
			.join(" ");
		// Named, so "claim again" can be acted on: the model may hold claims from hours ago.
		const named = paths.length > 0 ? ` Expired: ${clip(paths.join(", "), EXPIRED_SHOWN)}.` : "";
		rt.inject(MESSAGE_TYPES.claim, `**📡 ${plural(count, "claim")} expired**\n\n${why}${named} Claim again if you still need ${count === 1 ? "it" : "them"}.`, {}, "passive");
	}

	function heartbeat(): void {
		const me = rt.self;
		if (!me || !rt.transport) return;
		const now = Date.now();
		releaseExited(me, now);
		holdClaims(me, now);
		const lapsed = me.claims.filter((c) => c.expiresAt <= now);
		me.claims = me.claims.filter((c) => c.expiresAt > now);
		// Released at `expiresAt`, as peers expect, and logged at once; only the model's notice waits.
		const minutes = rt.claimTtlMinutes();
		const lapsedPaths = lapsed.filter((c) => !isResource(c.pattern));
		const paths = lapsedPaths.map((c) => c.pattern);
		const locks = lapsed.filter((c) => isResource(c.pattern)).map((c) => c.pattern);
		if (paths.length > 0) rt.logEntry("release", `claim expired (no edits inside for ${minutes} min): ${lapsedPaths.map(claimShown).join(", ")}`, paths);
		if (locks.length > 0) rt.logEntry("release", `lock lapsed (not claimed again within ${minutes} min): ${locks.join(", ")}`, locks);
		for (const c of lapsed) lapsedUntold.push({ claim: c, at: now });
		if (paths.length > 0) {
			// Peers these held back may go ahead. Published first: they look at this record. Whoever
			// waits for a lapsed lock sees it in the record too, and takes it.
			rt.publish();
			rt.tellReleased(me, lapsedPaths, true);
		}
		tellLapsed(me, now);
		adoptRepo(me);
		const branch = readBranch(me.projectRoot);
		if (branch) me.branch = branch;
		else delete me.branch;
		// A run can last hours, and a crash in it would leave the session under the name of what it
		// did before: the name follows the task here too, not only when a run ends.
		rt.nameSession();
		rt.persistTask();
		rt.publish();
		try {
			rt.transport.sweep();
		} catch (error) {
			rt.report("sweep", error);
		}
		rt.step("log", () => rt.log.sweep(() => new Set(rt.readPeers().map((p) => p.id))));
	}

	// ------------------------------------------------------------------ leaving

	/** Stop the loop and drop what only a connected session needs. The records are the caller's. */
	function halt(): void {
		if (timer) clearInterval(timer);
		timer = null;
		inbound.clear();
		guard.clear();
		rt.exitGrace.clear();
		rt.endSteps();
		waiting.clear();
		rt.briefState = null;
		rt.resetTeam([]);
	}

	function openElsewhere(pid: number): string {
		return `this session is also open in pi process ${pid}, which keeps the telecom line`;
	}

	/** Leave the switchboard without touching the records, which belong to someone else now. */
	function backOff(reason: string): void {
		halt();
		rt.self = null;
		// The log file is the other process's now, like the record: nothing pending is written.
		rt.log.abandon();
		rt.ledger.abandonAll();
		// Held messages would wait for a run end that no longer reaches them (`rt.self` is gone).
		rt.flushLater();
		rt.unavailable = reason;
		rt.showOff("session open elsewhere");
		rt.notifyUser(`telecom: ${reason}`, "warning");
	}

	function stop(keepLine = false): void {
		halt();
		rt.forgetWakes();
		rt.flushLater();
		const { transport, self: me } = rt;
		// A reload is not a departure: the next runtime of this session continues the same log.
		// Subagents come and go with every delegation; their arrivals and departures are not history.
		// Nor is a session nothing ran in: it never joined the log (`Runtime.setState`).
		if (me && !keepLine && me.role !== "child" && me.provisional !== true) rt.logEntry("leave", "left");
		rt.step("log", () => {
			const written = rt.log.close();
			if (written && !written.ok) rt.report("log", written.reason);
		});
		if (keepLine) {
			// A reload: the replacement runtime takes over this record and inbox within moments, so
			// peers never see this agent leave and nothing sent meanwhile is lost.
			parkForReload();
			rt.self = null;
			return;
		}
		const waiting = rt.ledger.abandonAll();
		if (transport && me) {
			for (const ask of waiting) {
				rt.step("withdraw", () => rt.sendEvent(ask.to, { topic: "ask.withdrawn", data: { askId: ask.id } }, ""));
			}
			// A failed release notice must not leave a disabled session on the switchboard.
			rt.step("release", () => rt.tellReleased(me, me.claims));
			// Marked before the record goes, so no peer ever finds it missing without the mark: a
			// clean leave counts at once, in their next brief and refresh, not one refresh later.
			transport.markLeft(me.id);
			try {
				transport.removePresence(me.id);
				transport.removeInbox(me.id);
			} catch {
				/* the sweep of whoever is left will clean up */
			}
		}
		rt.self = null;
		rt.hideWidget();
		rt.clearStatus();
	}

	// ------------------------------------------------------------------ reloads

	function parkForReload(): void {
		const me = rt.self;
		if (!rt.transport || !me) return;
		const state: Handoff = {
			pid: process.pid,
			at: Date.now(),
			callsign: me.callsign,
			...(me.formerly ? { formerly: me.formerly } : {}),
			startedAt: me.startedAt,
			claims: me.claims,
			...(me.task ? { task: me.task } : {}),
			...(me.taskAt ? { taskAt: me.taskAt } : {}),
			...(rt.taskExplicit ? { taskExplicit: true } : {}),
			inboundAsks: rt.ledger.inbound().map(({ id, from, fromCallsign, text, at, async }) => ({ id, from, fromCallsign, text, at, ...(async ? { async } : {}) })),
			contesters: [...rt.contesters].map(([pattern, who]) => [pattern, [...who]]),
			abandonedAsks: rt.ledger.lateCandidates(),
			asyncAsks: rt.ledger.asyncOpen(),
			sentAsks: rt.ledger.sentAsks(),
			...(me.queued?.length ? { queued: me.queued } : {}),
			...(me.blockedOn?.length ? { blockedOn: me.blockedOn, ...(me.blockedSince ? { blockedSince: me.blockedSince } : {}) } : {}),
			...(me.jobs?.length ? { jobs: me.jobs } : {}),
			...(me.state === "idle" && me.stateSince !== undefined ? { idleSince: me.stateSince } : {}),
			recent: me.recent,
		};
		rt.transport.writeHandoff(me.id, state);
	}

	/** The state a previous runtime of this session parked — only from this process, and only if fresh. */
	function takeReloadHandoff(id: string): Handoff | null {
		if (!rt.transport) return null;
		const raw = rt.transport.takeHandoff(id) as Partial<Handoff> | null;
		if (!raw || raw.pid !== process.pid || typeof raw.at !== "number" || Date.now() - raw.at > HANDOFF_MAX_AGE_MS) {
			return null;
		}
		return raw as Handoff;
	}

	// ------------------------------------------------------------------ joining

	function connect(ctx: ExtensionContext): Presence | null {
		rt.ctx = ctx;
		try {
			const id = ctx.sessionManager.getSessionId();
			if (!id) return null;
			if (rt.self && rt.self.id !== id) stop();
			const rootResult = transportRoot();
			if (!rootResult.ok) {
				rt.unavailable = rootResult.reason;
				rt.report("transport", rootResult.reason);
				return null;
			}
			rt.unavailable = null;
			const transport = openTransport(rootResult.path);
			rt.transport = transport;
			transport.sweep();
			const projectRoot = findProjectRoot(ctx.cwd);
			const repo = findRepo(projectRoot);
			const live = transport.readPeers();
			// Open in another pi process already (`pi -c` in a second terminal): that one keeps the line.
			// Asked before anything is written: until the first refresh noticed, this process read and
			// removed the other's messages, and its record showed none of the other's claims.
			const elsewhere = live.find((p) => p.id === id && p.pid !== process.pid);
			if (elsewhere) {
				backOff(openElsewhere(elsewhere.pid));
				return null;
			}
			const peers = live.filter((p) => p.id !== id);
			const lineage = detectLineage({
				env: process.env,
				// Optional call: a host without session headers simply has no foreground children.
				parentSessionFile: ctx.sessionManager.getHeader?.()?.parentSession,
				peers,
				pid: process.pid,
				selfId: id,
			});
			const mates = peers.filter((p) => sameRepo(p, { projectRoot, repo }));
			const taken = new Set(mates.map((p) => p.callsign));
			const remembered = rememberedCallsign(ctx, id);
			const handoff = takeReloadHandoff(id);
			const parent = lineage.parent ? peers.find((p) => p.id === lineage.parent) : undefined;
			// A subagent inherits its parent's environment, PI_TELECOM_CALLSIGN included: that address
			// belongs to the parent. A child takes a suffix or its own number.
			// A fork can inherit the parent's entries too. In number mode only restore its own.
			const saved = remembered?.own || !rt.cfg.numbers ? remembered?.callsign : undefined;
			const wanted =
				lineage.role === "child"
					? ((saved && !taken.has(saved) ? saved : undefined) ??
						(parent && !rt.cfg.numbers ? childCallsign(parent.callsign, taken) : undefined))
					: (rt.cfg.callsign ?? saved);
			const preferred = handoff?.callsign ?? wanted;
			// A new session nothing has run in holds its word only for now (`Presence.provisional`).
			// Every `pi` starts in one and takes the first free word, so after a restart the sessions
			// being resumed found their words held by each other's empty windows, took the next free
			// ones, and the whole team was renamed. A session that has run takes its word back.
			// One its human named is in use all the same, and keeps the word it was given.
			const provisional = lineage.role !== "child" && !hasRun(ctx) && !remembered?.chosen;
			const takesBack = lineage.role !== "child" && !provisional && preferred !== undefined && reclaimable(preferred, mates);
			const callsign = takesBack ? preferred : pickCallsign(taken, preferred, rt.cfg.numbers ? id : undefined);
			// Renamed all the same (a session that has run holds the word): teammates' contexts know
			// this session by the old one. Only a word it held itself: a fork remembers its parent's.
			const formerly =
				handoff?.formerly ?? (lineage.role !== "child" && remembered?.own && remembered.callsign !== callsign ? remembered.callsign : undefined);
			const now = Date.now();
			const branch = readBranch(projectRoot);
			// The task a restart would lose (`Runtime.persistTask`), with its age: the board shows how
			// old it is. One set on purpose stays until it is set again (`turns.ts`).
			const stored = lineage.role === "child" ? undefined : rememberedTask(ctx, id);
			const kept = handoff ? undefined : stored;
			const task = handoff?.task ?? kept?.task;
			const taskAt = handoff?.task ? handoff.taskAt : kept?.at;
			const me: Presence = {
				v: WIRE_VERSION,
				id,
				callsign,
				...(lineage.role !== "child" ? { provisional } : {}),
				...(formerly && formerly !== callsign ? { formerly } : {}),
				pid: process.pid,
				ticks: processStartTicks(process.pid),
				cwd: ctx.cwd,
				projectRoot,
				repo,
				role: lineage.role,
				...(lineage.parent ? { parent: lineage.parent } : {}),
				waitingOn: [],
				state: "idle",
				stateSince: typeof handoff?.idleSince === "number" ? handoff.idleSince : now,
				claims: handoff?.claims ?? [],
				recent: Array.isArray(handoff?.recent) ? handoff.recent : [],
				// A reloaded runtime keeps its seniority, so it never loses its callsign to a newcomer.
				startedAt: handoff?.startedAt ?? now,
				heartbeatAt: now,
				...(branch ? { branch } : {}),
				...(ctx.model?.id ? { model: ctx.model.id } : {}),
				...(task ? { task } : {}),
				...(taskAt ? { taskAt } : {}),
				...(Array.isArray(handoff?.queued) && handoff.queued.length > 0 ? { queued: handoff.queued } : {}),
				...(Array.isArray(handoff?.blockedOn) && handoff.blockedOn.length > 0
					? { blockedOn: handoff.blockedOn, ...(typeof handoff.blockedSince === "number" ? { blockedSince: handoff.blockedSince } : {}) }
					: {}),
				...(Array.isArray(handoff?.jobs) && handoff.jobs.length > 0 ? { jobs: handoff.jobs } : {}),
			};
			rt.self = me;
			// The log continues what this session's file holds (a resume, a reload); a reload is no join.
			rt.log.open(transport.root, id);
			// A session nothing has run in joins the log with its first run (`Runtime.setState`): the
			// window every `pi` opens before a resume would otherwise fill it with joins and leaves.
			if (!handoff && lineage.role !== "child" && !provisional) rt.logEntry("join", me.formerly ? `joined (was ${me.formerly})` : "joined");
			rt.taskExplicit = handoff ? handoff.taskExplicit === true : kept?.explicit === true;
			// What the session file already says is not written to it again.
			if (stored && stored.task === task && stored.explicit === rt.taskExplicit) rt.notePersistedTask(stored.task, stored.explicit);
			for (const ask of handoff?.inboundAsks ?? []) rt.ledger.noteInbound(ask);
			if (Array.isArray(handoff?.abandonedAsks)) rt.ledger.restoreAbandoned(handoff.abandonedAsks);
			if (Array.isArray(handoff?.asyncAsks)) rt.ledger.restoreAsync(handoff.asyncAsks);
			if (Array.isArray(handoff?.sentAsks)) rt.ledger.restoreSent(handoff.sentAsks);
			for (const [pattern, who] of handoff?.contesters ?? []) rt.contesters.set(pattern, new Map(who));
			// Also when the word is kept but its entry does not say this session held it (a fork's, an
			// older telecom's): the next resume then knows it for its own.
			if (callsign !== remembered?.callsign || !remembered.own) rt.persistCallsign(remembered?.chosen === true && callsign === remembered.callsign);
			// Back after a `/telecom off` or a resume: an old leave mark must not make a later one-read
			// miss of this record count as a departure.
			transport.clearLeft(id);
			rt.publish();
			rt.peers = transport.readPeers();
			// Two sessions starting in the same instant can both pick the same free word. Settle it
			// now, before the first prompt, rather than on the first tick.
			if (mustYield(me, rt.peers)) yieldCallsign(me, rt.peers);
			rt.resetTeam(rt.peers);
			teamIds = new Map(rt.team(rt.present).map((p) => [p.id, { role: p.role, callsign: p.callsign }]));
			// Its human resumed "alpha" and the footer says another word: say why, once.
			if (!handoff && me.formerly) rt.notifyUser(`telecom: this session was ${me.formerly}; a session at work holds that callsign now, so it is ${me.callsign}`);
			tickCount = 0;
			lastBeat = Date.now();
			lastTick = Date.now();
			timer ??= setInterval(tick, rt.cfg.tickMs);
			timer.unref?.();
			rt.updateStatus();
			return me;
		} catch (error) {
			rt.unavailable = messageOf(error);
			rt.report("start", error);
			stop();
			return null;
		}
	}

	// ------------------------------------------------------------------ session hooks

	rt.on("session_start", (_event, ctx) => {
		rt.ctx = ctx;
		// pi clears extension statuses when it rebinds a session: set the footer again.
		rt.forgetStatus();
		rt.cfg = readConfig();
		const remembered = rememberedEnabled(ctx);
		rt.enabled = remembered ?? !rt.cfg.disabled;
		if (rt.enabled) connect(ctx);
		// Turned off by the human (not by the environment): the footer says so, as a reminder.
		else if (remembered === false) rt.showOff();
	});

	rt.on("session_shutdown", (event) => {
		stop(event?.reason === "reload");
	});

	rt.on("session_compact", () => {
		rt.awareness.markCompacted();
		rt.noteCompaction();
		// The summary may have dropped the team picture: the next prompt gets a full brief.
		rt.requestFullBrief();
	});

	// pi summarizes: between runs, a message that arrives now would reach no run (`noteSummarizing`).
	rt.on("session_before_compact", () => rt.noteSummarizing());
	rt.on("session_before_tree", () => rt.noteSummarizing());

	// The human went to another point of the session: the context may hold neither the brief nor the
	// files read since, as after a compaction, and re-reads made on the branch it left did not happen.
	rt.on("session_tree", () => {
		rt.awareness.markRewound();
		rt.noteCompaction();
		rt.requestFullBrief();
	});

	rt.on("session_info_changed", () => {
		if (rt.self) rt.publish();
	});

	rt.on("model_select", (event) => {
		if (!rt.self) return;
		rt.self.model = event.model.id;
		rt.publish();
	});

	return { connect, stop };
}
