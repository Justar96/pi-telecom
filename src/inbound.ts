/**
 * inbound — what arrives in this session's inbox, and what the model hears of it: messages, asks
 * and answers, broadcasts, explicit team tasks, and peer events. A peer's file change becomes a
 * change notice, coalesced per peer and path and sent once the burst is over.
 */
import { join, resolve, sep } from "node:path";
import type { PeerChange } from "./awareness.ts";
import { claimKey, claimMatcher, claimsOverlap, isResource, laneRelativePattern, matchesClaim } from "./glob.ts";
import type { InboundAsk } from "./ledger.ts";
import { type PendingNotice, renderNotice } from "./notices.ts";
import { displayPath, isWithin, laneIn, laneName, sameRepo } from "./project.ts";
import { MESSAGE_TYPES } from "./render.ts";
import { CONTACT_NEAR_MS, type HeldMessage, type MessageDetails, type Runtime, taskLine } from "./runtime.ts";
import { type Envelope, type FileChangedData, parseEvent, type Presence } from "./transport.ts";
import { clip, pairKey, setBounded } from "./util.ts";
import type { Waiting } from "./waiting.ts";

/** Peer changes arriving within this window are folded into one notice. */
const NOTICE_COALESCE_MS = 1_200;
/** Envelope ids already handled, so an at-least-once redelivery is not handled twice. */
const SEEN_CAP = 2_048;

export interface Inbound {
	/** Handle one drained envelope; a redelivery of one already handled is dropped. */
	receive(env: Envelope): void;
	/** Send the queued change notices once the coalescing window has passed, or now with `force`. */
	flushNotices(force?: boolean): void;
	/** Start an explicit team task from a human in this session; false when it did not arrive. */
	runTask(env: Envelope): boolean;
	/** Drop the queued notices: the session left the switchboard. */
	clear(): void;
}

