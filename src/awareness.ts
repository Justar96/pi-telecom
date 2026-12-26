/**
 * awareness — what this agent has seen of the tree, and what its peers changed underneath it.
 *
 * The agent's VIEW of a file is the fingerprint the file had when this agent last read or wrote
 * it. A peer's CHANGE is a `file.changed` event it pushed (or an entry in its presence record's
 * recent-edits list, for changes made before this session started listening). Comparing the two
 * answers the question every parallel agent needs answered before it touches a file: "did
 * someone else move this since I looked at it?"
 *
 * Views and changes are per CHECKOUT: a peer in another worktree of the repository edits its own
 * copy of a file, so nothing here goes stale. What two lanes share is the merge, so a lane change
 * to a file this agent also changed is noted once (`checkLanes`, `noteLaneChange`), and a claim
 * made in another lane is advisory: the edit goes through with a note, and the owner is told.
 *
 * Only changes attributable to a PEER are acted on: its edits, and the files its shell commands named
 * and changed (`guard.ts`). A file that moved for another reason — a formatter, the human's editor —
 * is left alone, exactly as pi would leave it without this extension. Telecom adds teamwork; it does not add a second opinion
 * on solo work.
 *
 * The verdicts are pure decisions; the caller performs the blocking, the warning and the
 * notifications.
 */
import { join } from "node:path";
import type { GuardMode } from "./config.ts";
import { absolutePattern, claimShown, coversCheckout, isOutsideClaim, matchesClaim } from "./glob.ts";
import { displayPath, isWithin, laneIn, laneName, type Place, type PlaceCache, placeOf, sameRepo, workingCheckout } from "./project.ts";
import type { Claim, Presence } from "./transport.ts";
import { ago, fileFingerprint, lineCount, pairKey, setBounded } from "./util.ts";

export interface PeerChange {
	peerId: string;
	callsign: string;
	path: string;
	op: "edit" | "write";
	at: number;
	summary?: string;
}

interface View {
	fingerprint: string | null;
	at: number;
	via: "read" | "edit" | "write";
	/** A change notice for this file has been shown since the view was taken. */
	notified: boolean;
	/** The view is still in the model's context (false after a compaction summarised it away). */
	inContext: boolean;
	/** The bytes are current, but the model's picture of the file lacks this peer change, so a
	 *  whole-file write must still re-read first. */
	tainted?: PeerChange;
	/** Why: the agent edited over the change unread (absent), has read only part of the file since,
	 *  or its human went back to a point before it read it (`/tree`). */
	taintedBy?: "partial" | "rewound";
}

/** The lines one `read` showed (`targets.ts`, `ReadShown`), with what makes them matter. */
export interface PartRead {
	lines: [number, number];
	/** The peer change the agent has not seen in full (`Awareness.unseen`). */
	over: PeerChange;
}

/** The parts of a file read since it last changed, until they add up to the whole. */
interface Pages {
	fingerprint: string | null;
	ranges: Array<[number, number]>;
}

export type Relation = "read" | "edited";

/** A claim a peer ran into: its owner is told. `lane` when the peer is in another checkout. */
export interface Contest {
	owner: Presence;
	claim: Claim;
	lane?: boolean;
}

/**
 * A guard verdict. A warning's one-time parts (`laneNotes`, a lane `contested`) are only proposed:
 * the caller commits them once the call has succeeded (`commitLaneNotes`, `noteContested`), so a
 * call that is blocked later or fails does not use them up.
 */
export type Verdict =
	| { action: "allow" }
	| { action: "warn"; note: string; staleChange?: PeerChange; contested?: Contest; laneNotes?: string[] }
	| { action: "block"; reason: string; contested?: Contest };

/** A peer change older than this, on a file this agent never looked at, is history, not news. */
const UNSEEN_WINDOW_MS = 30 * 60_000;
/** Peer events travel through the inbox; allow for that latency when ordering view vs. change. */
const CLOCK_GRACE_MS = 1_500;
/** A claim warning is shown once; the same agent retrying within this window goes through. */
const CONTEST_WINDOW_MS = 10 * 60_000;
/** A plain read older than this no longer earns a change notice (the guard still protects it). */
const READ_RELEVANCE_MS = 60 * 60_000;
/** A peer that has not refreshed its record for this long is treated as unresponsive. */
export const UNRESPONSIVE_MS = 45_000;
/** Consecutive stale blocks on one change before the guard steps aside (never loop forever). */
const MAX_STALE_BLOCKS = 2;
const CHANGE_CAP = 512;

