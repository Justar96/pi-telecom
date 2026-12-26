/**
 * view — the team at a glance, for the human: the footer status, the live widget above the
 * editor, and the `/telecom` panels (the board, and the list of commands). Nothing here reaches
 * the model; the board text the model reads is `board.ts`, and the panel only restyles it.
 *
 * In the TUI these draw with the theme, in each agent's colour (`render.ts`). RPC and print modes
 * get the same facts as plain text: their clients show strings, not terminal colours.
 */
import { basename } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { UNRESPONSIVE_MS } from "./awareness.ts";
import { jobNames } from "./locks.ts";
import { type BoardScope, familyOrder, idleFor, liveClaims } from "./board.ts";
import { type PlaceCache, sameRepo, workingCheckout } from "./project.ts";
import {
	boardCallsigns,
	callsignText,
	HangingText,
	HEADER_COLOR,
	type Paint,
	paintCallsigns,
	plainText,
	type StateKind,
	stateMark,
	styleBoard,
	tilde,
	type Line,
	unmarked,
	quietCallsign,
} from "./render.ts";
import { type Component, type Keybindings, keyName, pressed, screenRows, truncateToWidth, type UiHost, visibleWidth } from "./term.ts";
import type { Presence } from "./transport.ts";
import { elapsed, plural } from "./util.ts";

/** The widget lists at most this many agents; `/telecom` shows everyone. */
const WIDGET_AGENTS = 8;
/** …and at most this many unanswered asks. */
const WIDGET_ASKS = 3;
/** Callsign column width cap, so one long name cannot squeeze every task. */
const NAME_CAP = 16;
/** Below this width the widget drops its right-hand column (claims, lanes). */
const NARROW = 60;
/** Rows the board panel keeps for its frame (rules, title, hints) and for the chat above it. */
const PANEL_CHROME_ROWS = 12;
/** A widget row gives its task at least this many columns before anything on its right. */
const TASK_MIN = 24;
/** A claim in the widget takes at most this many columns: its end says which, its start is the same for all. */
const CLAIM_CAP = 28;
/** A widget row names the tool a busy agent is in with at most this many columns. */
const STEP_TOOL_CAP = 12;

// ------------------------------------------------------------------ the commands

export interface CommandSpec {
	name: string;
	/** Its arguments as the help shows them; a command with any takes the rest of the line. */
	args?: string;
	about: string;
}

/** Every `/telecom` subcommand: the help text, the completions and the command list come from here. */
export const COMMANDS: readonly CommandSpec[] = [
	{ name: "board", about: "team board for this repository (also plain /telecom)" },
	{ name: "all", about: "every agent on this machine" },
	{ name: "run", args: "<prompt>", about: "start work in every session in this repository, this one too" },
	{ name: "msg", args: "<agent> <text>", about: "message an agent as its human (wakes it when idle)" },
	{ name: "broadcast", args: "<text>", about: "tell every agent in this repository" },
	{ name: "log", about: "what the team did: broadcasts, tasks, claims, joins and leaves" },
	{ name: "widget", about: "show or hide the live team above the editor" },
	{ name: "release", about: "drop every claim this agent holds" },
	{ name: "name", args: "<callsign>", about: "rename this agent" },
	{ name: "off", about: "disconnect this session and release its claims" },
	{ name: "on", about: "reconnect this session" },
	{ name: "help", about: "this list" },
];

/** A command with its arguments: `msg <agent> <text>`. */
export function usage(command: CommandSpec): string {
	return command.args ? `${command.name} ${command.args}` : command.name;
}

/** The help as plain text: aligned columns, one command per line. */
export function helpText(): string {
	const usages = COMMANDS.map((c) => `/telecom ${usage(c)}`);
	const width = Math.max(...usages.map((u) => u.length)) + 2;
	return ["telecom commands", ...COMMANDS.map((c, i) => `${(usages[i] ?? "").padEnd(width)}${c.about}`)].join("\n");
}

// ------------------------------------------------------------------ the footer

export interface StatusInput {
	callsign: string;
	peers: number;
	busy: number;
	subagents: number;
	claims: number;
	asks: number;
}