export function createInbound(rt: Runtime, waiting: Waiting): Inbound {
	const notices = new Map<string, PendingNotice>();
	let noticeSince = 0;
	const seen = new Map<string, true>();

	/** An explicit team task from a human wakes idle sessions even when automatic wakes are off. */
	function runTask(env: Envelope): boolean {
		if (!rt.self) return false;
		rt.setTask(rt.self, taskLine(env.text), true);
		rt.publish();
		return rt.inject(
			MESSAGE_TYPES.message,
			`**📡 Team task from ${env.fromCallsign}'s human**\n\n${env.text}`,
			{ from: env.from, fromCallsign: env.fromCallsign, id: env.id, tone: "accent" },
			"wake-always",
		);
	}

	/**
	 * Is a broadcast about `patterns` (written in the sender's checkout) part of this agent's work: a
	 * file it is working with or changed, or one of its claims, or from a teammate it talked with in
	 * the last while? Paths are compared as paths of the repository, in whatever checkout they lie:
	 * agents often start in the main checkout and work in worktrees of their own, and the same file
	 * in two worktrees is the same work (it meets at the merge).
	 */
	function concernsMe(patterns: readonly string[], senderId: string): boolean {
		const me = rt.self;
		if (!me) return false;
		if (Date.now() - (rt.contacts.get(senderId) ?? 0) <= CONTACT_NEAR_MS) return true;
		const sender = rt.peers.find((p) => p.id === senderId);
		const base = sender?.projectRoot ?? me.projectRoot;
		// One root to compare repository paths against; which one does not matter.
		const root = me.projectRoot;
		const work: string[] = [];
		for (const path of [...rt.awareness.focusPaths(), ...me.recent.map((r) => r.path)]) {
			const rel = repoPath(path, me);
			if (rel !== null) work.push(join(root, rel));
		}
		const claims = me.claims
			.filter((c) => !isResource(c.pattern))
			.map((c) => laneRelativePattern(c.pattern, c.checkout ?? me.projectRoot))
			.filter((c): c is string => c !== null);
		for (const raw of patterns) {
			if (isResource(raw)) continue;
			const pattern = repoPath(resolve(base, raw), me);
			if (pattern === null) continue;
			if (claims.some((c) => claimsOverlap(c, pattern, root))) return true;
			const inside = claimMatcher(pattern, root);
			if (work.some(inside)) return true;
		}
		return false;
	}

	/** An absolute path (or glob) as a path of the repository, relative to the checkout it lies in. */
	function repoPath(path: string, me: Presence): string | null {
		const place = rt.awareness.placeOf(path, me);
		if (!place) return null;
		return place.rel === "" ? "." : place.rel.split(sep).join("/");
	}

	function handleEnvelope(env: Envelope): void {
		const from = env.fromCallsign;
		const human = env.human ? " (from their human)" : "";
		const base: MessageDetails = { from: env.from, fromCallsign: from, id: env.id };
		if (env.kind === "message" || env.kind === "ask" || env.kind === "answer") rt.noteContact(env.from);
		// A message marked `unblocks` ends a declared wait on its sender; any other leaves it to end
		// when the agent gets on with work, so an FYI from the teammate cancels nothing.
		if (env.kind === "message" || env.kind === "answer") waiting.heard(env.from, env.unblocks === true && env.fyi !== true);
		switch (env.kind) {
			case "message": {
				if (env.human && env.triggerTurn) {
					runTask(env);
					return;
				}
				const message: HeldMessage = {
					id: env.id,
					from: env.from,
					fromCallsign: from,
					text: env.text,
					...(env.human ? { human: true as const } : {}),
					...(env.group ? { group: env.group } : {}),
					...(env.cc ? { cc: env.cc } : {}),
					...(env.fyi ? { fyi: true as const } : {}),
				};
				// A sender that said it can wait (`interrupt: false`) does not break into a run: it
				// is read when the run ends (`turns.ts`). An idle agent gets it as any message. A
				// copy (`cc`) is never held: it goes in passively, steered or appended.
				if (env.defer && !env.fyi && rt.isBusy()) {
					rt.holdDeferred(message);
					return;
				}
				rt.injectMessage(message);
				return;
			}
			case "broadcast": {
				// A broadcast about paths away from this agent's work waits for its next run instead
				// of breaking into the current one.
				const about = env.paths?.length ? ` — about ${env.paths.map((p) => clip(p, 80)).join(", ")}` : "";
				const near = !env.paths?.length || concernsMe(env.paths, env.from);
				rt.inject(MESSAGE_TYPES.broadcast, `**📡 Broadcast from ${from}${human}${about}**\n\n${env.text}`, base, near ? "passive" : "later");
				return;
			}
			case "ask": {
				const ask: Omit<InboundAsk, "reminded"> = {
					id: env.id,
					from: env.from,
					fromCallsign: from,
					text: env.text,
					at: env.ts,
					...(env.async ? { async: true as const } : {}),
				};
				rt.ledger.noteInbound(ask);
				// Only an older telecom blocks on an ask: this one never does (`ledger.ts`).
				const waiting = env.async ? "they get your reply when you send it" : "they are blocked until you reply";
				rt.inject(
					MESSAGE_TYPES.ask,
					`**📡 Ask from ${from}${human}** — ${waiting}\n\n${env.text}\n\nReply with telecom({ action: "reply", askId: "${env.id}", message: "<your answer>" }).`,
					{ ...base, tone: "warning", askId: env.id },
					"wake-always",
				);
				rt.updateStatus();
				return;
			}
			case "answer": {
				const answerTo = env.answerTo ?? "";
				// The answer to an ask of ours wakes this agent, as it asked; one to nothing it knows of
				// (asked before a restart) is only information.
				const late = rt.ledger.answered(answerTo, env.from);
				const heading = late ? `Reply from ${from}** to your ask "${clip(late.text, 80)}"` : `Reply from ${from}**`;
				rt.inject(
					MESSAGE_TYPES.reply,
					`**📡 ${heading}\n\n${env.text}${rt.stillWaitingNote(env.from)}`,
					{ ...base, tone: "accent" },
					late ? "wake" : "passive",
				);
				return;
			}
			case "event":
				handleEvent(env);
				return;
		}
	}

	function handleEvent(env: Envelope): void {
		if (!rt.self) return;
		const event = parseEvent(env);
		if (!event) return;
		const peer = { from: env.from, fromCallsign: env.fromCallsign };
		switch (event.topic) {
			case "file.changed":
				queueNotice(env, event.data);
				return;
			case "claim.contested": {
				const { path, pattern } = event.data;
				if (event.data.lane) {
					// Nothing was held back (their checkout is separate), so there is no one to tell
					// on release: this is news about the merge ahead.
					// Named by where the file lies, not where the sender started: agents often start in
					// the main checkout and edit a worktree of their own.
					const sender = rt.peers.find((p) => p.id === env.from);
					const place = rt.awareness.placeOf(path, sender ?? rt.self);
					const shown = place ? displayPath(path, place.checkout) : displayPath(path, sender?.projectRoot ?? rt.root());
					const where = place ? laneName(laneIn(place.checkout, sender ?? rt.self)) : sender ? laneName(sender) : "another checkout of this repository";
					rt.inject(
						MESSAGE_TYPES.claim,
						`**📡 ${env.fromCallsign} changed a path you claimed, in another checkout**\n\n${env.fromCallsign} edited ${shown} in ${where}, inside your claim "${pattern}". Nothing was held back, since your checkouts are separate, but the two changes meet when the branches merge. If they may conflict, agree on one owner: telecom({ action: "send", to: "${env.fromCallsign}", message: "…" }).`,
						{ ...peer, tone: "warning" },
						"passive",
					);
					return;
				}
				// The event names the pattern alone, which this agent may hold in several worktrees.
				const held = rt.self.claims.filter((c) => c.pattern === pattern);
				const claim = held.find((c) => matchesClaim(path, c.pattern, c.checkout ?? rt.root())) ?? held[0];
				const key = claim ? claimKey(claim) : pattern;
				const contesting = rt.contesters.get(key) ?? new Map<string, string>();
				contesting.set(env.from, env.fromCallsign);
				rt.contesters.set(key, contesting);
				rt.inject(
					MESSAGE_TYPES.claim,
					`**📡 ${env.fromCallsign} needs a path you claimed**\n\n${env.fromCallsign} tried to change ${displayPath(path, rt.root())}, inside your claim "${pattern}". They were asked to check with you first. If you no longer need the whole area, narrow or release it: telecom({ action: "release", paths: [${JSON.stringify(claim?.checkout ? join(claim.checkout, pattern) : pattern)}] }).`,
					{ ...peer, tone: "warning" },
					"passive",
				);
				return;
			}
			case "ask.withdrawn": {
				const { askId } = event.data;
				if (!rt.ledger.resolveInbound(askId, env.from)) return;
				rt.inject(
					MESSAGE_TYPES.reply,
					`**📡 ${env.fromCallsign} withdrew their ask** (${askId})\n\nNo reply is needed any more.`,
					peer,
					"passive",
				);
				rt.updateStatus();
				return;
			}
			case "claim.released": {
				// A lock this agent queues for goes to the first in line: it hears only if that is it.
				// A lock it is not in line for is no news either: it took the lock already (this
				// refresh saw it free before the event was read, and said so), or it never asked for
				// it (an older telecom sends every pattern of a release to everyone held back by
				// one). "You can work there now" about a lock an agent does not hold is wrong.
				waiting.released(env.from, env.fromCallsign, event.data.patterns, env.ts);
				const rest = event.data.patterns.filter((p) => !isResource(p));
				if (rest.length === 0) return;
				const patterns = rest.join(", ");
				rt.inject(
					MESSAGE_TYPES.claim,
					`**📡 ${event.data.expired ? `${env.fromCallsign}'s claim on ${patterns} expired` : `${env.fromCallsign} released ${patterns}`}**\n\nYou can work there now.`,
					peer,
					"passive",
				);
				return;
			}
		}
	}

	/** Note a peer's change, and queue a notice when this agent works with the file. */
	function queueNotice(env: Envelope, data: FileChangedData): void {
		const me = rt.self;
		if (!me) return;
		const change: PeerChange = {
			peerId: env.from,
			callsign: env.fromCallsign,
			path: data.path,
			op: data.op,
			at: env.ts,
			...(data.summary ? { summary: data.summary } : {}),
		};
		// A sender that joined since the last team refresh is not cached yet: look again before
		// telling its own copy of a file from this agent's. Gone already: go by where the path lies.
		const sender = rt.peers.find((p) => p.id === env.from) ?? rt.readPeers().find((p) => p.id === env.from);
		let mine: string | null = data.path;
		if (!sender) {
			if (!isWithin(data.path, me.projectRoot)) mine = null;
		} else if (sameRepo(sender, me)) {
			// Lanes are told apart by where the files lie: agents started in one checkout may each
			// work in a worktree of their own. A file in a checkout this agent works in (or one it
			// has looked at) is this agent's very file; else its copy here is the one it has looked
			// at, or the one in its own checkout.
			const theirs = rt.awareness.placeOf(data.path, sender);
			const checkouts = rt.awareness.checkoutsOf(me);
			if (theirs && !checkouts.has(theirs.checkout) && !rt.awareness.hasView(data.path)) {
				const copies = [...checkouts].map((c) => join(c, theirs.rel));
				mine = copies.find((c) => rt.awareness.hasView(c)) ?? join(me.projectRoot, theirs.rel);
			}
		}
		// `mine === data.path` from another lane: the peer reached into this checkout (nested in
		// its own) and changed this agent's very file, so it is an ordinary peer change below.
		if (mine !== data.path) {
			// A peer in another worktree changed ITS copy: this agent's file did not move, so it is
			// not a peer change here (the guard must not see one), only news about the merge.
			if (!sender || !mine) return;
			const laneChange = { ...change, path: mine };
			if (!rt.awareness.noteLaneChange(env.from, mine) && !notices.has(noticeKey(laneChange))) return;
			enqueueNotice({ change: laneChange, relation: "lane", lane: laneName(sender), ...(data.excerpt ? { excerpt: data.excerpt } : {}) });
			return;
		}
		const { relation, firstNotice } = rt.awareness.notePeerChange(change);
		const claim = me.claims.find((c) => matchesClaim(data.path, c.pattern, c.checkout ?? me.projectRoot));
		// Suppress later interruptions, but keep a pending notice's count and excerpt current.
		if (!claim && !notices.has(noticeKey(change)) && !(relation && firstNotice)) return;
		enqueueNotice({
			change,
			relation: claim ? "claimed" : (relation ?? "read"),
			...(claim ? { claim: claim.pattern } : {}),
			...(data.excerpt ? { excerpt: data.excerpt } : {}),
		});
	}

	function noticeKey(change: PeerChange): string {
		return pairKey(change.peerId, change.path);
	}

	/** Queue a notice for the next flush, counted with a pending one about the same peer and path. */
	function enqueueNotice(notice: Omit<PendingNotice, "count">): void {
		const key = noticeKey(notice.change);
		if (notices.size === 0) noticeSince = Date.now();
		notices.set(key, { ...notice, count: (notices.get(key)?.count ?? 0) + 1 });
	}

	return {
		receive(env) {
			if (seen.has(env.id)) return;
			setBounded(seen, env.id, true, SEEN_CAP);
			handleEnvelope(env);
		},

		flushNotices(force = false) {
			if (notices.size === 0 || !rt.self) return;
			if (!force && Date.now() - noticeSince < NOTICE_COALESCE_MS) return;
			const byPeer = new Map<string, PendingNotice[]>();
			for (const notice of notices.values()) {
				const list = byPeer.get(notice.change.callsign) ?? [];
				list.push(notice);
				byPeer.set(notice.change.callsign, list);
			}
			notices.clear();
			for (const [callsign, list] of byPeer) {
				const { content, summary } = renderNotice(callsign, list, rt.root());
				rt.inject(MESSAGE_TYPES.change, content, { fromCallsign: callsign, tone: "warning", summary }, "passive");
			}
		},

		runTask,

		clear() {
			notices.clear();
		},
	};
}