export class Awareness {
	private readonly views = new Map<string, View>();
	private readonly changes = new Map<string, PeerChange>();
	private readonly contested = new Map<string, { at: number; turn: number }>();
	private readonly pages = new Map<string, Pages>();
	/** Counts the model's turns: calls made in one were all written before any of their results. */
	private turn = 0;
	private readonly staleBlocks = new Map<string, { changeAt: number; count: number }>();
	/** Peer and path pairs already told about a change in another lane: once is enough. */
	private readonly laneNoted = new Map<string, true>();
	/** Each folder's checkout, so placing a path does not walk the tree on every tool call. */
	private readonly places: PlaceCache = new Map();

	/** Where `path` lies in `lane`'s repository (see `placeOf`). */
	placeOf(path: string, lane: Presence): Place | null {
		return placeOf(path, lane, this.places);
	}

	/** The checkouts an agent works in: where it started, and wherever its recent edits landed. */
	checkoutsOf(lane: Presence): Set<string> {
		const out = new Set([lane.projectRoot]);
		for (const r of lane.recent) {
			const place = this.placeOf(r.path, lane);
			if (place) out.add(place.checkout);
		}
		return out;
	}

	/**
	 * Where this agent works now: the checkout of the newest file it changed or looked at in the
	 * repository, else where it started. Reads count here (unlike `workingCheckout`, which peers see
	 * through edits alone): an agent claims before its first edit, after reading where it will work.
	 */
	ownCheckout(self: Presence): string {
		let newest: { at: number; checkout: string } | null = null;
		const consider = (path: string, at: number) => {
			if (newest && at <= newest.at) return;
			const place = this.placeOf(path, self);
			if (place) newest = { at, checkout: place.checkout };
		};
		for (const r of self.recent) consider(r.path, r.at);
		for (const [path, view] of this.views) consider(path, view.at);
		return (newest as { checkout: string } | null)?.checkout ?? self.projectRoot;
	}

	/**
	 * The agent read `path`. With `part`, only some lines of a file a peer changed unseen: the rest may
	 * hold that change, so a whole-file write stays held back until the parts add up to the file.
	 */
	noteRead(path: string, part?: PartRead): void {
		const fingerprint = fileFingerprint(path);
		const partial = part !== undefined && !this.readWhole(path, fingerprint, part.lines);
		this.views.set(path, {
			fingerprint,
			at: Date.now(),
			via: "read",
			notified: false,
			inContext: true,
			...(partial ? { tainted: part.over, taintedBy: "partial" as const } : {}),
		});
		if (partial) return;
		this.pages.delete(path);
		this.staleBlocks.delete(path);
	}

	/** Add `lines` to what was read of `path` as it is now: is that every line of it? */
	private readWhole(path: string, fingerprint: string | null, lines: [number, number]): boolean {
		const known = this.pages.get(path);
		const pages: Pages = known && known.fingerprint === fingerprint ? known : { fingerprint, ranges: [] };
		pages.ranges.push(lines);
		setBounded(this.pages, path, pages, CHANGE_CAP);
		let next = 1;
		for (const [from, to] of [...pages.ranges].sort((a, b) => a[0] - b[0])) if (from <= next) next = Math.max(next, to + 1);
		return next > lineCount(path);
	}

	/** The model starts a turn: what it calls from here on, it wrote knowing the results so far. */
	nextTurn(): void {
		this.turn++;
	}

	/** Record this agent's own successful change. `staleOver` is the peer change it edited on top
	 *  of without reading; a full rewrite of a stale file (`write`) clears the taint by definition. */
	noteOwnWrite(path: string, op: "edit" | "write", staleOver?: PeerChange): void {
		const prior = this.views.get(path);
		const tainted = op === "edit" ? (staleOver ?? prior?.tainted) : undefined;
		const taintedBy = staleOver ? undefined : prior?.taintedBy;
		const pages = this.pages.get(path);
		// Its own edit leaves the parts it read as known as they were.
		if (op === "edit" && pages) pages.fingerprint = fileFingerprint(path);
		else this.pages.delete(path);
		this.views.set(path, {
			fingerprint: fileFingerprint(path),
			at: Date.now(),
			via: op,
			notified: false,
			inContext: true,
			...(tainted ? { tainted, ...(taintedBy ? { taintedBy } : {}) } : {}),
		});
		this.staleBlocks.delete(path);
	}

