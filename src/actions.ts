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
import { callsignsOf, holdsOf, lineFor } from "./locks.ts";
import { displayPath, isWithin, laneIn, laneName, workingCheckout } from "./project.ts";
import { OFF_TEXT, type Runtime } from "./runtime.ts";
import { deliveryReport, fail, ok, TOOL_SPEC, type ToolAction, type ToolParams, type ToolResult } from "./tool.ts";
import { BLOCKED_CAP, type Claim, CLAIMS_CAP, type Envelope, GROUP_CAP, jobRuns, type Presence, QUEUED_CAP, readStartTicks, type Transport } from "./transport.ts";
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
	mine: string;
	/** This agent named the checkout its claim binds in. */
	scoped: boolean;
	/** `mine`, relative to the checkout it is written against. */
	relative: string;
	owner: Presence;
	theirs: string;
	/** The checkout the owner's claim names, if it names one. */
	theirsIn?: string;
	what: string;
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

/**
 * Lane overlaps as a claim's result tells them. A wide claim ("e2e/**") overlaps every claim a
 * teammate holds under it in one worktree: told one by one, each with its note and the worktree's
 * path, they were most of a 3,000-character result. Several in one worktree are one clause.
 */
function laneOverlapText(overlaps: readonly LaneOverlap[]): string {
	const groups = new Map<string, LaneOverlap[]>();
	for (const o of overlaps) {
		const key = `${o.mine}\u0000${o.owner}\u0000${o.lane}`;
		groups.set(key, [...(groups.get(key) ?? []), o]);
	}
	return [...groups.values()]
		.map((group) => {
			const [first] = group;
			if (!first) return "";
			if (group.length === 1) return `"${first.mine}" overlaps ${first.owner}'s claim "${first.theirs}"${first.note ? ` (${first.note})` : ""} in ${first.lane}`;
			const named = group.slice(0, LANE_OVERLAPS_SHOWN).map((o) => `"${o.relative}"`);
			const more = group.length - named.length;
			return `"${first.mine}" overlaps ${group.length} of ${first.owner}'s claims in ${first.lane}: ${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
		})
		.filter(Boolean)
		.join("; ");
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
		return ok(rt.boardText(params.scope ?? "project"), { callsign: me.callsign, peers: rt.team().map((p) => p.callsign) });
	}

	/**
	 * Set the task peers see, and whom this agent waits for (`waitingFor`, published as `blockedOn`).
	 * Waits outlive a new status (progress reports were dropping waits their agents still had):
	 * `waitingFor` replaces them, `[]` clears them, and a message marked `unblocks` ends one.
	 */
	function statusAction({ me, params, message }: ActionCall): ToolResult {
		const declaring = params.waitingFor !== undefined;
		if (!message && !declaring) {
			const waits = me.blockedOn?.length ? `; waiting for ${callsignsOf(me.blockedOn, rt.readPeers(), me.id).join(", ")}` : "";
			return ok(`your task as peers see it: ${me.task ?? "(none)"}${waits}`);
		}
		const peers = rt.readPeers();
		const ids: string[] = [];
		for (const name of (params.waitingFor ?? []).map((w) => w.trim()).filter(Boolean)) {
			const target = resolveTarget(name, me, peers);
			if (!target.ok) return fail(`waitingFor: ${target.reason} Nothing was changed.`);
			if (!ids.includes(target.peer.id)) ids.push(target.peer.id);
		}
		if (ids.length > BLOCKED_CAP) {
			return fail(`waitingFor names ${ids.length} agents, and at most ${BLOCKED_CAP} are kept. Name the ones you are blocked on right now. Nothing was changed.`);
		}
		const waited = (me.blockedOn?.length ?? 0) > 0;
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
		}
		// Declaring resets the stall timers: only when the agent says something about its waits. A
		// wait on this agent that it ended since (`unblocks`) closes no cycle.
		const cycle = declaring ? waiting.declare(withoutEnded(me, peers, "unblocked")) : null;
		rt.publish();
		const kept = me.blockedOn ?? [];
		const names = callsignsOf(kept, peers, me.id);
		// The task is not said back: the agent just wrote it, and over a day the echo was most of
		// what `status` returned. Only when peers see less than it wrote, and then as what they
		// see, not as a correction: told it was cut, a model sends the status again.
		const task = message ? `status set${cut ? ` — peers see: ${me.task}` : ""}` : "task unchanged";
		// How a wait works is explained once per context (`Runtime.firstTime`), like the rest below.
		const waits = declaring
			? ids.length > 0
				? ` · waiting for ${names.join(", ")}${
						rt.firstTime("wait")
							? ". You are woken when one of them finishes a run or leaves. The wait lasts until one sends you a message that unblocks you, or you clear it with waitingFor: []; status keeps it."
							: ""
					}`
				: waited
					? " · no longer waiting for anyone"
					: ""
			: kept.length > 0 && message
				? ` · still waiting for ${names.join(", ")}`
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
		return ok(`${task}${waits}${waitedOn}${cycle ? `\n${cycle}` : ""}`, kept.length > 0 ? { waitingFor: names } : {});
	}

	/** The checks `send` and `ask` share: a target (`to`, or whoever owns `paths`) and a message. */
	function messageTarget({ me, params, message }: ActionCall): Target {
		const paths = pathsOf(params);
		if (!params.to?.trim() && paths.length === 0) {
			return { ok: false, reason: `"${params.action}" needs \`to\` (a callsign from the board), or \`paths\` to reach whoever claims or last changed them` };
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

	function sendAction(call: ActionCall): ToolResult {
		const targets = sendTargets(call);
		if (typeof targets === "string") return fail(targets);
		const defer = call.params.interrupt === false;
		const extra: Partial<Envelope> = {
			...(defer ? { defer: true as const } : {}),
			...(call.params.unblocks === true ? { unblocks: true as const } : {}),
			...(targets.length > 1 ? { group: targets.map((t) => t.peer.callsign) } : {}),
		};
		const reached: string[] = [];
		const shown: string[] = [];
		const failed: string[] = [];
		const reasons: string[] = [];
		for (const target of targets) {
			const sent = call.net.deliver(rt.envelope(target.peer.id, "message", call.message, extra));
			if (!sent.ok) {
				failed.push(target.peer.callsign);
				reasons.push(sent.reason);
				continue;
			}
			rt.noteContact(target.peer.id);
			if (call.params.unblocks === true) note(unblockedAt, target.peer.id);
			reached.push(target.peer.callsign);
			shown.push(`${targetName(target)} (${stateHint(target.peer, call.me, rt.peers, { deferred: defer })})`);
		}
		const only = targets.length === 1 ? targets[0] : undefined;
		if (only) return reached.length > 0 ? ok(`sent to ${shown[0]}`, { to: only.peer.callsign }) : fail(reasons[0] ?? "not delivered");
		if (reached.length === 0) return fail(`not delivered to anyone: ${reasons.join("; ")}`, { failed });
		const missed = failed.length > 0 ? `\nNot delivered to ${failed.join(", ")}: ${reasons.join("; ")}` : "";
		// That each recipient sees the others is said once per context.
		const seen = rt.firstTime("send-group") ? " Each sees who else got it." : "";
		return ok(`sent to ${shown.join("; ")}.${seen}${missed}`, { reached, failed });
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
		return ok(`asked ${targetName(target)} (${stateHint(peer, me, rt.peers)}) — handle ${env.id}${how}`, { to: peer.callsign, askId: env.id });
	}

	function replyAction(call: ActionCall): ToolResult {
		const { me, net, params, message } = call;
		if (!message) return fail('"reply" needs a `message`');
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
				return ok(`no ask from ${target.peer.callsign} was waiting, so this went as a message: ${text}`, { ...sent.details, asMessage: true });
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
			return ok(`"${askId}" is your own ask to ${own.toCallsign}, so this went to them as a message: ${sent.content[0]?.text ?? ""}`, { ...sent.details, asMessage: true });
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
		return ok(`replied to ${to.callsign}`, { to: to.callsign, askId });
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
		return ok(`broadcast to ${deliveryReport(reached, failed)}${about}`, { reached, failed });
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
					const what = `"${claimShown(mine)}" overlaps ${peer.callsign}'s claim "${claimShown(theirs)}"${theirs.note ? ` (${theirs.note})` : ""}`;
					if (pattern === null || relative === null) {
						// Outside the repository there is one copy, and no lanes: two claims there that
						// overlap always conflict. An outside claim never overlaps one inside.
						if (pattern === null && relative === null && claimsOverlap(mine.pattern, theirs.pattern, me.projectRoot)) {
							conflicts.push({ mine: mine.pattern, scoped: true, relative: mine.pattern, owner: peer, theirs: theirs.pattern, what });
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
					} else conflicts.push({ mine: mine.pattern, scoped: mine.checkout !== undefined, relative, owner: peer, theirs: theirs.pattern, ...(theirs.checkout ? { theirsIn: theirs.checkout } : {}), what });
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
		if (!HOME_RELATIVE.test(pattern.trim()) && isWithin(absolutePattern(pattern, me.projectRoot), me.projectRoot)) return { pattern };
		// Resolved as the guard resolves the paths it checks: a symlink or `~` names the same files.
		const path = canonicalPattern(pattern, me.projectRoot);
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
	function lockConflicts(me: Presence, names: readonly string[], now: number): Map<string, string> {
		/** Lock name → why it is not free: "held by …" or "free, but … is first in line". */
		const conflicts = new Map<string, string>();
		if (names.length === 0) return conflicts;
		const rivals = lockRivals(me);
		for (const name of names) {
			// A lock this agent holds is its own to claim again, whoever is in line for it: a holder
			// renewing it (for its next job) was told the lock was free and the first waiter's.
			if (me.claims.some((c) => c.expiresAt > now && sameResource(c.pattern, name))) continue;
			const hold = holdsOf(name, rivals, now)[0];
			if (hold) {
				const { peer, claim } = hold;
				conflicts.set(name, `held by ${peer.callsign} since ${ago(claim.since, now)} (${holderState(peer, now)})${claim.note ? ` — ${claim.note}` : ""}`);
				continue;
			}
			const line = lineFor(name, [me, ...rivals]).filter((w) => w.peer.id === me.id || now - w.peer.heartbeatAt <= UNRESPONSIVE_MS);
			const first = line[0];
			if (first && first.peer.id !== me.id) conflicts.set(name, `free, but ${first.peer.callsign} is first in line for it and takes it now`);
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

	/** Put this agent in line for `names` (or keep its place); what it is told about each. */
	function joinLines(
		me: Presence,
		names: readonly string[],
		conflicts: ReadonlyMap<string, string>,
		now: number,
	): { queued: string[]; full: string[]; text: string[] } {
		const queued: string[] = [];
		const full: string[] = [];
		const line = me.queued ?? [];
		for (const name of names) {
			if (!line.some((q) => sameResource(q.pattern, name))) {
				if (line.length >= QUEUED_CAP) {
					full.push(name);
					continue;
				}
				line.push({ pattern: name, since: now });
			}
			queued.push(name);
		}
		if (line.length > 0) me.queued = line;
		const everyone = [me, ...lockRivals(me)];
		const text = queued.map((name) => {
			const order = lineFor(name, everyone).map((w) => w.peer);
			const ahead = order.slice(0, Math.max(0, order.findIndex((p) => p.id === me.id))).map((p) => p.callsign);
			// Every time: it is not held. Once per context: that waiting needs no polling, and the way out.
			const how = rt.firstTime("queue")
				? ` You get it, and are woken, when it frees, so there is nothing to poll. Leave the line with telecom({ action: "release", paths: ["${name}"] }).`
				: " You are woken when it is.";
			return `queued for ${name}${conflicts.has(name) ? `, ${conflicts.get(name)}` : ""}${ahead.length > 0 ? `; ahead of you: ${ahead.join(", ")}` : ""}. Not yours yet.${how}`;
		});
		if (full.length > 0) {
			text.push(`Not queued for ${full.join(", ")}: you are already in line for ${QUEUED_CAP} locks. Leave one first: telecom({ action: "release", paths: ["…"] }).`);
		}
		return { queued, full, text };
	}

	function claimAction({ me, params, message }: ActionCall): ToolResult {
		const asked = pathsOf(params);
		if (asked.length === 0) return fail('"claim" needs `paths` — project-relative paths or globs, or a lock name such as "@cargo"');
		// A pid that is not running (a job that already ended, a typo) is no reason to turn the claim
		// away: it is made as a normal claim, and the result says so.
		const askedPid = params.pid;
		const pid = askedPid !== undefined && Number.isSafeInteger(askedPid) && askedPid > 0 && jobRuns(askedPid, null) ? askedPid : undefined;
		// Where the process started, so a reused pid is not mistaken for it.
		const pidStart = pid === undefined ? null : readStartTicks(pid);
		const patterns: string[] = [];
		/** Each path claim's checkout, when it names one. */
		const scopes = new Map<string, string>();
		const wide: string[] = [];
		const literal: string[] = [];
		const checkouts = knownCheckouts(me);
		const badNames: string[] = [];
		const negated: string[] = [];
		for (const raw of asked) {
			if (NEGATED.test(raw)) {
				negated.push(raw);
				continue;
			}
			if (isResource(raw)) {
				const name = raw.trim();
				if (!isResourceName(name)) badNames.push(raw);
				else if (!patterns.includes(resourceKey(name))) patterns.push(resourceKey(name));
				continue;
			}
			const scoped = claimPattern(me, raw);
			const outside = isOutsideClaim(scoped.pattern, me.projectRoot);
			// An outside claim over a checkout would hold back edits in it that its claims govern.
			if (outside && [...checkouts].some((c) => claimsOverlap(scoped.pattern, c, me.projectRoot))) wide.push(raw);
			else if (outside && namesGlobLiterally(scoped.pattern)) literal.push(raw);
			else if (!patterns.includes(scoped.pattern)) {
				patterns.push(scoped.pattern);
				if (scoped.checkout) scopes.set(scoped.pattern, scoped.checkout);
			}
		}
		const scopedOf = (pattern: string): Scoped => {
			const checkout = scopes.get(pattern);
			return checkout ? { pattern, checkout } : { pattern };
		};
		// Like a held path below, a refused pattern does not cost the others.
		const away = [
			wide.length > 0 ? coversRepoRefusal(wide) : "",
			literal.length > 0 ? literalGlobRefusal(literal) : "",
			badNames.length > 0 ? badNameRefusal(badNames) : "",
			negated.length > 0 ? negatedRefusal(negated) : "",
		]
			.filter(Boolean)
			.join("\n");
		if (patterns.length === 0) return fail(away, { refused: [...wide, ...literal, ...badNames, ...negated] });
		const now = Date.now();
		/**
		 * The process a claim lasts for: this call's, else the one a live claim being made again
		 * already had, while it still runs. One that has exited is not carried over: the claim would
		 * be released for that exit moments after the result said it was renewed for the TTL (an
		 * agent claiming a lock again for its next job, without a pid, was told "another 120 min" and
		 * then "process … exited, stays yours for 2 min more").
		 */
		/** Processes a claim made again was tied to and that have exited: the agent is told, since the
		 *  heartbeat that would have told it finds nothing tied to them any more. */
		const ended = new Set<number>();
		const tied = (prior?: Claim): Pick<Claim, "pid" | "pidStart"> => {
			if (askedPid !== undefined) return pid !== undefined ? { pid, ...(pidStart ? { pidStart } : {}) } : {};
			if (!prior?.pid || prior.expiresAt <= now) return {};
			if (!jobRuns(prior.pid, prior.pidStart ?? null)) {
				ended.add(prior.pid);
				return {};
			}
			return { pid: prior.pid, ...(prior.pidStart ? { pidStart: prior.pidStart } : {}) };
		};
		/** The process a claim made by this call lasts for, whether named now or kept from before. */
		const pidOf = (pattern: string): number | undefined => me.claims.find((c) => c.pattern === pattern)?.pid;
		const paths = patterns.filter((p) => !isResource(p));
		const locks = patterns.filter(isResource);
		const { conflicts, lanes } = claimConflicts(me, paths.map(scopedOf), now);
		const lockHeld = lockConflicts(me, locks, now);
		// A held path does not cost the free ones: models that got an all-or-nothing refusal
		// tended to drop the whole claim and edit unclaimed.
		const held = new Set(conflicts.map((c) => c.mine));
		const holds = (pattern: string): boolean => me.claims.some((c) => c.pattern === pattern && c.expiresAt > now);
		const busyLocks = locks.filter((l) => lockHeld.has(l));
		// Without a line to stand in, several locks are taken together or not at all: an agent that
		// asks for a lane and its runtime wants both, and each time it got one of two it released it
		// seconds later, having held up whoever claimed it meanwhile. A lock it holds is renewed.
		const freeLocks = locks.filter((l) => !lockHeld.has(l));
		const leftFree = params.queue === false && busyLocks.length > 0 ? freeLocks.filter((l) => !holds(l)) : [];
		// A record carries `CLAIMS_CAP` claims: one made past it would bind nobody (`transport.ts`).
		// Locks first, since a path that does not fit can be claimed as part of a folder.
		const others = me.claims.filter((c) => !patterns.includes(c.pattern)).length;
		let room = CLAIMS_CAP - others;
		const fits = (): boolean => room-- > 0;
		const wantedLocks = freeLocks.filter((l) => !leftFree.includes(l));
		const grantedLocks = wantedLocks.filter(fits);
		const wantedPaths = paths.filter((p) => !held.has(p));
		const grantedPaths = wantedPaths.filter(fits);
		const over = [...wantedLocks, ...wantedPaths].filter((p) => !grantedLocks.includes(p) && !grantedPaths.includes(p));
		// A held lock is waited for unless the call says not to: nearly every refusal was followed
		// by the same claim with `queue: true`, and agents that skipped it negotiated by message.
		const line = params.queue !== false ? joinLines(me, busyLocks, lockHeld, now) : null;
		const refused = [...held, ...(line ? line.full : busyLocks), ...leftFree, ...over, ...wide, ...literal, ...badNames, ...negated];
		let refusal = "";
		if (conflicts.length > 0) {
			const owners = [...new Set(conflicts.map((c) => c.owner.callsign))];
			// The owners' claims are part of the key: one that was narrowed since is news, and a retry
			// after it is not blind.
			const blocking = conflicts.map((c) => `${c.owner.callsign}\u0002${c.theirs}\u0002${c.theirsIn ?? ""}`);
			const key = `${[...held].sort().join("\u0000")}\u0001${[...new Set(blocking)].sort().join("\u0000")}`;
			const repeated = lastClaimRefusal?.key === key && now - lastClaimRefusal.at < CLAIM_RETRY_WINDOW_MS;
			lastClaimRefusal = { key, at: now };
			refusal = `${conflicts.map((c) => c.what).join("; ")}. ${
				repeated ? `Nothing has changed since this was last refused: retrying will not help. ` : ""
			}Ask ${owners.join(" or ")} to release or split it — telecom({ action: "ask", to: "${owners[0]}", message: "…" }) — or pick other work.${scopeHint(me, conflicts)}`;
		}
		if (!line && busyLocks.length > 0) {
			const one = busyLocks.length === 1;
			const why = busyLocks.map((l) => `${l} is ${lockHeld.get(l)}`).join("; ");
			const queue =
				leftFree.length > 0
					? `You are not in line (queue: false), and ${leftFree.join(", ")} ${leftFree.length === 1 ? "was" : "were"} left free: without a line, several locks are taken together or not at all. To take what is free now and wait for the rest — you get each, and are woken, when it frees: telecom({ action: "claim", paths: ${listCall([...leftFree, ...busyLocks])} }).`
					: `You are not in line (queue: false). To wait for ${one ? "it" : "them"} — you get ${one ? "it" : "each"}, and are woken, when it frees: telecom({ action: "claim", paths: ${listCall(busyLocks)} }).`;
			refusal = [refusal, `${why}. ${queue}`].filter(Boolean).join("\n");
		}
		const full =
			over.length > 0
				? `${over.map((p) => (isResource(p) ? p : claimShown(scopedOf(p)))).join(", ")}: one session holds at most ${CLAIMS_CAP} claims, and ${grantedLocks.length + grantedPaths.length > 0 ? "with this " : ""}you hold ${others + grantedLocks.length + grantedPaths.length}. Release what you are done with — telecom({ action: "release", paths: ["…"] }) — or claim a folder in place of its files, such as "src/auth/**".`
				: "";
		const queuedText = line?.text ?? [];
		if (grantedPaths.length === 0 && grantedLocks.length === 0 && (line?.queued.length ?? 0) === 0) {
			return fail([refusal, full, away, ...queuedText].filter(Boolean).join("\n"), { refused });
		}
		// Stored without closing punctuation (a clip "…" stays): it is quoted mid-sentence elsewhere.
		const note = message ? clip(message, CLAIM_NOTE_CAP).replace(/[\s.!?]+$/, "") : "";
		for (const pattern of grantedPaths) {
			// One claim per pattern: claiming it again, in one checkout or in all, replaces it.
			const checkout = scopes.get(pattern);
			const prior = me.claims.find((c) => c.pattern === pattern);
			me.claims = me.claims.filter((c) => c.pattern !== pattern);
			me.claims.push({ pattern, since: now, expiresAt: now + rt.cfg.claimTtlMs, ...(note ? { note } : {}), ...(checkout ? { checkout } : {}), ...tied(prior) });
		}
		const renewed: string[] = [];
		for (const name of grantedLocks) {
			// Claiming a lock again renews it and keeps its `since`: that decides a race, and says how
			// long it has been held. Edits never renew a lock; only this does. An expired claim stays
			// in the record until the heartbeat, but holds nothing: claiming after it is a new claim,
			// or its old `since` would beat the waiter who took the lock meanwhile.
			const prior = me.claims.find((c) => c.pattern === name && c.expiresAt > now);
			if (prior) renewed.push(name);
			const why = note || prior?.note;
			me.claims = me.claims.filter((c) => c.pattern !== name);
			me.claims.push({ pattern: name, since: prior?.since ?? now, expiresAt: now + rt.cfg.claimTtlMs, ...(why ? { note: why } : {}), ...tied(prior) });
			// Claimed again after its process exited: it is kept for the next job (`releaseExited`).
			rt.exitGrace.delete(name);
			me.queued = me.queued?.filter((q) => !sameResource(q.pattern, name));
		}
		if (me.queued?.length === 0) delete me.queued;
		rt.publish();
		// Another session may have taken a free lock at this same moment: the earlier claim keeps it,
		// and this one goes first in line.
		const lost = grantedLocks.length > 0 ? waiting.settleRaces(rt.readPeers()) : [];
		rt.updateStatus();
		const taken = grantedLocks.filter((l) => !lost.includes(l) && !renewed.includes(l));
		const kept = renewed.filter((l) => !lost.includes(l));
		// Logged once the races are settled: a lock lost at once was never held. A renewal is not
		// logged: the holder and its `since` stay the same, and the entry that ends the hold (a
		// release, an expiry, a handoff) says when it ended, so one per renewal would only bury
		// what teammates need under a line every few minutes for as long as a build runs.
		const claimed = [...grantedPaths, ...taken];
		const claimedShown = [...grantedPaths.map((p) => claimShown(scopedOf(p))), ...taken];
		if (claimed.length > 0) rt.logEntry("claim", `claimed ${claimedShown.join(", ")}${note ? ` — ${note}` : ""}`, claimed);
		const ttl = rt.claimTtlMinutes();
		const overlap =
			lanes.length > 0
				? ` Note: ${laneOverlapText(lanes)}. Your checkouts are separate, so both claims stand, but the work meets when the branches merge; agree on one owner if it may conflict.`
				: "";
		const lines: string[] = [];
		// How a claim and a lock work is said once per context (`Runtime.firstTime`): on every call
		// it was most of what `claim` returned. What this claim lasts for is said every time.
		if (grantedPaths.length > 0) {
			// Made again without a pid, a claim keeps the process it had: say so, or the agent reads the TTL.
			const carried = new Map<number, string[]>();
			if (pid === undefined) {
				for (const p of grantedPaths) {
					const held = pidOf(p);
					if (held !== undefined) carried.set(held, [...(carried.get(held) ?? []), claimShown(scopedOf(p))]);
				}
			}
			const still = [...carried]
				.map(([held, names]) => (names.length === grantedPaths.length ? ` Still kept while process ${held} runs.` : ` ${names.join(", ")}: still kept while process ${held} runs.`))
				.join("");
			const how = rt.firstTime("claim")
				? ` Peers editing there are held back and you are told. Release with telecom({ action: "release" }) when done; ${pid !== undefined ? `kept while process ${pid} runs` : `idle claims expire after ${ttl} min`}.${still}`
				: pid !== undefined
					? ` Kept while process ${pid} runs.`
					: still;
			lines.push(
				`claimed ${grantedPaths.map((p) => claimShown(scopedOf(p))).join(", ")}${note ? ` — ${note}` : ""}.${how}${overlap}${everywhereHint(me, grantedPaths.filter((p) => !scopes.has(p)))}`,
			);
		}
		if (taken.length > 0) {
			const held = `claimed ${taken.join(", ")}${note ? ` — ${note}` : ""}: `;
			if (pid !== undefined) {
				lines.push(
					`${held}yours while process ${pid} runs${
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
		// that still runs (`tied`).
		const byPid = new Map<number | undefined, string[]>();
		for (const l of kept) byPid.set(pidOf(l), [...(byPid.get(pidOf(l)) ?? []), l]);
		for (const [held, names] of byPid) {
			lines.push(`renewed ${names.join(", ")}: ${held !== undefined ? `yours while process ${held} runs` : `yours for another ${ttl} min`}.`);
		}
		if (ended.size > 0) {
			const pids = [...ended];
			const one = pids.length === 1;
			lines.push(`${one ? "process" : "processes"} ${pids.join(", ")} had already exited, so ${one ? "it no longer holds this claim" : "they no longer hold these claims"}.`);
		}
		if (lost.length > 0) {
			lines.push(`${lost.join(", ")}: another agent took ${lost.length === 1 ? "it" : "them"} at the same moment, first. You are first in line, and woken when it frees.`);
		}
		if (askedPid !== undefined && pid === undefined && lines.length > 0) {
			lines.push(`pid ${askedPid} is not running, so this is a normal claim: idle claims expire after ${ttl} min.`);
		}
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
		if (grantedPaths.length > 0) {
			const stale = staleTaskHint(me, now);
			if (stale) lines.push(stale);
		}
		if (refusal) lines.push(`Not claimed: ${refusal}`);
		if (full) lines.push(`Not claimed: ${full}`);
		if (away) lines.push(`Not claimed: ${away}`);
		return ok(lines.join("\n"), {
			claims: me.claims.map((c) => c.pattern),
			...(refused.length > 0 ? { refused } : {}),
			...(lanes.length > 0 ? { laneOverlaps: lanes.length } : {}),
			...(line && line.queued.length > 0 ? { queued: line.queued } : {}),
			...(lost.length > 0 ? { lost } : {}),
		});
	}

	function releaseAction({ me, params }: ActionCall): ToolResult {
		// A path is released as it was claimed: an absolute one into a worktree names its relative
		// pattern there.
		const wanted = pathsOf(params).map((p) => (isResource(p) ? resourceKey(p) : claimPattern(me, p).pattern));
		const releasing = wanted.length === 0 ? me.claims : me.claims.filter((c) => wanted.includes(c.pattern));
		// Releasing a lock this agent only waits for leaves the line.
		const leaving = (me.queued ?? []).filter((q) => wanted.length === 0 || wanted.some((w) => sameResource(w, q.pattern)));
		if (releasing.length === 0 && leaving.length === 0) {
			// Nothing held is nothing to undo: a release "just in case" is harmless, not an error.
			if (me.claims.length === 0) return ok("you hold no claims — nothing to release", { released: [] });
			// Nor is a lock that is no longer this agent's: it lapsed, went with its process or was
			// released before, and the agent only makes sure. Refused, it got a list of its other
			// claims back, none of which a lock's name could have meant.
			if (wanted.every(isResource)) return ok(`you do not hold ${wanted.join(", ")} — nothing to release`, { released: [] });
			return fail(`none of those match your claims: ${me.claims.map((c) => c.pattern).join(", ")}`);
		}
		if (leaving.length > 0) {
			me.queued = (me.queued ?? []).filter((q) => !leaving.includes(q));
			if (me.queued.length === 0) delete me.queued;
		}
		const names = releasing.map((c) => c.pattern);
		let told: string[] = [];
		if (names.length > 0) told = rt.releaseClaims(me, names);
		else rt.publish();
		const left = leaving.map((q) => q.pattern);
		const parts = [
			names.length > 0 ? `released ${names.join(", ")}${told.length ? ` — told ${told.join(", ")}, who had been waiting` : ""}` : "",
			left.length > 0 ? `left the queue for ${left.join(", ")}` : "",
		].filter(Boolean);
		return ok(parts.join("; "), { released: names, ...(left.length > 0 ? { leftQueue: left } : {}) });
	}

	/** The team log: what was broadcast, set, claimed and released, and who came and went. */
	function logAction({ me, params }: ActionCall): ToolResult {
		const wanted = pathsOf(params);
		const all = rt.teamLog();
		const matching = wanted.length > 0 ? all.filter((e) => entryTouches(e, wanted, me.projectRoot)) : all;
		const shown = matching.slice(-LOG_SHOWN);
		const text = renderLog(shown, { self: me.id, total: matching.length, paths: wanted });
		return ok(text, { entries: shown.length, total: matching.length });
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