/** `telecom alpha · 2 peers (1 busy) · 1 claim · 1 ask waiting`; the words are the same with or without colour. */
export function statusText(s: StatusInput, paint: Paint): string {
	const sep = paint.fg("dim", " · ");
	const parts = [`${paint.fg("muted", "telecom")} ${callsignText(paint, s.callsign)}`];
	let who: string;
	if (s.peers === 0) who = paint.fg("dim", "solo");
	else who = paint.fg("muted", plural(s.peers, "peer")) + (s.busy > 0 ? paint.fg("success", ` (${s.busy} busy)`) : "");
	if (s.subagents > 0) who += paint.fg("muted", ` + ${plural(s.subagents, "subagent")}`);
	parts.push(who);
	if (s.claims > 0) parts.push(paint.fg("muted", plural(s.claims, "claim")));
	if (s.asks > 0) parts.push(paint.bold(paint.fg("warning", `${plural(s.asks, "ask")} waiting`)));
	return parts.join(sep);
}

/** The footer while telecom is off in this session. */
export function offStatus(paint: Paint, why?: string): string {
	return paint.fg("dim", `telecom off${why ? ` (${why})` : ""}`);
}

// ------------------------------------------------------------------ the live widget

export interface TeamSnapshot {
	self: Presence;
	peers: readonly Presence[];
	asks: ReadonlyArray<{ id: string; fromCallsign: string; text: string }>;
	now: number;
}

/** An agent's state, as the widget colours it. */
function stateOf(peer: Presence, self: Presence, now: number): StateKind {
	if (peer.id !== self.id && now - peer.heartbeatAt > UNRESPONSIVE_MS) return "away";
	if (peer.state === "busy" && peer.waitingOn?.length) return "waiting";
	return peer.state;
}

/** The state word a widget row shows: `busy bash 14m` in a long tool call, `idle 12m`, `wait`, `away`. */
function stateWord(peer: Presence, kind: StateKind, now: number): string {
	if (kind === "busy" && peer.step) return `busy ${truncateToWidth(peer.step.tool, STEP_TOOL_CAP, "…")} ${elapsed(peer.step.since, now)}`;
	const idle = kind === "idle" ? idleFor(peer, now) : null;
	if (idle) return `idle ${idle}`;
	return kind === "waiting" ? "wait" : kind;
}

/** `~/a/b/c/d/**` as `…/c/d/**`: as many of its last folders as fit `CLAIM_CAP`. */
export function shortPath(path: string): string {
	const shown = tilde(path);
	if (visibleWidth(shown) <= CLAIM_CAP) return shown;
	const parts = shown.split("/");
	let tail = parts.pop() ?? "";
	while (parts.length > 0 && visibleWidth(`…/${parts.at(-1)}/${tail}`) <= CLAIM_CAP) tail = `${parts.pop()}/${tail}`;
	return truncateToWidth(`…/${tail}`, CLAIM_CAP, "…");
}