	/**
	 * The human went to another point of the session (`/tree`): what was read on the branch it left may
	 * not be in the context. Which reads remain is not told, so every file a peer changed counts as
	 * unseen: one more read at worst.
	 */
	markRewound(): void {
		this.markCompacted();
		this.pages.clear();
		for (const [path, view] of this.views) {
			const change = this.changes.get(path);
			if (change && !view.tainted) Object.assign(view, { tainted: change, taintedBy: "rewound" });
		}
	}

	/** After a compaction the files read before it are no longer in the model's context, so a peer
	 *  changing them is not news worth a notice. The guard keeps using the views. */
	markCompacted(): void {
		for (const view of this.views.values()) view.inContext = false;
	}

	hasView(path: string): boolean {
		return this.views.has(path);
	}

	/** Has a peer ever touched this path as far as this agent knows, or is its view tainted? */
	hasPeerContext(path: string): boolean {
		return this.changes.has(path) || this.views.get(path)?.tainted !== undefined;
	}

	/** The files this agent works with: the ones a peer's change to would earn a notice. */
	focusPaths(now = Date.now()): Set<string> {
		const paths = new Set<string>();
		for (const [path, view] of this.views) {
			if (view.inContext && (view.via !== "read" || now - view.at <= READ_RELEVANCE_MS)) paths.add(path);
		}
		return paths;
	}

	/**
	 * Record a peer's change. Returns how this agent relates to the file and whether this is the
	 * first notice since this agent last looked at it — further edits by the peer do not change
	 * the advice ("re-read it"), so they are not worth another interruption.
	 */
	notePeerChange(change: PeerChange): { relation: Relation | null; firstNotice: boolean } {
		setBounded(this.changes, change.path, change, CHANGE_CAP);
		const view = this.views.get(change.path);
		if (!view || !view.inContext) return { relation: null, firstNotice: false };
		if (view.via === "read" && Date.now() - view.at > READ_RELEVANCE_MS) return { relation: null, firstNotice: false };
		const firstNotice = !view.notified;
		view.notified = true;
		return { relation: view.via === "read" ? "read" : "edited", firstNotice };
	}

	/**
	 * A peer in another checkout changed its copy of the file at `path` (this agent's copy). Worth
	 * a notice once per peer and file, and only when this agent changed its own copy: a read is no
	 * conflict, since the files are separate. Never recorded as a peer change to `path` — its
	 * bytes did not move, so the guard has nothing to say about it.
	 */
	noteLaneChange(peerId: string, path: string): boolean {
		const view = this.views.get(path);
		if (!view || view.via === "read") return false;
		return this.firstLaneNote(peerId, path);
	}

	private firstLaneNote(peerId: string, path: string): boolean {
		const key = pairKey(peerId, path);
		if (this.laneNoted.has(key)) return false;
		setBounded(this.laneNoted, key, true, CHANGE_CAP);
		return true;
	}

	/** The lane notes a successful call showed: each is told once. */
	commitLaneNotes(keys: readonly string[]): void {
		for (const key of keys) setBounded(this.laneNoted, key, true, CHANGE_CAP);
	}

	/** A claim's owner was told about an edit to `path`: not again within the contest window. */
	noteContested(ownerId: string, path: string): void {
		setBounded(this.contested, pairKey(ownerId, path), { at: Date.now(), turn: this.turn }, CHANGE_CAP);
	}

