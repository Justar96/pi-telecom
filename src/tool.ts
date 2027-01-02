/**
 * tool — the static half of the `telecom` tool: name, schema, model-facing text, renderers, and
 * the result shape. The `execute` half needs the session's state and lives in `actions.ts`.
 *
 * Everything here is fixed at registration and must stay fixed: the description, snippet and
 * guidelines are part of every session's cached prompt prefix, so they carry no callsigns, counts
 * or anything else that varies (AGENTS.md, rule 1). Keep the description short; every session pays
 * for it in tokens.
 */
import type { JsonValue } from "@earendil-works/pi-ai";
import type { Theme, ThemeColor, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, type TUnsafe, Type } from "typebox";
import { CALLSIGN_PATTERN } from "./callsign.ts";
import { MAX_ASK_TIMEOUT_MS } from "./config.ts";
import { type RenderContext, renderContext } from "./host.ts";
import {
	agentColor,
	boardCallsigns,
	callsignText,
	dimCalls,
	childText,
	type FoldOptions,
	foldedText,
	HEADER_COLOR,
	headText,
	type Line,
	paintCallsigns,
	proseStyler,
	styleBoard,
	styleLog,
	telecomPanel,
	tilde,
	tree,
} from "./render.ts";
import type { Component } from "./term.ts";
import { SLOTS_MAX } from "./transport.ts";
import { clip } from "./util.ts";

const TOOL_NAME = "telecom";

/** Tool results are folded to this many screen rows until expanded. */
const RESULT_FOLD_ROWS = 8;
/** The board and the log fold later: they are the answer the call asked for. */
const BOARD_FOLD_ROWS = 28;
/** A call's message is previewed up to this many characters until expanded. */
const CALL_PREVIEW_CHARS = 400;
/** Where a delivery report lists the agents it did not reach. */
const FAILED_MARK = " (failed: ";

const TOOL_ACTIONS = ["board", "send", "ask", "reply", "broadcast", "status", "claim", "release", "log"] as const;
export type ToolAction = (typeof TOOL_ACTIONS)[number];

/** A string enum as one flat `enum`: some providers reject the `anyOf` a union of literals makes.
 *  (pi-ai's `StringEnum` builds the same schema, but since pi 1.5 its type is not TypeBox's.) */
function stringEnum<T extends readonly string[]>(values: T, options: { description: string }): TUnsafe<T[number]> {
	return Type.Unsafe<T[number]>({ type: "string", enum: [...values], ...options });
}

const TOOL_PARAMETERS = Type.Object({
	action: stringEnum(TOOL_ACTIONS, { description: "What to do." }),
	to: Type.Optional(Type.String({ description: 'send/ask/reply: session address, name or id (as the board shows it). send: several, comma-separated ("42, 17"), each told who else got it. release: who in line gets the @lock next.' })),
	message: Type.Optional(Type.String({ description: "The text; for status your task in one line; for claim the reason." })),
	askId: Type.Optional(Type.String({ description: "reply: the ask's handle (optional if only one is waiting)." })),
	paths: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Project-relative paths or globs. claim/release: what to reserve (an absolute path into a worktree claims it there only). send/ask without `to`: reach whoever claims or last changed them. broadcast: what it is about.",
		}),
	),
	cc: Type.Optional(Type.String({ description: 'send/ask: teammates who only need to know, comma-separated ("38, 56"); they read it at their next step or run and are never woken by it.' })),
	interrupt: Type.Optional(Type.Boolean({ description: "send: false holds it until a busy recipient's current run ends (a request that can wait); an idle one is still woken. Default true." })),
	timeoutSec: Type.Optional(Type.Number({ description: "ask: seconds until you are told no answer came (default 1800)." })),
	queue: Type.Optional(Type.Boolean({ description: "claim: false refuses a held @lock instead of waiting in line for it, and takes several @locks all or none (default: wait; you get it, and are woken, when it frees)." })),
	behind: Type.Optional(Type.String({ description: "claim: a teammate in line for the @lock whom you let go first; you stand right after them." })),
	slots: Type.Optional(
		Type.Integer({ minimum: 1, maximum: SLOTS_MAX, description: "claim: how many agents may hold the @lock at once, when all of them say so (default 1: you alone)." }),
	),
	pid: Type.Optional(
		Type.Integer({ description: "claim: keep these claims while this process runs (a background build or test); released when it exits. For the next job, claim again with its pid." }),
	),
	waitingFor: Type.Optional(
		Type.Array(Type.String(), {
			description: "status: session addresses you are blocked on; you are woken when one finishes a run or leaves. \"pid:48211 develop CI\": a background process of yours (a build, `gh run watch`) and what it is; you are woken when it exits. Declare once: it lasts until they send a message marked unblocks, or [] clears it.",
		}),
	),
	unblocks: Type.Optional(Type.Boolean({ description: "send/reply: true when this is what the recipient waits for; it ends their wait on you at once." })),
	scope: Type.Optional(
		stringEnum(["project", "machine"] as const, { description: 'board/broadcast: "project" (default) or "machine".' }),
	),
});