/** Pad `text` (which may carry colour) to `width` visible columns. */
function pad(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

/** A row of the widget under another: its branch, or none for an agent of its own. */
type Branch = "" | "├ " | "└ ";

/**
 * The widget: a rule, then one row per agent (this one first) with its state, task, and on the
 * right whom it waits for, its claims or the checkout it works in, each subagent on a branch of its
 * parent, then the asks waiting on this agent. Every row fits `width`. `places` saves walking the tree on every redraw.
 */
export function widgetLines(snap: TeamSnapshot, paint: Paint, width: number, places?: PlaceCache): string[] {
	const { self, now } = snap;
	const team = snap.peers.filter((p) => p.id !== self.id && sameRepo(p, self));
	const rows = familyOrder([self, ...team]);
	const ids = new Map(rows.map((p) => [p.id, p]));
	const isChild = (p: Presence): boolean => Boolean(p.parent && ids.has(p.parent));
	const shown = rows.slice(0, WIDGET_AGENTS);
	const asks = snap.asks.slice(0, WIDGET_ASKS);
	const moreAsks = snap.asks.length - asks.length;
	const branchOf = (p: Presence, i: number): Branch => {
		if (!isChild(p)) return "";
		const next = shown[i + 1];
		return next && isChild(next) ? "├ " : "└ ";
	};
	const nameWidth = Math.min(NAME_CAP, Math.max(...shown.map((p, i) => p.callsign.length + branchOf(p, i).length)));
	const wide = width >= NARROW;
	const words = new Map(shown.map((p) => [p.id, stateWord(p, stateOf(p, self, now), now)]));
	const stateWidth = Math.max(4, ...[...words.values()].map((w) => visibleWidth(w)));
	const lines: string[] = [];

	const busy = team.filter((p) => stateOf(p, self, now) === "busy").length;
	const title = ` ${paint.bold(paint.fg(HEADER_COLOR, "telecom"))} `;
	const counts = team.length === 0 ? "no one else here yet" : `${plural(team.length, "other agent")}${busy > 0 ? ` · ${busy} busy` : ""}`;
	const right = ` ${paint.fg("dim", counts)} `;
	const rule = Math.max(0, width - visibleWidth(title) - visibleWidth(right) - 2);
	lines.push(truncateToWidth(`${paint.fg("borderMuted", "──")}${title}${paint.fg("borderMuted", "─".repeat(rule))}${right}`, width));

	for (const [i, p] of shown.entries()) {
		const kind = stateOf(p, self, now);
		const mark = stateMark(paint, kind, words.get(p.id) ?? kind);
		const branch = branchOf(p, i);
		const name = pad(`${mark.dot} ${paint.fg("dim", branch)}${(branch ? quietCallsign : callsignText)(paint, truncateToWidth(p.callsign, nameWidth - branch.length, "…"))}`, nameWidth + 2);
		const word = branch ? paint.fg("dim", words.get(p.id) ?? kind) : mark.word;
		const extras: string[] = [];
		if (p.id === self.id) extras.push(paint.fg("accent", "you"));
		// Renamed on its way back (its word was in use): the human knew this session by the old one.
		if (p.formerly) extras.push(`${paint.fg("muted", "was")} ${callsignText(paint, p.formerly)}`);
		const waits = (p.blockedOn ?? []).flatMap((id) => ids.get(id)?.callsign ?? []).concat(jobNames(p));
		if (waits.length > 0) extras.push(`${paint.fg("warning", "waits on")} ${waits.map((w) => callsignText(paint, w)).join(paint.fg("dim", ", "))}`);
		// Who it is and what holds it up stay on a narrow row; the rest gives way to the task.
		const kept = extras.length;
		const claims = liveClaims(p, now);
		if (claims.length > 0) extras.push(paint.fg("muted", `holds ${shortPath(claims[0]?.pattern ?? "")}${claims.length > 1 ? ` +${claims.length - 1}` : ""}`));
		// Another checkout, where the agent works as the board says it (not where it started): named
		// by its directory, which is how worktrees are usually told apart.
		const working = workingCheckout(p, places);
		if (working !== self.projectRoot) extras.push(paint.fg("muted", `in ${basename(working)}`));
		const fixed = 1 + nameWidth + 2 + 2 + stateWidth + 2;
		// The task comes first: what is on the right goes, last one first, until the task has its room.
		const sep = paint.fg("dim", " · ");
		while (extras.length > kept && p.task && width - fixed - 2 - visibleWidth(extras.join(sep)) < Math.min(TASK_MIN, visibleWidth(p.task))) extras.pop();
		const tail = wide ? extras.join(sep) : "";
		const head = ` ${name}  ${pad(word, stateWidth)}  `;
		const room = width - visibleWidth(head) - (tail ? visibleWidth(tail) + 2 : 0);
		const task = p.task
			? paint.fg(branch ? "dim" : "text", truncateToWidth(p.task, Math.max(0, room), "…"))
			: paint.fg("dim", truncateToWidth("no task yet", Math.max(0, room), "…"));
		const line = tail ? `${head}${pad(task, Math.max(0, room))}  ${tail}` : `${head}${task}`;
		lines.push(truncateToWidth(line, width, "…"));
	}
	if (rows.length > shown.length) {
		lines.push(paint.fg("dim", truncateToWidth(`   … ${rows.length - shown.length} more · /telecom shows everyone`, width, "…")));
	}
	// Last, next to the editor: the one thing here that waits for this agent.
	for (const ask of asks) {
		const head = ` ${paint.fg("warning", "?")} ${callsignText(paint, ask.fromCallsign)} ${paint.fg("warning", "asks")}  `;
		const room = Math.max(0, width - visibleWidth(head));
		lines.push(`${head}${plainText(paint, truncateToWidth(ask.text.replace(/\s+/g, " "), room, "…"))}`);
	}
	if (moreAsks > 0) lines.push(paint.fg("dim", truncateToWidth(`   … ${moreAsks} more asks waiting`, width, "…")));
	return lines;
}

/** The widget as a component: it redraws from `source` when told something changed. */
export class TeamWidget implements Component {
	private readonly theme: Theme;
	private readonly source: () => TeamSnapshot | null;
	private cache: { width: number; lines: string[] } | undefined;
	/** Each folder's checkout, kept across redraws: the widget redraws on every team refresh. */
	private readonly places: PlaceCache = new Map();

	constructor(theme: Theme, source: () => TeamSnapshot | null) {
		this.theme = theme;
		this.source = source;
	}

	render(width: number): string[] {
		if (this.cache?.width === width) return this.cache.lines;
		const snap = this.source();
		const lines = snap ? widgetLines(snap, this.theme, width, this.places) : [];
		this.cache = { width, lines };
		return lines;
	}

	invalidate(): void {
		this.cache = undefined;
	}
}

// ------------------------------------------------------------------ the /telecom panels

function rule(paint: Paint, width: number): string {
	return paint.fg("borderAccent", "─".repeat(Math.max(1, width)));
}

/**
 * A hint row: keys on the left, `aside` on the right. Asides are in order of importance; the
 * last ones are dropped until the row fits.
 */
function hintRow(paint: Paint, keys: string, aside: readonly string[], width: number): string {
	const left = ` ${paint.fg("dim", keys)}`;
	for (let n = aside.length; n >= 0; n--) {
		const parts = aside.slice(0, n).filter(Boolean);
		const right = parts.length > 0 ? `${paint.fg("dim", parts.join(" · "))} ` : "";
		const gap = width - visibleWidth(left) - visibleWidth(right);
		if (gap >= 2) return `${left}${" ".repeat(gap)}${right}`;
	}
	return truncateToWidth(left, width, "…");
}

export interface BoardPanelOptions {
	theme: Theme;
	keybindings: Keybindings;
	tui: UiHost;
	scope: BoardScope;
	/** The board text for a scope: what the model's `board` action returns. */
	board: (scope: BoardScope) => string;
	/** Diagnostics for the hint row (guard mode, last heartbeat). */
	aside: () => string;
	/** Turn the widget on or off; returns whether it is on now. */
	toggleWidget: () => boolean;
	done: () => void;
}

/**
 * `/telecom`: the board in a panel where the editor was, styled, scrollable when it is taller than
 * the terminal, and live (`refresh()` on every team refresh). Tab switches between this repository
 * and the whole machine, `w` toggles the widget, escape or enter closes.
 */
export class BoardPanel implements Component {
	private readonly opts: BoardPanelOptions;
	private scope: BoardScope;
	private text = "";
	private offset = 0;
	private note = "";
	private cache: { width: number; lines: string[] } | undefined;

	constructor(opts: BoardPanelOptions) {
		this.opts = opts;
		this.scope = opts.scope;
		this.refresh();
	}

	/** Re-read the board: the team changed, or a second passed. */
	refresh(): void {
		this.text = this.opts.board(this.scope);
		this.cache = undefined;
	}

	handleInput(data: string): void {
		const { keybindings, tui } = this.opts;
		const key = keyName(data);
		if (pressed(keybindings, data, "tui.select.cancel") || pressed(keybindings, data, "tui.select.confirm") || key === "q") {
			this.opts.done();
			return;
		}
		if (key === "tab" || key === "left" || key === "right") {
			this.scope = this.scope === "project" ? "machine" : "project";
			this.offset = 0;
			this.note = "";
			this.refresh();
		} else if (key === "w") {
			this.note = this.opts.toggleWidget() ? "widget on" : "widget off";
		} else if (pressed(keybindings, data, "tui.select.up")) {
			this.offset = Math.max(0, this.offset - 1);
		} else if (pressed(keybindings, data, "tui.select.down")) {
			this.offset++;
		} else if (pressed(keybindings, data, "tui.select.pageUp")) {
			this.offset = Math.max(0, this.offset - 10);
		} else if (pressed(keybindings, data, "tui.select.pageDown")) {
			this.offset += 10;
		} else {
			return;
		}
		this.cache = undefined;
		tui.requestRender();
	}

	render(width: number): string[] {
		if (this.cache?.width === width) return this.cache.lines;
		const { theme } = this.opts;
		const [first = "", ...rest] = this.text.split("\n");
		const callsigns = boardCallsigns(this.text);
		const tab = (scope: BoardScope, label: string) =>
			scope === this.scope ? theme.bold(theme.fg("accent", `● ${label}`)) : theme.fg("muted", `○ ${label}`);
		const title = ` ${theme.bold(theme.fg(HEADER_COLOR, "Telecom"))}   ${tab("project", "this repository")}   ${tab("machine", "this machine")}`;
		const indented = (text: string | readonly Line[]) => new HangingText(text).render(Math.max(1, width - 2)).map((line) => ` ${line}`);
		const subtitle = indented(paintCallsigns(theme, tilde(unmarked(first)), callsigns, (t) => theme.fg("muted", t)));
		const body = indented(styleBoard(theme, rest.join("\n").replace(/^\n+/, ""), callsigns, { spacious: true }));
		const room = Math.max(4, screenRows(this.opts.tui) - PANEL_CHROME_ROWS);
		const scrolls = body.length > room;
		this.offset = Math.min(this.offset, Math.max(0, body.length - room));
		const visible = scrolls ? body.slice(this.offset, this.offset + room) : body;
		const keys = ["tab switch view", "w widget", ...(scrolls ? ["↑↓ scroll"] : []), "esc close"].join(" · ");
		const position = scrolls ? `${this.offset + 1}–${this.offset + visible.length} of ${body.length}` : "";
		const aside = [this.note, position, this.opts.aside()];
		const lines = [
			rule(theme, width),
			truncateToWidth(title, width, "…"),
			...subtitle,
			"",
			...visible,
			"",
			hintRow(theme, keys, aside, width),
			rule(theme, width),
		].map((line) => truncateToWidth(line, width, "…"));
		this.cache = { width, lines };
		return lines;
	}

	invalidate(): void {
		this.cache = undefined;
	}
}

/** Columns of the command list's left column: the longest command with its arguments, and a gap. */
const COMMAND_COLUMN = 26;

export interface CommandListOptions {
	theme: Theme;
	keybindings: Keybindings;
	tui: UiHost;
	/** Who this is, for the title: `alpha · 2 peers`, or `off`. */
	status: string;
	done: (command: CommandSpec | undefined) => void;
}

/** `/telecom help`: every command with what it does; enter runs it, or starts typing its arguments. */
export class CommandList implements Component {
	private readonly opts: CommandListOptions;
	private selected = 0;

	constructor(opts: CommandListOptions) {
		this.opts = opts;
	}

	handleInput(data: string): void {
		const { keybindings, done, tui } = this.opts;
		if (pressed(keybindings, data, "tui.select.cancel")) return done(undefined);
		if (pressed(keybindings, data, "tui.select.confirm")) return done(COMMANDS[this.selected]);
		const step = pressed(keybindings, data, "tui.select.up") ? -1 : pressed(keybindings, data, "tui.select.down") ? 1 : 0;
		if (step === 0) return;
		this.selected = (this.selected + step + COMMANDS.length) % COMMANDS.length;
		tui.requestRender();
	}

	/** One command: what to type, and what it does. */
	private row(command: CommandSpec, selected: boolean): string {
		const { theme } = this.opts;
		const name = usage(command).padEnd(COMMAND_COLUMN);
		return selected ? theme.bold(theme.fg("accent", `→ ${name}${command.about}`)) : `  ${plainText(theme, name)}${theme.fg("muted", command.about)}`;
	}

	render(width: number): string[] {
		const { theme } = this.opts;
		const title = ` ${theme.bold(theme.fg(HEADER_COLOR, "Telecom commands"))}`;
		const status = `${this.opts.status} `;
		const gap = width - visibleWidth(title) - visibleWidth(status);
		return [
			rule(theme, width),
			gap >= 2 ? `${title}${" ".repeat(gap)}${status}` : truncateToWidth(title, width, "…"),
			"",
			...COMMANDS.map((c, i) => this.row(c, i === this.selected)),
			"",
			hintRow(theme, "↑↓ move · enter run · esc close", ["commands with arguments open in the editor"], width),
			rule(theme, width),
		].map((line) => truncateToWidth(line, width, "…"));
	}

	invalidate(): void {}
}