	/**
	 * Has a peer in another checkout of the repository changed this same file there? Nothing is
	 * stale here, so this never blocks; it notes, once per peer and file, that the two changes
	 * will meet when the branches merge.
	 */
	checkLanes(path: string, peers: readonly Presence[], self: Presence, said: readonly string[] = []): Verdict {
		// Lanes are told apart by where the files lie, not where the agents started: two agents
		// started in one checkout may each work in a worktree of their own.
		const mine = this.placeOf(path, self);
		if (!mine) return { action: "allow" };
		const lines: string[] = [];
		const keys: string[] = [];
		let first: string | null = null;
		for (const peer of peers) {
			if (peer.id === self.id || !sameRepo(peer, self)) continue;
			const key = pairKey(peer.id, path);
			// `said`: the claim note of this same call names this peer's copy already (`laneClaim`).
			if (this.laneNoted.has(key) || said.includes(key)) continue;
			const hit = this.laneHit(mine, peer);
			if (!hit) continue;
			keys.push(key);
			first ??= peer.callsign;
			lines.push(`${peer.callsign} ${hit.op === "write" ? "rewrote" : "edited"} its copy ${ago(hit.at)}, in ${laneName(laneIn(hit.checkout, peer))}`);
		}
		if (!first) return { action: "allow" };
		return {
			action: "warn",
			note: `⚠ telecom: ${displayPath(path, mine.checkout)} — ${lines.join("; ")}. Your checkouts are separate, so this went through, but the two changes meet when the branches merge. If they may conflict, agree on one owner: telecom({ action: "send", to: "${first}", message: "…" }).`,
			laneNotes: keys,
		};
	}

	/** `peer`'s latest change to its own copy, in another checkout, of the file at `mine`. */
	private laneHit(mine: Place, peer: Presence): { op: "edit" | "write"; at: number; checkout: string } | undefined {
		for (const r of peer.recent) {
			const theirs = this.placeOf(r.path, peer);
			// The very same file (one checkout): the stale check covers it.
			if (theirs && theirs.checkout !== mine.checkout && theirs.rel === mine.rel) return { op: r.op, at: r.at, checkout: theirs.checkout };
		}
		return undefined;
	}

	/** The latest peer change to `path`, from pushed events or from live peers' records. */
	latestPeerChange(path: string, peers: readonly Presence[], selfId: string): PeerChange | null {
		let best = this.changes.get(path) ?? null;
		if (best && best.peerId === selfId) best = null;
		for (const peer of peers) {
			if (peer.id === selfId) continue;
			for (const recent of peer.recent) {
				if (recent.path !== path) continue;
				if (!best || recent.at > best.at) {
					best = { peerId: peer.id, callsign: peer.callsign, path, op: recent.op, at: recent.at };
				}
			}
		}
		return best;
	}

	/**
	 * The peer change to `path` this agent has not seen: made after its last view of the file, or, with
	 * no view, recently; and only when the bytes on disk differ from that view. Null when there is none.
	 */
	unseen(path: string, peers: readonly Presence[], selfId: string): PeerChange | null {
		const change = this.latestPeerChange(path, peers, selfId);
		if (!change) return null;
		const view = this.views.get(path);
		if (view ? change.at + CLOCK_GRACE_MS < view.at : Date.now() - change.at > UNSEEN_WINDOW_MS) return null;
		const now = fileFingerprint(path);
		return now === (view ? view.fingerprint : null) ? null : change;
	}

	/** As `unseen`, and also a change the agent's picture of the file still lacks (`View.tainted`). */
	outstanding(path: string, peers: readonly Presence[], selfId: string): PeerChange | null {
		return this.unseen(path, peers, selfId) ?? this.views.get(path)?.tainted ?? null;
	}

	/**
	 * Is this agent about to act on a stale picture of `path`? Only a change by a PEER after this
	 * agent's last view counts, and only when the bytes on disk actually differ from that view.
	 */
	checkStale(
		path: string,
		tool: "edit" | "write",
		mode: GuardMode,
		peers: readonly Presence[],
		selfId: string,
		root: string,
	): Verdict {
		if (mode === "off") return { action: "allow" };
		const view = this.views.get(path);
		const shown = displayPath(path, root);
		if (view?.tainted && tool === "write") {
			const t = view.tainted;
			const why =
				view.taintedBy === "partial"
					? `you have read only part of ${shown} since ${t.callsign}'s change (${ago(t.at)}), and a whole-file write replaces the rest too`
					: view.taintedBy === "rewound"
						? `${t.callsign} changed ${shown} (${ago(t.at)}), and your human has since gone back to an earlier point of this session, so you may not have seen that change`
						: `you edited ${shown} on top of ${t.callsign}'s change (${ago(t.at)}) without re-reading it, so your picture of the file is out of date`;
			return this.block(path, t, tool, mode, why, shown);
		}
		const change = this.unseen(path, peers, selfId);
		if (!change) return { action: "allow" };
		const who = `${change.callsign} ${change.op === "write" ? "rewrote" : "edited"} ${shown} ${ago(change.at)}`;
		const detail = change.summary ? ` (${change.summary})` : "";

		const problem = view ? `${who}${detail}, after you last ${view.via === "read" ? "read" : "wrote"} it` : `${who}${detail}, and you have not read it in this session`;
		return this.block(path, change, tool, mode, problem, shown);
	}