export type ToolParams = Static<typeof TOOL_PARAMETERS>;

export type ToolResult = {
	content: Array<{ type: "text"; text: string }>;
	details: Record<string, unknown>;
	/** The same facts as `details`, for programmatic callers (codemode scripts); see `outputSchema`. */
	structuredContent: JsonValue;
	isError?: boolean;
};

/** A result the action succeeded with: its text for the model, and its facts (`details`, below). */
export function ok<D extends object>(text: string, details?: D): ToolResult {
	const data = { ok: true, ...details };
	return { content: [{ type: "text", text }], details: data, structuredContent: data as JsonValue };
}

/** `bravo, charlie (failed: delta)`: who a delivery reached, and who it did not. */
export function deliveryReport(reached: readonly string[], failed: readonly string[]): string {
	return `${reached.join(", ") || "nobody"}${failed.length ? `${FAILED_MARK}${failed.join(", ")})` : ""}`;
}

export function fail<D extends object>(text: string, details?: D): ToolResult {
	const data = { ok: false, ...details };
	return {
		content: [{ type: "text", text: `telecom: ${text}` }],
		details: data,
		structuredContent: data as JsonValue,
		isError: true,
	};
}

// ------------------------------------------------------------------ what each result carries

// The facts a result carries besides its text, per action, in `details` (and in `structuredContent`,
// the same object: AGENTS.md, rule 10). The transcript draws a result from these (`factRows`), never
// from the text written for the model. No provider sends them to the model; a codemode script gets
// them in place of the text, and what it prints reaches the model. So: facts only, never guidance,
// and never the agent's own words said back (rule 9). Fields are only ever added (results are saved
// and drawn again by later versions), and `outputSchema` stays `{ ok, ... }`: it is part of the
// codemode tool's description, which every such session pays for.

/** An agent a message or an ask reached: how it was found, and when it reads it (`stateHint`). */
export interface Reached {
	to: string;
	/** Found by path: `claims "src/db/**"`, `changed src/x.ts 2m ago`. */
	via?: string;
	/** "idle — this wakes them", "busy — it reaches them before their next step", …. */
	hint: string;
	/** send, ask: a copy (`cc`), information that never wakes them. */
	cc?: true;
}

export interface BoardDetails {
	callsign: string;
	peers: string[];
}

export interface StatusDetails {
	/** What the call did to the task peers see; "read": it named neither a task nor waits. */
	task: "set" | "unchanged" | "read";
	/** read: the task peers see, if any. */
	current?: string;
	/** Whom this agent waits for now, and which processes (`pid:48211 develop CI`). */
	waitingFor?: string[];
	/** What the call did to its waits: declared them, kept them over a new task, or cleared them. */
	waits?: "declared" | "kept" | "cleared";
	/** Processes it named that do not run, so are not waited for. */
	finished?: number[];
	/** With a new task: the teammates that wait for this agent. */
	waiters?: string[];
	/** The wait cycle the declaration closes, from this agent round to it again. */
	cycle?: string[];
}

export interface SendDetails {
	/** One recipient. */
	to?: string;
	/** Several: who got it, and who did not. */
	reached?: string[];
	failed?: string[];
	/** Every agent it reached. */
	sent: Reached[];
	/** reply: no ask was waiting (or the handle was this agent's own ask), so it went as a message. */
	asMessage?: true;
}

export interface AskDetails extends Reached {
	askId: string;
	/** The copies (`cc`) it reached, and the agents one did not reach. */
	copied?: Reached[];
	failed?: string[];
}

export interface ReplyDetails {
	to: string;
	askId: string;
}

export interface BroadcastDetails {
	reached: string[];
	failed: string[];
}

/** A pattern a claim did not take, and why. */
export interface ClaimRefusal {
	/** As shown (a worktree claim names its checkout), or as written when refused as written. */
	pattern: string;
	/**
	 * "claimed": a teammate's claim holds it back (`by`, `theirs`, `note`). With `queue: false`: a lock
	 * "held" by `by`, one `by` is "first-in-line" for, and a free one "left-free" (all or none).
	 * "cap", "line-full": past `CLAIMS_CAP` claims, or `QUEUED_CAP` locks in line. Refused as
	 * written: "covers-checkout" (outside the repository, over a checkout of it), "glob-name" (a
	 * name on the way has glob syntax), "lock-name" (malformed), "negated" (a leading "!").
	 */
	why: "claimed" | "held" | "first-in-line" | "left-free" | "cap" | "line-full" | "covers-checkout" | "glob-name" | "lock-name" | "negated";
	by?: string;
	/** The teammate's claim, as shown, and its reason. */
	theirs?: string;
	note?: string;
}

/** A teammate's claims in another checkout that one claim made overlaps: a note, not a conflict. */
export interface LaneOverlapGroup {
	/** The claim made, as shown. */
	mine: string;
	owner: string;
	/** Where the teammate's claims bind: "worktree /x/feature". */
	lane: string;
	/** How many of the teammate's claims it overlaps. */
	count: number;
	/** One: the teammate's claim, as shown, and its reason. */
	theirs?: string;
	note?: string;
	/** Several: the first few, relative to their checkout. */
	named?: string[];
}

export interface ClaimDetails {
	/** Every claim this agent holds now, as stored. */
	claims: string[];
	/** The path claims this call made, as shown. */
	claimed: string[];
	/** The locks it took, and those it held already (renewed). */
	taken?: string[];
	renewed?: string[];
	/** The locks it waits in line for, and the teammate it let go first in those lines (`behind`). */
	queued?: string[];
	behind?: string;
	/** Locks another agent took at the same moment, first: this agent is first in line. */
	lost?: string[];
	/** Every pattern not taken (a held path as stored, the rest as written), and why each was not
	 *  (`notClaimed`, as results show them). */
	refused?: string[];
	notClaimed?: ClaimRefusal[];
	/** Teammates' claims in other checkouts that the claims made overlap: how many, and grouped. */
	laneOverlaps?: number;
	overlaps?: LaneOverlapGroup[];
}

export interface ReleaseDetails {
	released: string[];
	leftQueue?: string[];
	/** Teammates told that what they waited for is free. */
	told?: string[];
	/** The teammate in line that gets the locks next, when the call named one. */
	passedTo?: string;
	/** The claims this agent still holds. */
	claims: string[];
}

export interface LogDetails {
	entries: number;
	total: number;
}

/** `"src/x.ts" overlaps bravo's claim "src/**" (parser)`: one claim meeting a teammate's. */
export function overlapClause(mine: string, owner: string, theirs: string, note?: string): string {
	return `"${mine}" overlaps ${owner}'s claim "${theirs}"${note ? ` (${note})` : ""}`;
}

/**
 * Lane overlaps as a claim's result tells them, to the model and to the human. A wide claim
 * ("e2e/**") overlaps every claim a teammate holds under it in one worktree: told one by one, each
 * with its note and the worktree's path, they were most of a 3,000-character result. Several in one
 * worktree are one clause.
 */