	private block(path: string, change: PeerChange, tool: "edit" | "write", mode: GuardMode, problem: string, shown: string): Verdict {
		const strict = mode === "strict";
		const wouldBlock = tool === "write" || strict;
		if (!wouldBlock) {
			return {
				action: "warn",
				staleChange: change,
				note: `⚠ telecom: ${problem}. Your edit applied because its anchors still matched, but re-read the file to make sure it fits with ${change.callsign}'s change.`,
			};
		}
		const prior = this.staleBlocks.get(path);
		const count = prior && prior.changeAt === change.at ? prior.count + 1 : 1;
		if (count > MAX_STALE_BLOCKS) {
			return {
				action: "warn",
				staleChange: change,
				note: `⚠ telecom: ${problem}. Allowed after ${MAX_STALE_BLOCKS} warnings — tell ${change.callsign} what you overwrote.`,
			};
		}
		this.staleBlocks.set(path, { changeAt: change.at, count });
		return {
			action: "block",
			reason: `telecom: ${problem}. Re-read ${shown} and re-apply your change on top of theirs${
				tool === "write" ? " (prefer `edit` over a whole-file `write`)" : ""
			}. If you must coordinate, telecom({ action: "ask", to: "${change.callsign}", message: "…" }).`,
		};
	}

	/**
	 * Is `path` inside a live peer's claim? Standard mode blocks the first attempt and lets a
	 * retry through (the owner is told either way); strict blocks every attempt. A claim made in
	 * another checkout of the repository is advisory: a note, and the owner told once. Claims of
	 * this agent's lineal family (`exempt`: its parent chain and its subagents) never apply.
	 */
	checkClaims(
		path: string,
		mode: GuardMode,
		peers: readonly Presence[],
		self: Presence,
		exempt: ReadonlySet<string>,
	): Verdict {
		if (mode === "off") return { action: "allow" };
		const now = Date.now();
		// A path outside the repository has one copy for everyone: claims made there bind wherever
		// their owners work, and only they cover it.
		const mine = this.placeOf(path, self);
		// Advisory matches are kept aside while the scan goes on: a binding claim further down the
		// list (a responsive owner in this checkout) must still hold the edit back.
		let lane: { peer: Presence; claim: Claim; what: string } | null = null;
		let unenforced: string | null = null;
		for (const peer of peers) {
			if (peer.id === self.id || exempt.has(peer.id) || !sameRepo(peer, self)) continue;
			// A claim is written against its owner's checkout (where it started), or against the one
			// checkout it names. `theirs` is the file there that this edit stands for. A claim naming a
			// checkout binds only there. Any other binds when it names this very file, or when its owner
			// works in the checkout this file lies in (its recent edits landed there): then both agents
			// change one copy. Otherwise the copies are separate: advisory.
			const sharedCheckout = mine ? this.checkoutsOf(peer).has(mine.checkout) : true;
			for (const claim of peer.claims) {
				if (claim.expiresAt <= now) continue;
				const root = claim.checkout ?? peer.projectRoot;
				const exact = matchesClaim(path, claim.pattern, root);
				const outsideClaim = !claim.checkout && isOutsideClaim(claim.pattern, root);
				if (!mine) {
					if (!exact || !outsideClaim) continue;
				} else if (outsideClaim) {
					// A claim outside its owner's checkout governs a checkout's files only when it lies
					// inside that checkout (an older telecom's absolute claim into it): one over a folder
					// holding a worktree, or a forged `/`, must not hold back work in it.
					if (!exact || !isWithin(absolutePattern(claim.pattern, root), mine.checkout)) continue;
				} else if (!exact && !matchesClaim(join(root, mine.rel), claim.pattern, root)) continue;
				const otherLane = !mine ? false : claim.checkout ? claim.checkout !== mine.checkout : !exact && !sharedCheckout;
				const shown = mine ? displayPath(path, mine.checkout) : path;
				const what = `${shown} is inside ${peer.callsign}'s claim "${claimShown(claim)}"${
					claim.note ? ` (${claim.note})` : ""
				}, held since ${ago(claim.since)}`;
				if (otherLane) {
					// A claim on a whole worktree of its own reserves that copy, which this edit does not
					// touch: every file of the repository would otherwise be "inside" it.
					if (claim.checkout && coversCheckout(claim.pattern, claim.checkout)) continue;
					lane ??= { peer, claim, what };
					continue;
				}
				if (now - peer.heartbeatAt > UNRESPONSIVE_MS) {
					// A suspended or hung owner cannot answer, so its claim must not block anyone.
					unenforced ??= `⚠ telecom: ${what}, but ${peer.callsign} has not checked in for ${ago(peer.heartbeatAt).replace(" ago", "")}, so the claim is not enforced. Tell them what you changed when they are back.`;
					continue;
				}
				const key = pairKey(peer.id, path);
				const warned = this.contested.get(key);
				const recent = warned !== undefined && now - warned.at < CONTEST_WINDOW_MS;
				if (mode === "standard" && recent && warned.turn !== this.turn) {
					return {
						action: "warn",
						note: `⚠ telecom: ${what}. You went ahead after the warning; ${peer.callsign} has been told.`,
					};
				}
				// Again in the turn it was first held back in: a second edit written beside the first, before
				// the agent could read why. Not a decision to go ahead, and the owner was told already.
				const beside = recent && warned.turn === this.turn;
				setBounded(this.contested, key, { at: now, turn: this.turn }, CHANGE_CAP);
				return {
					action: "block",
					...(beside ? {} : { contested: { owner: peer, claim } }),
					reason:
						mode === "strict"
							? `telecom: ${what}. ${peer.callsign} has been told you need it. Ask them to release it or to make the change: telecom({ action: "ask", to: "${peer.callsign}", message: "…" }).`
							: `telecom: ${what}. ${peer.callsign} has been told you tried. Best: ask them first — telecom({ action: "ask", to: "${peer.callsign}", message: "…" }) — or pick other work. If the change is small and clearly safe, retrying the same call goes through.`,
				};
			}
		}
		const advisory = lane && mine ? this.laneClaim(path, mine, lane.peer, lane.claim, lane.what, now) : null;
		if (!unenforced) return advisory ?? { action: "allow" };
		return {
			action: "warn",
			note: advisory ? `${unenforced}\n${advisory.note}` : unenforced,
			...(advisory?.contested ? { contested: advisory.contested } : {}),
			...(advisory?.laneNotes ? { laneNotes: advisory.laneNotes } : {}),
		};
	}