export function laneOverlapText(groups: readonly LaneOverlapGroup[]): string {
	return groups
		.map((g) => {
			if (g.count === 1) return `${overlapClause(g.mine, g.owner, g.theirs ?? "", g.note)} in ${g.lane}`;
			const named = (g.named ?? []).map((n) => `"${n}"`);
			const more = g.count - named.length;
			return `"${g.mine}" overlaps ${g.count} of ${g.owner}'s claims in ${g.lane}: ${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
		})
		.join("; ");
}

/** Everything `registerTool` needs except `execute`. */
export const TOOL_SPEC = {
	name: TOOL_NAME,
	label: "Telecom",
	description: [
		"Coordinate pi sessions (this project by default). Session addresses and IDs are for live coordination only. In commits, PRs, code, docs and context files, describe work by task or path. Use project roles for owners or say unknown.",
		"board: agents, tasks, claims and recent edits (scope machine: all projects).",
		"send: by address (to) or file owner (paths). Wakes idle recipients, never cc. ask: one recipient. The answer arrives by message and wakes you. reply: answer an inbound ask (askId).",
		"broadcast: tell the whole project (never wakes idle agents); with paths, agents working elsewhere get it at their next prompt. status: set the task peers see (message), and whom you wait for (waitingFor).",
		'claim: reserve paths/globs so peers stay out (message = why); "@name" (e.g. "@cargo") is a lock on a shared non-file resource. release: give them back (all if paths omitted; to = who in line gets the lock).',
		"log: past broadcasts, tasks, claims and joins (filter by paths).",
	].join("\n"),
	promptSnippet: "Coordinate with parallel pi agents: team board, message/ask/reply, broadcast, claim paths",
	promptGuidelines: [
		"When 📡 telecom shows other agents in this project: claim an area before a large change and release it after; re-read a file a peer changed before editing it; reply to a peer's ask promptly (they count on it).",
		"Message peers only for real coordination (requests, handoffs, shared-interface changes) — no acknowledgements; a message wakes an idle recipient for a turn, a `cc` does not.",
		"Broadcast only what every agent must act on, with `paths` when it is about files. Keep `status` to one line naming your task. `send` results and requests to whoever must act on them; put whoever only needs to know, and progress updates, in `cc`; use `interrupt: false` for a request that can wait until the recipient's run ends.",
		"Never poll or sleep for something that takes long. Your own job or a CI run: start it in the background (`gh run watch` for CI) and set status waitingFor [\"pid:<n>\"], then end your run: its exit wakes you. A peer's job: ask them to tell you.",
		'Take turns on a shared resource (build, test runner, port) with a lock claim such as "@cargo" (a held one puts you in line, and you are woken when it is yours), and say whom you wait for with status waitingFor, instead of negotiating leases in messages.',
	],
	parameters: TOOL_PARAMETERS,
	// Hints for permission extensions: telecom only talks to local pi sessions and edits nothing.
	annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
	// Codemode scripts receive `structuredContent` (always `{ ok, ... }`) instead of the text.
	outputSchema: Type.Object({ ok: Type.Boolean() }, { additionalProperties: true }),

	// telecom draws its own panel (the same one peers' messages arrive in), not pi's green tool box:
	// coordination reads as one thread in the transcript. The call and the result are two panels
	// with one edge (`render.ts`, `Panel`), and what came of the call hangs from it on branches. omp ignores this and draws its own card (`framed`).
	renderShell: "self",

	// `teammates`: callsigns to colour wherever a message mentions them (`actions.ts` knows them).
	renderCall(args, theme, last, teammates: readonly string[] = []) {
		// omp passes its options (with `expanded`) where pi passes the theme, and the theme last.
		const context = renderContext<ToolParams>(last, theme as unknown as { expanded?: unknown });
		const header = callHeader(args, theme, context.expanded === true);
		const message = args.message?.trim() ?? "";
		const names = [...mentioned(args), ...teammates];
		// A claim's message is its reason. What goes to a peer is Markdown, drawn as the peer's
		// transcript draws it; a status is a plain line.
		const prose = PROSE_ACTIONS.has(args.action ?? "") ? proseStyler(theme, names) : null;
		const paint = (t: string) =>
			args.action === "claim" ? paintCallsigns(theme, t, names, (x) => theme.fg("muted", x)) : prose ? t.split("\n").map(prose).join("\n") : paintCallsigns(theme, t, names);
		// Folded: the header and the start of the message share one row. Expanded: all of it.
		const text = !message
			? header
			: context.expanded
				? `${header}\n${paint(message)}`
				: `${header}${theme.fg("muted", "  ")}${paint(clip(message.replace(/\s+/g, " "), CALL_PREVIEW_CHARS))}`;
		return framed(context, theme, text, edgeColor(args, context.isError, theme), context.expanded ? {} : { clipped: new Set([0]) });
	},

	// Folded: what happened, a branch for each thing (a board or a log: as it is, up to its fold);
	// the guidance written for the model shows once expanded, as the last branch.
	renderResult(result, options, theme, last, teammates: readonly string[] = []) {
		const { expanded, isPartial } = options;
		const context = renderContext<ToolParams>(last, options);
		const text = result.content
			.map((part) => (part.type === "text" ? part.text : ""))
			.join("\n")
			.trim();
		const details = (result.details ?? {}) as Record<string, unknown>;
		const failed = context.isError || details.ok === false;
		const names = [...mentioned(context.args), ...detailCallsigns(details), ...teammates];
		const edge = edgeColor(context.args, failed, theme);
		if (isPartial) {
			return framed(context, theme, tree(theme, [[paintCallsigns(theme, `◌ ${text || "working…"}`, names, (t) => theme.fg("muted", t))]]), edge);
		}
		if (failed) {
			// A refusal says what to do next: that is for the human too, so it is never cut.
			// Styled line by line: a colour does not carry past a line break once the text is wrapped.
			const reason = text.replace(/^telecom: /, "").split("\n");
			const paintLine = (l: string) => dimCalls(theme, l, (t) => paintCallsigns(theme, t, names, (x) => theme.fg("error", x)));
			return framed(context, theme, tree(theme, [reason.map((l, i) => (i === 0 ? `${theme.fg("error", "✗")} ${paintLine(l)}` : `  ${paintLine(l)}`))]), edge);
		}
		// A board or a log is the answer the call asked for: its text is the view, drawn as the panel draws it.
		const action = context.args?.action;
		if (action === "board" || action === "log") {
			const view = action === "board" ? styleBoard(theme, text, [...names, ...boardCallsigns(text)], { title: true }) : styleLog(theme, text);
			return framed(context, theme, view, edge, expanded ? {} : { foldRows: BOARD_FOLD_ROWS, expandKey: context.expandKey });
		}
		return framed(context, theme, tree(theme, resultBranches(context.args, text, details, names, theme, expanded)), edge, expanded ? {} : { foldRows: RESULT_FOLD_ROWS, expandKey: context.expandKey });
	},
} satisfies Omit<ToolDefinition<typeof TOOL_PARAMETERS>, "execute">;

// ------------------------------------------------------------------ how a call and its result look

/** The tool's rendering in telecom's panel on pi; bare on omp, which draws its own tinted card. */
function framed(context: RenderContext<ToolParams>, theme: Theme, text: string | readonly Line[], edge: ThemeColor, opts: FoldOptions = {}): Component {
	if (context.host === "omp") return foldedText(theme, text, opts);
	return telecomPanel(theme, text, edge, context.outputPad, opts);
}

/** The callsign `to` names, when it names one (it may also be a session name or an id). */
function targetCallsign(args: Partial<ToolParams> | undefined): string | undefined {
	const to = args?.to?.trim().replace(/^@/, "").toLowerCase();
	return to && CALLSIGN_PATTERN.test(to) ? to : undefined;
}

function mentioned(args: Partial<ToolParams> | undefined): string[] {
	const to = targetCallsign(args);
	return to ? [to] : [];
}

function detailCallsigns(details: Record<string, unknown>): string[] {
	const names: string[] = [];
	const add = (value: unknown) => {
		if (typeof value === "string") names.push(value);
	};
	for (const key of ["to", "from", "callsign", "waiting"]) add(details[key]);
	for (const key of ["peers", "reached", "failed", "waitingFor", "waiters", "cycle", "told"]) {
		const list = details[key];
		if (Array.isArray(list)) list.forEach(add);
	}
	// The agents inside lists of facts: whom a message reached, who holds what a claim did not take.
	for (const [key, field] of [["sent", "to"], ["copied", "to"], ["notClaimed", "by"], ["overlaps", "owner"]] as const) {
		const list = details[key];
		if (Array.isArray(list)) for (const item of list) if (item && typeof item === "object") add((item as Record<string, unknown>)[field]);
	}
	return names;
}

/** The panel's edge: the addressee's colour, so a conversation keeps one colour; red on failure. */
function edgeColor(args: Partial<ToolParams> | undefined, failed: boolean, theme: Theme): ThemeColor {
	if (failed) return "error";
	const to = targetCallsign(args);
	return to ? agentColor(to, theme) : HEADER_COLOR;
}

/** Actions whose `message` another agent reads. */
const PROSE_ACTIONS: ReadonlySet<string> = new Set(["send", "ask", "reply", "broadcast"]);

/** The recipients of a `send` to several, or of its copies. A single name may be a session's, which has no colour. */
function namesIn(list: string): string[] {
	return list.includes(",") || CALLSIGN_PATTERN.test(list.trim()) ? list.split(",").map((n) => n.trim()).filter((n) => CALLSIGN_PATTERN.test(n)) : [];
}

/** `send → bravo · cc delta`, `claim src/auth/**`, `broadcast → the team · about src/db`. */
function callHeader(args: Partial<ToolParams>, theme: Theme, expanded = false): string {
	const action = args.action ?? "…";
	// All of the header is bold; the message that may follow it on the row is not.
	const muted = (t: string) => headText(theme, t, [], "muted");
	const arrow = muted(" → ");
	// As the model wrote them, before pi checks them against the schema: one path may be a bare string.
	const paths = [args.paths ?? []].flat().filter((p) => typeof p === "string" && p.trim());
	const pathList = headText(theme, tilde(paths.join(", ")));
	let head = theme.bold(theme.fg(HEADER_COLOR, action));
	const to = args.to?.trim();
	const callsign = targetCallsign(args);
	const who = callsign ? callsignText(theme, callsign) : to ? headText(theme, to, namesIn(to), to.includes(",") ? "muted" : "text") : "";
	switch (action) {
		case "send":
		case "ask":
			if (who) head += arrow + who;
			else if (paths.length) head += `${arrow}${muted("whoever owns ")}${pathList}`;
			if (args.cc?.trim()) head += muted(`${who || paths.length ? " · " : " "}cc `) + headText(theme, args.cc.trim(), namesIn(args.cc), "muted");
			if (action === "ask" && args.timeoutSec && args.timeoutSec > 0) head += muted(` · open ${Math.round(Math.min(args.timeoutSec, MAX_ASK_TIMEOUT_MS / 1000))}s`);
			break;
		case "reply":
			if (who) head += arrow + who;
			// The handle means nothing to the human, and the result names the peer: shown expanded only.
			if (args.askId && expanded) head += theme.fg("dim", ` · ${args.askId}`);
			break;
		case "broadcast":
			head += arrow + muted(args.scope === "machine" ? "every agent on this machine" : "the team");
			if (paths.length) head += muted(" · about ") + pathList;
			break;
		case "claim":
			if (paths.length) head += ` ${pathList}`;
			break;
		case "release":
			head += paths.length ? ` ${pathList}` : muted(" every claim");
			break;
		case "board":
			if (args.scope === "machine") head += muted(" · every agent on this machine");
			break;
		case "log":
			if (paths.length) head += muted(" · about ") + pathList;
			break;
	}
	return head;
}

/** One thing a result says: a branch under its call. */
interface Row {
	text: string;
}

/** How rows are styled: callsigns in their colours (`say`), or muted with calls dimmed (`muted`). */
interface Paint {
	theme: Theme;
	say: (t: string) => string;
	muted: (t: string) => string;
}

/** "✓ claimed src/x.ts": something done. */
function done({ theme, say }: Paint, text: string): Row {
	return { text: `${theme.fg("success", "✓")} ${say(text)}` };
}

/** "! …": news the human should see folded, already styled. */
function warned(theme: Theme, styled: string): Row {
	return { text: `${theme.fg("warning", "!")} ${styled}` };
}

/** The paths a call names, trimmed, without blanks (as `actions.ts` reads them). */
function argPaths(args: Partial<ToolParams> | undefined): string[] {
	return (args?.paths ?? []).map((p) => p.trim()).filter(Boolean);
}

/**
 * A successful result, for the human: a branch for each thing that happened, drawn from its
 * `details`, then, once expanded, the text written for the model, word for word and quieter. The
 * text is never parsed, so the model's wording can change without the view noticing. A result saved
 * by an older telecom carries no facts to draw (`factRows` returns null): its text is shown as it is.
 */
function resultBranches(
	args: Partial<ToolParams> | undefined,
	text: string,
	details: Record<string, unknown>,
	names: readonly string[],
	theme: Theme,
	expanded: boolean,
): Line[][] {
	const paint: Paint = {
		theme,
		say: (t) => childText(theme, tilde(t), names),
		muted: (t) => dimCalls(theme, tilde(t), (s) => childText(theme, s, names)),
	};
	const facts = factRows(args, details, paint);
	const branches: Line[][] = (facts ?? []).map((row) => [row.text]);
	if (expanded || facts === null) {
		const told = text.split("\n").filter((l) => l.trim());
		if (told.length > 0) branches.push(told.map((l) => dimCalls(theme, l, (s) => childText(theme, s, names, "dim"))));
	}
	return branches;
}

/** What a result says happened, from its facts; null when it carries none (an older telecom wrote it). */
function factRows(args: Partial<ToolParams> | undefined, details: Record<string, unknown>, paint: Paint): Row[] | null {
	switch (args?.action) {
		case "send":
			return sentRows(details, paint, "");
		case "ask":
			return askRows(details, paint);
		case "reply":
			// No ask was waiting (or the handle was this agent's own ask), so it went as a message.
			if (details.asMessage === true) return sentRows(details, paint, "as a message");
			return typeof details.to === "string" ? [done(paint, `replied to ${details.to}`)] : null;
		case "broadcast":
			return broadcastRows(details, argPaths(args), paint);
		case "status":
			return statusRows(details, paint);
		case "claim":
			return claimRows(details, paint);
		case "release":
			return releaseRows(details, argPaths(args), paint);
		default:
			return null;
	}
}

/** "bravo", or `bravo, which claims "src/db/**"` for an agent found by path. */
function reachedName(reached: Reached): string {
	return reached.via ? `${reached.to}, which ${reached.via}` : reached.to;
}

/** When a message is read, for the human: the sentences the model gets, in two words. Any other is shown whole. */
const SHORT_HINT: Readonly<Record<string, string>> = {
	"idle — this wakes them": "idle, woken",
	"idle — they read it at their next run; a cc does not wake them": "idle, not woken",
	"busy — it reaches them before their next step": "busy, next step",
	"busy — it reaches them when their current run ends": "busy, after this run",
};

/** "✓ bravo · idle, woken": an agent it reached, and when it reads it. */
function reachedRow(reached: Reached, { theme, say }: Paint, how = ""): Row {
	const quiet = [reached.cc ? "cc" : "", how, SHORT_HINT[reached.hint] ?? reached.hint].filter(Boolean).map((t) => ` · ${t}`).join("");
	return { text: `${theme.fg(reached.cc ? "muted" : "success", "✓")} ${say(reachedName(reached))}${theme.fg("dim", quiet)}` };
}

/** "✗ not delivered to delta", when someone was missed. */
function missedRows(failed: unknown, { theme }: Paint): Row[] {
	if (!Array.isArray(failed) || failed.length === 0) return [];
	return [{ text: `${theme.fg("error", "✗")} ${theme.fg("error", `not delivered to ${failed.join(", ")}`)}` }];
}

/** Whom a message reached, a branch each, and whom it did not. */
function sentRows(details: Record<string, unknown>, paint: Paint, how: string): Row[] | null {
	if (!Array.isArray(details.sent)) return null;
	const { sent } = details as unknown as SendDetails;
	return [...sent.map((r) => reachedRow(r, paint, how)), ...missedRows(details.failed, paint)];
}

/** "✓ bravo · idle — this wakes them · ask-…", then its copies. The answer arrives later, as a reply message (`render.ts`). */
function askRows(details: Record<string, unknown>, paint: Paint): Row[] | null {
	if (typeof details.hint !== "string") return null;
	const ask = details as unknown as AskDetails;
	const asked = reachedRow(ask, paint);
	return [
		{ text: `${asked.text}${paint.theme.fg("dim", ` · ${ask.askId}`)}` },
		...(ask.copied ?? []).map((r) => reachedRow(r, paint)),
		...missedRows(ask.failed, paint),
	];
}

/** "✓ reached bravo · about src/db: …": who got it, and when, for a focused one. */
function broadcastRows(details: Record<string, unknown>, about: readonly string[], paint: Paint): Row[] | null {
	if (!Array.isArray(details.reached) || !Array.isArray(details.failed)) return null;
	const { reached } = details as unknown as BroadcastDetails;
	const { theme, say } = paint;
	const where = about.length > 0 ? theme.fg("muted", " · agents working there get it now, the rest at their next prompt") : "";
	return [{ text: `${theme.fg("success", "✓")} ${say(`reached ${reached.join(", ") || "nobody"}`)}${where}` }, ...missedRows(details.failed, paint)];
}

/**
 * "✓ status set · waiting for bravo". The task itself is in the call above (it is never said back),
 * and who waits for this agent, or a wait cycle it closes, is news for the human as well.
 */
function statusRows(details: Record<string, unknown>, paint: Paint): Row[] | null {
	const status = details as unknown as StatusDetails;
	if (status.task !== "set" && status.task !== "unchanged" && status.task !== "read") return null;
	const { theme, muted } = paint;
	const waitingFor = (status.waitingFor ?? []).join(", ");
	const head =
		status.task === "set"
			? "status set"
			: status.task === "unchanged"
				? "task unchanged"
				: `your task as peers see it: ${status.current ?? "(none)"}${waitingFor ? `; waiting for ${waitingFor}` : ""}`;
	const waits =
		status.waits === "declared"
			? `waiting for ${waitingFor}`
			: status.waits === "kept"
				? `still waiting for ${waitingFor}`
				: status.waits === "cleared"
					? "no longer waiting for anyone"
					: "";
	const rows: Row[] = [{ text: `${theme.fg("success", "✓")} ${paint.say(head)}${waits ? paintCallsigns(theme, ` · ${waits}`, status.waitingFor ?? [], (t) => theme.fg("warning", t)) : ""}` }];
	const finished = status.finished ?? [];
	if (finished.length > 0) rows.push(warned(theme, muted(`${finished.length === 1 ? "process" : "processes"} ${finished.join(", ")} ${finished.length === 1 ? "is" : "are"} not running.`)));
	const waiters = status.waiters ?? [];
	if (waiters.length > 0) rows.push(warned(theme, muted(`${waiters.join(", ")} ${waiters.length === 1 ? "waits" : "wait"} for you.`)));
	if (status.cycle?.length) rows.push(warned(theme, muted(`This closes a wait cycle: ${status.cycle.join(" → ")}.`)));
	return rows;
}

/** A claim's result: what it took (✓), what it waits in line for (◌), and what it did not take (!). */
function claimRows(details: Record<string, unknown>, paint: Paint): Row[] | null {
	if (!Array.isArray(details.claimed)) return null;
	const claim = details as unknown as ClaimDetails;
	const { theme, muted } = paint;
	const rows: Row[] = [];
	if (claim.claimed.length > 0) {
		rows.push(done(paint, `claimed ${claim.claimed.join(", ")}`));
		// A lane overlap is news for the human too; the model is told it with the paths claimed.
		if (claim.overlaps?.length) rows.push(warned(theme, paintCallsigns(theme, `${laneOverlapText(claim.overlaps)}.`, claim.overlaps.map((o) => o.owner), (t) => theme.fg("warning", t))));
	}
	if (claim.taken?.length) rows.push(done(paint, `claimed ${claim.taken.join(", ")}`));
	if (claim.renewed?.length) rows.push(done(paint, `renewed ${claim.renewed.join(", ")}`));
	const lost = claim.lost ?? [];
	if (lost.length > 0) {
		rows.push(warned(theme, muted(`${lost.join(", ")}: another agent took ${lost.length === 1 ? "it" : "them"} at the same moment, first. You are first in line, and woken when it frees.`)));
	}
	for (const name of claim.queued ?? []) rows.push({ text: `${theme.fg("accent", "◌")} ${paint.say(`queued for ${name}${claim.behind ? `, behind ${claim.behind}` : ""}`)}` });
	rows.push(...refusalRows(claim.notClaimed ?? [], paint));
	return rows;
}

/**
 * Why patterns were not claimed, by kind, as the human reads it: the fact only. What to do next is
 * the model's to read, in the text below once expanded.
 */
const REFUSED: ReadonlyArray<readonly [ClaimRefusal["why"], (patterns: readonly string[]) => string]> = [
	["left-free", (p) => `${p.join(", ")} ${p.length === 1 ? "was" : "were"} left free: with queue: false, locks are taken together or not at all`],
	["cap", (p) => `${p.join(", ")}: you hold as many claims as one session may`],
	["line-full", (p) => `${p.join(", ")}: you are in line for as many locks as one session may`],
	["covers-checkout", (p) => `${p.join(", ")} ${p.length === 1 ? "overlaps" : "overlap"} a checkout of this repository`],
	["glob-name", (p) => `${p.join(", ")}: a folder or file on the way has *, ?, [ or { in its name`],
	["lock-name", (p) => `${p.map((n) => JSON.stringify(n)).join(", ")} ${p.length === 1 ? "is not a lock name" : "are not lock names"}`],
	["negated", (p) => `${p.join(", ")}: a claim cannot exclude paths`],
];

/** "! Not claimed: …", a row per kind of reason. */
function refusalRows(refusals: readonly ClaimRefusal[], { theme, muted }: Paint): Row[] {
	const of = (...why: ReadonlyArray<ClaimRefusal["why"]>) => refusals.filter((r) => why.includes(r.why));
	const reasons: string[] = [];
	const claimed = of("claimed");
	if (claimed.length > 0) reasons.push(claimed.map((r) => overlapClause(r.pattern, r.by ?? "", r.theirs ?? "", r.note)).join("; "));
	const locked = of("held", "first-in-line");
	if (locked.length > 0) {
		reasons.push(locked.map((r) => (r.why === "held" ? `${r.pattern} is held by ${r.by}` : `${r.pattern} is free, but ${r.by} is first in line for it`)).join("; "));
	}
	for (const [why, say] of REFUSED) {
		const patterns = of(why).map((r) => r.pattern);
		if (patterns.length > 0) reasons.push(say(patterns));
	}
	return reasons.map((reason) => warned(theme, muted(`Not claimed: ${reason}.`)));
}

/** "✓ released src/x · told bravo, who had been waiting", or that nothing was held to release. */
function releaseRows(details: Record<string, unknown>, asked: readonly string[], paint: Paint): Row[] | null {
	if (!Array.isArray(details.claims) || !Array.isArray(details.released)) return null;
	const release = details as unknown as ReleaseDetails;
	const { theme, say } = paint;
	const released = release.released.length > 0 ? `released ${release.released.join(", ")}` : "";
	const left = release.leftQueue?.length ? `left the queue for ${release.leftQueue.join(", ")}` : "";
	if (!released && !left) {
		// Only locks can be not held without a refusal, and lock names are lower case (`resourceKey`).
		const what = release.claims.length === 0 ? "you hold no claims" : `you do not hold ${asked.map((p) => p.toLowerCase()).join(", ")}`;
		return [{ text: `${theme.fg("success", "✓")} ${say(what)}${theme.fg("muted", " · nothing to release")}` }];
	}
	if (release.passedTo) return [done(paint, `${released}, to ${release.passedTo}${left ? `; ${left}` : ""}`)];
	const told = release.told ?? [];
	if (told.length > 0) {
		return [{ text: `${theme.fg("success", "✓")} ${say(released)}${theme.fg("muted", ` · told ${told.join(", ")}, who had been waiting${left ? `; ${left}` : ""}`)}` }];
	}
	return [done(paint, [released, left].filter(Boolean).join("; "))];
}