	/**
	 * A claim from another checkout: advisory. The owner is told (by the caller, on success), and
	 * the agent is told as often as the owner: once per file and contest window. Told on every
	 * edit, an agent making several changes to one file read the same paragraph each time. When
	 * the owner has also changed its copy, the one note says so (and spends that lane note): the
	 * two notes named one teammate, one file and one call.
	 */
	private laneClaim(path: string, mine: Place, peer: Presence, claim: Claim, what: string, now: number): (Verdict & { action: "warn" }) | null {
		const key = pairKey(peer.id, path);
		const warned = this.contested.get(key);
		if (warned !== undefined && now - warned.at < CONTEST_WINDOW_MS) return null;
		const where = claim.checkout ?? workingCheckout(peer, this.places);
		const hit = this.laneNoted.has(key) ? undefined : this.laneHit(mine, peer);
		const copy = hit
			? `, and ${peer.callsign} ${hit.op === "write" ? "rewrote" : "edited"} its copy ${ago(hit.at)}${hit.checkout === where ? "" : ` in ${laneName(laneIn(hit.checkout, peer))}`}`
			: "";
		return {
			action: "warn",
			note: `⚠ telecom: ${what}, in ${laneName(laneIn(where, peer))}${copy}. Your checkout is separate, so this went through, but the two changes meet when the branches merge — ${peer.callsign} has been told. If they may conflict, agree on one owner: telecom({ action: "send", to: "${peer.callsign}", message: "…" }).`,
			contested: { owner: peer, claim, lane: true },
			...(hit ? { laneNotes: [key] } : {}),
		};
	}
}
