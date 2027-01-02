/**
 * render — how telecom looks in the interactive transcript, and the drawing pieces the tool, the
 * widget and the `/telecom` panel share.
 *
 * The model reads each message's `content` verbatim; nothing here changes it. These renderers only
 * change what the human sees:
 *
 * - Every telecom panel (a peer's message, or this agent's own `telecom` call) has a coloured edge and
 *   a bold, coloured header, and no background: a transcript full of filled blocks is hard to read.
 * - Each agent keeps one colour on every screen (`agentColor`): the edge of its messages, and its
 *   callsign wherever it is mentioned. A subagent takes its parent's colour.
 * - Instructions written for the model (`telecom({ … })` calls, "(Reply only if …)") are dimmed,
 *   so the human reads the message itself first.
 * - What belongs to something hangs from it on a branch (`tree`): a call's results under the call,
 *   an agent's task and claims under the agent, a changed file's lines under the file. Wrapped
 *   text stays inside its branch, so the rails never break.
 * - Long bodies fold to a few screen rows until the message is expanded, the team brief folds to
 *   one, and a change notice's excerpt is coloured like pi's own diffs.
 * - What an agent wrote to another (a message, an ask, an answer, a broadcast) is Markdown, as
 *   models write it, and is shown the way pi shows an assistant's: `**bold**` bold, `code` in the
 *   code colour, bullets, headings, quotes and code blocks (`proseStyler`).
 */
import { homedir } from "node:os";
import type { ExtensionAPI, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { NATO } from "./callsign.ts";
import { expandKeyOf } from "./host.ts";
import { type Component, visibleWidth, wrapText } from "./term.ts";
import { escapeRegExp } from "./util.ts";

export const MESSAGE_TYPES = {
	message: "telecom-message",
	broadcast: "telecom-broadcast",
	ask: "telecom-ask",
	reply: "telecom-reply",
	change: "telecom-change",
	claim: "telecom-claim",
	brief: "telecom-brief",
	reminder: "telecom-reminder",
} as const;

export interface TelecomMessageDetails {
	/** The one-line form shown when the message is folded. */
	summary?: string;
	from?: string;
	fromCallsign?: string;
	tone?: "info" | "warning" | "accent";
	/** Callsigns the message names, painted in their colours (display only; the model never sees it). */
	callsigns?: string[];
}

/** The two theme calls everything here needs; the tests' fake theme and pi's real one both have them. */
export type Paint = Pick<Theme, "fg" | "bold">;

/** Plain text: for RPC and print modes, whose clients get no terminal colours. */
export const PLAIN: Paint = { fg: (_color, text) => text, bold: (text) => text };

/** A message folds to this many screen rows, its header among them, until expanded. */
const FOLD_ROWS = 9;
/** A change notice's excerpt line: deep indent, then the diff sign. */
const DIFF_LINE = /^(\s{4,})([-+])/;
/** Horizontal padding inside a panel when the host gives none (pi's own default). */
const DEFAULT_PAD = 1;
/** The left edge of every telecom panel. */
const EDGE = "▎";
/** A board's detail labels share one column of this width, so every agent's values line up. */
const LABEL_WIDTH = 8;

/** The colour of telecom's own headers, kept apart from the agents'. */
export const HEADER_COLOR: ThemeColor = "customMessageLabel";
/** How many colours the agents take turns through. */
const AGENT_PALETTE = 4;
/** Colours a callsign can take, in order of preference. Theme tokens, so a theme change recolours. */
const AGENT_COLORS: readonly ThemeColor[] = [
	"syntaxKeyword", "syntaxVariable", "syntaxString", "thinkingXhigh", "mdLink", "syntaxType", "mdCode", "syntaxFunction", "syntaxNumber", "accent",
];
/**
 * What a callsign must not look like, the most important first. Themes reuse a few colours for many
 * tokens: in one, the third agent was the colour of plain text. A theme with too few colours left
 * gives up the last group, then the one before it.
 */
const NOT_AN_AGENT: ReadonlyArray<readonly ThemeColor[]> = [["text", "muted", "dim", "customMessageText", "toolOutput", "error"], ["warning", HEADER_COLOR], ["success"]];

/** How `paint` draws `color`, to compare two; null for a token this theme does not have. */
function look(paint: Paint, color: ThemeColor): string | null {
	try {
		return paint.fg(color, "x");
	} catch {
		return null;
	}
}

/** The agents' colours in this theme: as many as `AGENT_PALETTE` that can be told apart. */
function agentPalette(paint: Paint): ThemeColor[] {
	const palette: ThemeColor[] = [];
	const taken = new Set<string>();
	for (let groups = NOT_AN_AGENT.length; groups > 0; groups--) {
		const avoid = new Set(NOT_AN_AGENT.slice(0, groups).flat().map((c) => look(paint, c)));
		for (const color of AGENT_COLORS) {
			const drawn = look(paint, color);
			if (drawn === null || avoid.has(drawn) || taken.has(drawn)) continue;
			taken.add(drawn);
			palette.push(color);
			if (palette.length === AGENT_PALETTE) return palette;
		}
	}
	return palette.length > 0 ? palette : AGENT_COLORS.slice(0, AGENT_PALETTE);
}

/**
 * An agent's colour, the same in every session: NATO callsigns take turns through the palette (so
 * alpha, bravo, charlie and delta never share one), any other name is hashed, and a subagent
 * (`alpha-2`) takes its parent's.
 */
export function agentColor(callsign: string, paint: Paint = PLAIN): ThemeColor {
	const stem = callsign.replace(/-\d+$/, "");
	const nato = (NATO as readonly string[]).indexOf(stem);
	let index = nato;
	if (index < 0) {
		index = 0;
		for (const ch of stem) index = (index * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
	}
	const palette = agentPalette(paint);
	return palette[index % palette.length] as ThemeColor;
}

/** A callsign as every telecom surface shows it: bold, in its colour. */
export function callsignText(paint: Paint, callsign: string): string {
	return paint.bold(quietCallsign(paint, callsign));
}

/** The same without the weight: in what hangs under a header, where only the header is bold. */
export function quietCallsign(paint: Paint, callsign: string): string {
	return paint.fg(agentColor(callsign, paint), callsign);
}

/** Text under a header: quieter than it, a subagent's (`dim`) quieter still, callsigns in their colours. */
export function childText(paint: Paint, text: string, callsigns: Iterable<string>, color: ThemeColor = "muted"): string {
	return paintCallsigns(paint, text, callsigns, (t) => paint.fg(color, t), quietCallsign);
}

/** Text of a header: bold, piece by piece, since colours do not nest. */
export function headText(paint: Paint, text: string, callsigns: Iterable<string> = [], color: ThemeColor = "text"): string {
	return paintCallsigns(paint, text, callsigns, (t) => paint.bold(paint.fg(color, t)));
}

/**
 * Body text in the theme's text colour. Explicit, like pi's own text: the terminal's default
 * colour may not suit the theme (a light theme in a dark terminal). Colour codes do not nest, so
 * every run of plain text is coloured on its own, never a whole line around coloured parts.
 */
export function plainText(paint: Paint, text: string): string {
	return text ? paint.fg("text", text) : "";
}

/**
 * `text` with every whole-word mention of a callsign painted in its colour and the rest passed
 * through `base` (the text colour by default). Very short callsigns are skipped: painting every
 * "a" or "ok" would be noise.
 */
export function paintCallsigns(
	paint: Paint,
	text: string,
	callsigns: Iterable<string>,
	base: (text: string) => string = (t) => plainText(paint, t),
	name: (paint: Paint, callsign: string) => string = callsignText,
): string {
	const names = [...new Set(callsigns)].filter((c) => c.length >= 3).sort((a, b) => b.length - a.length);
	if (names.length === 0) return text ? base(text) : "";
	const pattern = new RegExp(`(?<![\\w-])(${names.map(escapeRegExp).join("|")})(?![\\w-])`, "g");
	return restyle(text, pattern, (callsign) => name(paint, callsign), base);
}

/** `telecom({ … })` calls inside a sentence: model instructions, dimmed so the sentence reads first. */
const TOOL_CALL = /telecom\(\{.*?\}\)/g;

/** `text` with its `telecom({ … })` calls in `dim` and the rest through `base`. */
export function dimCalls(paint: Paint, text: string, base: (text: string) => string = (t) => plainText(paint, t)): string {
	return restyle(text, TOOL_CALL, (call) => paint.fg("dim", call), base);
}

// ------------------------------------------------------------------ what agents write to each other

/**
 * Inline Markdown: a code span, a link, or bold (which may hold code spans). Bold must open at a
 * word's start and close at a word's end, and never after `/`: claim patterns (`src/**`, `**\/x`)
 * are everywhere in telecom, and two of them in one sentence are not emphasis.
 */
const INLINE = /`([^`\n]+)`|\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)|(?<![\w/*\\])\*\*(?=[^\s*])((?:`[^`\n]+`|[^`\n])+?)(?<=[^\s*])\*\*(?![\w*/])/g;
/** A code span alone: what bold text may hold. */
const CODE_SPAN = /`([^`\n]+)`/g;
/** The lines of a fenced code block open and close with this. */
const FENCE = /^\s*(?:```|~~~)/;

/** What each Markdown colour falls back to: colours telecom's panels use everywhere else. */
const MD_FALLBACK = {
	mdCode: "accent",
	mdLink: "syntaxKeyword",
	mdCodeBlock: "toolDiffAdded",
	mdHeading: "warning",
	mdListBullet: "muted",
	mdQuote: "muted",
	mdQuoteBorder: "muted",
} as const satisfies Record<string, ThemeColor>;

/**
 * `text` in one of the theme's Markdown colours. Another host's theme, or a custom one, may not
 * define them, and a renderer that throws loses the whole message: then the colour's stand-in.
 */
function md(paint: Paint, color: keyof typeof MD_FALLBACK, text: string): string {
	try {
		return paint.fg(color, text);
	} catch {
		return paint.fg(MD_FALLBACK[color], text);
	}
}

/** One line of prose with its inline Markdown drawn and the rest through `base` (callsigns, calls). */
function inlineProse(paint: Paint, text: string, base: (text: string, bold: boolean) => string): string {
	let out = "";
	let last = 0;
	for (const match of text.matchAll(INLINE)) {
		const at = match.index ?? 0;
		if (at > last) out += base(text.slice(last, at), false);
		const [, code, label, url, strong] = match;
		if (code !== undefined) out += md(paint, "mdCode", code);
		else if (label !== undefined) out += `${md(paint, "mdLink", label)}${paint.fg("dim", ` (${url})`)}`;
		else if (strong !== undefined) out += restyle(strong, CODE_SPAN, (span) => paint.bold(md(paint, "mdCode", span.slice(1, -1))), (t) => base(t, true));
		last = at + match[0].length;
	}
	if (last < text.length) out += base(text.slice(last), false);
	return out;
}

/**
 * Styles the lines of a text one agent wrote to another, in order (it remembers whether it is
 * inside a code block): one styled line per line given, so folding counts the same lines.
 * Display only, and only for such texts: telecom's own notices are full of claim patterns and
 * diff excerpts, which are not Markdown.
 */
export function proseStyler(paint: Paint, callsigns: readonly string[]): (line: string) => string {
	const base = (text: string, bold: boolean) =>
		dimCalls(paint, text, (t) => paintCallsigns(paint, t, callsigns, (x) => (bold ? paint.bold(plainText(paint, x)) : plainText(paint, x))));
	const inline = (text: string) => inlineProse(paint, text, base);
	let fenced = false;
	return (line) => {
		if (FENCE.test(line)) {
			fenced = !fenced;
			return paint.fg("dim", line);
		}
		if (fenced) return md(paint, "mdCodeBlock", line);
		const heading = /^(\s*)#{1,6}\s+(.*)$/.exec(line);
		if (heading) return `${heading[1]}${paint.bold(md(paint, "mdHeading", (heading[2] ?? "").replace(/\*\*|`/g, "")))}`;
		const bullet = /^(\s*)[-*+] (.*)$/.exec(line);
		if (bullet) return `${bullet[1]}${md(paint, "mdListBullet", "•")} ${inline(bullet[2] ?? "")}`;
		const numbered = /^(\s*)(\d{1,3}[.)]) (.*)$/.exec(line);
		if (numbered) return `${numbered[1]}${md(paint, "mdListBullet", numbered[2] ?? "")} ${inline(numbered[3] ?? "")}`;
		const quote = /^(\s*)> ?(.*)$/.exec(line);
		if (quote) return `${quote[1]}${md(paint, "mdQuoteBorder", "│")} ${md(paint, "mdQuote", (quote[2] ?? "").replace(/\*\*|`/g, ""))}`;
		return inline(line);
	};
}

/** `text` with each match of the global `pattern` through `onMatch`, and the runs between through `base`. */
function restyle(text: string, pattern: RegExp, onMatch: (match: string) => string, base: (text: string) => string): string {
	let out = "";
	let last = 0;
	for (const match of text.matchAll(pattern)) {
		const at = match.index ?? 0;
		if (at > last) out += base(text.slice(last, at));
		out += onMatch(match[0]);
		last = at + match[0].length;
	}
	if (last < text.length) out += base(text.slice(last));
	return out;
}

/**
 * A line with something before its text that wrapped rows must not run under: `first` opens the
 * first row (a branch, a label), `rest` every row after it (a rail, blanks). Both are one width.
 */
export interface LedLine {
	first: string;
	rest: string;
	text: string;
}

/** A line of a panel: plain, or led. */
export type Line = string | LedLine;

/** `line` behind `first` (and `rest` once it wraps), in front of any lead it has already. */
function lead(first: string, rest: string, line: Line): LedLine {
	return typeof line === "string" ? { first, rest, text: line } : { first: first + line.first, rest: rest + line.rest, text: line.text };
}

/**
 * Branches under the line above them, each a block of lines: its own first, then what lies under it
 * (which may be a tree again). The rails are quiet: they show what belongs to what, and no more.
 */
export function tree(paint: Paint, branches: ReadonlyArray<readonly Line[]>): LedLine[] {
	return branches.flatMap((lines, i) => {
		const last = i === branches.length - 1;
		const rail = last ? "   " : paint.fg("dim", "│  ");
		return lines.map((line, j) => lead(j === 0 ? paint.fg("dim", last ? "└─ " : "├─ ") : rail, rail, line));
	});
}

/**
 * A line of telecom's without the mark it starts with. The marks are for the model, whose transcript
 * has no panels; on screen the panel says whose the text is, and an emoji's width differs by terminal.
 */
export function unmarked(text: string): string {
	return text.replace(/^(?:📡|⚠) /u, "");
}

/** The home folder at the start of a path, where it ends at a separator. */
const HOME = homedir();
const HOME_PREFIX = HOME.length > 3 ? new RegExp(`(?<![\\w/\\\\.-])${escapeRegExp(HOME)}(?=[/\\\\])`, "g") : null;

/** `text` with the home folder as `~`: a path's first half is the same on every line. Display only. */
export function tilde(text: string): string {
	return HOME_PREFIX ? text.replace(HOME_PREFIX, "~") : text;
}

/**
 * Text that wraps each line on its own and indents the continuation: behind the line's own lead
 * (`LedLine`), and under the text after a leading bullet ("• ", "- ", "● "), otherwise under the
 * line's own indent. pi-tui's `Text` would restart wrapped lines at column 0, which breaks trees
 * and indented lists in narrow terminals.
 */
export class HangingText implements Component {
	private readonly lines: readonly Line[];
	/** Source lines kept to one row, cut with "…" instead of wrapped: previews. */
	private readonly clipped: ReadonlySet<number>;
	private cache: { width: number; lines: string[] } | undefined;

	constructor(text: string | readonly Line[], clipped: ReadonlySet<number> = new Set()) {
		this.lines = (typeof text === "string" ? [text] : text).flatMap((line): Line[] =>
			typeof line === "string" ? line.split("\n") : line.text.split("\n").map((t, i) => ({ ...line, first: i === 0 ? line.first : line.rest, text: t })),
		);
		this.clipped = clipped;
	}

	render(width: number): string[] {
		if (this.cache?.width === width) return this.cache.lines;
		const lines: string[] = [];
		for (const [index, line] of this.lines.entries()) {
			const { first, rest, text } = typeof line === "string" ? { first: "", rest: "", text: line } : line;
			// A lead never takes more than half the row: past that, the text it leads is unreadable.
			const led = visibleWidth(first) <= width / 2;
			const room = Math.max(1, led ? width - visibleWidth(first) : width);
			const flat = text.replace(/\t/g, "   ");
			const rows = this.clipped.has(index) ? [oneRow(flat, room)] : wrapHanging(flat, room);
			for (const [i, row] of rows.entries()) lines.push(led ? (i === 0 ? first : rest) + row : row);
		}
		const bounded = lines.map((line) => (visibleWidth(line) > width ? (wrapText(line, width)[0] ?? "") : line));
		this.cache = { width, lines: bounded };
		return bounded;
	}

	invalidate(): void {
		this.cache = undefined;
	}
}

/** `line` wrapped at `width`, its continuation under its bullet's text or its own indent. */
function wrapHanging(line: string, width: number): string[] {
	const plain = line.replace(/\x1b\[[0-9;]*m/g, "");
	const hang = Math.min(/^\s*(?:[•\-*●○◌✓✗!?│] |\d{1,3}[.)] )?/.exec(plain)?.[0].length ?? 0, Math.floor(width / 2));
	const [first = "", ...rest] = wrapText(line, width);
	if (rest.length === 0) return [first];
	// Re-wrap the remainder at the narrower width so nothing overflows once indented.
	const remainder = rest.map((part) => part.trimStart()).join(" ");
	return [first, ...wrapText(remainder, Math.max(1, width - hang)).map((part) => " ".repeat(hang) + part)];
}

/**
 * At most `rows` screen rows of `child`, then how many more there are. Counted once wrapped: agents
 * write paragraphs, and one of them is a single line that fills a screen.
 */
export class Folded implements Component {
	private readonly child: Component;
	private readonly rows: number;
	private readonly more: (count: number) => string;

	constructor(child: Component, rows: number, more: (count: number) => string) {
		this.child = child;
		this.rows = rows;
		this.more = more;
	}

	render(width: number): string[] {
		const lines = this.child.render(width);
		// A fold that hides one row saves none: its own row takes the place.
		if (lines.length <= this.rows + 1) return lines;
		return [...lines.slice(0, this.rows), oneRow(this.more(lines.length - this.rows), width)];
	}

	invalidate(): void {
		this.child.invalidate?.();
	}
}

interface PanelOptions {
	/** The edge, already coloured; none for a plain block. */
	edge?: string;
	/** Columns between the edge and the text, and kept free after the text. */
	padX: number;
}

/**
 * A block with a coloured left edge, and no background: colour is for the header and the agents'
 * names. The tool's call and result are two panels (pi renders them separately) with the same edge,
 * so they read as one block. No blank rows inside: with several agents the transcript is mostly
 * telecom, and every padding row pushed the work itself off the screen.
 */
export class Panel implements Component {
	private readonly child: Component;
	private readonly opts: PanelOptions;
	private cache: { width: number; lines: string[] } | undefined;

	constructor(child: Component, opts: PanelOptions) {
		this.child = child;
		this.opts = opts;
	}

	render(width: number): string[] {
		if (this.cache?.width === width) return this.cache.lines;
		const { edge = "" } = this.opts;
		// A host that passes no padding (omp has no `outputPad`) gets pi's default, not NaN widths.
		const padX = Number.isFinite(this.opts.padX) && this.opts.padX >= 0 ? this.opts.padX : DEFAULT_PAD;
		const edgeWidth = edge ? visibleWidth(edge) : 0;
		const left = edge + " ".repeat(padX);
		const inner = Math.max(1, width - edgeWidth - padX * 2);
		const lines = this.child.render(inner).map((row) => left + row);
		this.cache = { width, lines };
		return lines;
	}

	invalidate(): void {
		this.cache = undefined;
		this.child.invalidate?.();
	}
}

/** `line` in one row of `width`: cut with "…", at a space when it has one, when it would wrap. */
export function oneRow(line: string, width: number): string {
	if (visibleWidth(line) <= width) return line;
	const head = wrapText(line, Math.max(1, width - 1))[0] ?? "";
	// Only what the text set is closed: a full reset would also end a background the host drew behind it.
	return `${head.replace(/\s+$/, "")}\x1b[22;23;24;39m…`;
}

/** `clipped`: body lines (by index) kept to one row. `foldRows`: cut to that many screen rows.
 *  `expandKey`: the key that shows the rest (`expandKeyOf`). */
export interface FoldOptions {
	clipped?: ReadonlySet<number>;
	foldRows?: number;
	expandKey?: string | undefined;
}

/**
 * The panel every telecom message and call is drawn in: a coloured edge, no background, no blank
 * rows of its own (the transcript spaces blocks already).
 */
export function telecomPanel(
	theme: Theme,
	body: string | readonly Line[],
	edgeColor: ThemeColor,
	padX: number | undefined,
	opts: FoldOptions = {},
): Panel {
	return new Panel(foldedText(theme, body, opts), {
		edge: theme.fg(edgeColor, EDGE),
		padX: padX ?? DEFAULT_PAD,
	});
}

/** A panel's text without the panel: what omp, which draws its own card, puts in it. */
export function foldedText(paint: Paint, body: string | readonly Line[], opts: FoldOptions = {}): Component {
	const text = new HangingText(body, opts.clipped);
	return opts.foldRows === undefined ? text : new Folded(text, opts.foldRows, (count) => moreLines(paint, count, opts.expandKey));
}

/** "… 14 more lines · ctrl+o to expand", the same wherever telecom folds something. `key`: what the
 *  human bound to it, when the host says (pi since 1.5). */
export function moreLines(paint: Paint, count: number, key?: string): string {
	return paint.fg("dim", `… ${count} more ${count === 1 ? "line" : "lines"} · ${key ? `${key} to expand` : "expand to read"}`);
}

// ------------------------------------------------------------------ the board, as the human sees it

/** A board line's agent: `• bravo "name" (role) [state, …] rest`. */
const PEER_LINE = /^(\s*)• (?:(joined|now working near you|carries on after \S+ left): )?([a-z0-9][a-z0-9_-]*)((?: "[^"]*")?(?: \([^)]*\))?) \[([^\]]+)\](.*)$/;
/** A detail line under an agent: `    task: …`. */
const DETAIL_LINE = /^\s+(task|waiting for|waited on by|queued for|claims|recently changed|subagents|subagent claims): (.*)$/;
/** What each detail is called in the tree's label column. */
const DETAIL_LABEL: Readonly<Record<string, string>> = {
	"waiting for": "waits on",
	"waited on by": "blocks",
	"queued for": "queued",
	"recently changed": "changed",
	subagents: "agents",
	"subagent claims": "theirs",
};
/** After an agent's state: ` on main  in worktree /x — you  id 1a2b3c4d`. */
const PEER_REST = /^(?: on (\S+))?(?: {2}in (.+?))?( — you)?(?: {2}id (\S+))?$/;
/** A lock on the board: `  @cargo — bravo; queue: delta`. */
const LOCK_LINE = /^\s+(@\S+) — (.*)$/;
/** An update's line: `• bravo is now on: the parser`. */
const NEWS_LINE = /^• ([a-z0-9][a-z0-9_-]*) (is now on: |claimed |released |queued for |is waiting for |)(.*)$/;
/** What an update's line is called in the tree. */
const NEWS_LABEL: Readonly<Record<string, string>> = { "is now on: ": "task", "claimed ": "claimed", "released ": "released", "queued for ": "queued", "is waiting for ": "waits on" };
/** An unanswered ask on the board: `  ask-… from bravo: text`. */
const ASK_LINE = /^(\s+)(ask-\S+) from (\S+): (.*)$/;

/** An agent's state as the board and the widget colour it. */
export type StateKind = "away" | "waiting" | "busy" | "idle";

const STATE_LOOK: Record<StateKind, { color: ThemeColor; dot: string }> = {
	away: { color: "warning", dot: "◌" },
	waiting: { color: "warning", dot: "●" },
	busy: { color: "success", dot: "●" },
	idle: { color: "muted", dot: "○" },
};

/** The kind of a board line's state text: `unresponsive since …`, `busy, waiting on bravo`, `idle`. */
function stateKind(state: string): StateKind {
	if (/^unresponsive/.test(state)) return "away";
	if (/waiting on/.test(state)) return "waiting";
	return state.startsWith("busy") ? "busy" : "idle";
}

/** The dot a state shows as, and `word` in its colour. */
export function stateMark(paint: Paint, kind: StateKind, word: string): { dot: string; word: string } {
	const look = STATE_LOOK[kind];
	return { dot: paint.fg(look.color, look.dot), word: paint.fg(look.color, word) };
}

/** An unanswered ask (an `ASK_LINE` match): `? bravo  the question  ask-…`. */
function styleAsk(paint: Paint, ask: RegExpExecArray): string {
	const [, , id = "", from = "", question = ""] = ask;
	return `${paint.fg("warning", "?")} ${quietCallsign(paint, from)}  ${paint.fg("muted", question)}  ${paint.fg("dim", id)}`;
}

/** `label   value`: the label in its column, and a wrapped value under the value. */
function labelled(paint: Paint, label: string, value: string, width = LABEL_WIDTH, color: ThemeColor = "dim"): LedLine {
	return { first: `${paint.fg(color, label.padEnd(width))}  `, rest: " ".repeat(Math.max(width, label.length) + 2), text: value };
}

/** An agent on the board: its line, what is known of it, and its subagents. */
interface AgentNode {
	callsign: string;
	head: string;
	/** This agent, or a subagent of its own. */
	you: boolean;
	yours: boolean;
	/** Listed under its parent: drawn quieter than it. */
	child: boolean;
	details: LedLine[];
	children: AgentNode[];
}

/** An agent's line (a `PEER_LINE` match): `● bravo  busy · main · worktree ~/x  1a2b3c4d`. */
function agentHead(paint: Paint, peer: RegExpExecArray, callsigns: readonly string[], under: boolean): Omit<AgentNode, "callsign" | "details" | "children"> {
	const [, , event, callsign = "", label = "", state = "", rest = ""] = peer;
	const yours = label.includes("(your subagent)");
	const child = under || yours;
	const mark = stateMark(paint, stateKind(state), state);
	const known = PEER_REST.exec(rest);
	const [, branch, where, self, id] = known ?? [];
	const place = known ? [branch, where].filter((t): t is string => Boolean(t)).map((t) => ` · ${t}`).join("") : rest;
	// Under its parent, "(subagent of bravo)" says nothing more.
	const role = label.replace(/ \((?:your subagent|subagent of [^)]+)\)/, "");
	const name = `${event ? paint.fg("muted", `${event}: `) : ""}${child ? quietCallsign(paint, callsign) : callsignText(paint, callsign)}${role ? paint.fg("muted", role) : ""}`;
	const word = child ? paint.fg("dim", state) : paint.bold(mark.word);
	return {
		head: `${mark.dot} ${name}${self ? paint.bold(paint.fg("accent", " (you)")) : ""}  ${word}${childText(paint, place, callsigns, child ? "dim" : "muted")}${id ? paint.fg("dim", `  id ${id}`) : ""}`,
		you: Boolean(self),
		yours,
		child,
	};
}

/** A detail of an agent, quieter than its line; what holds it or others up has its label in the warning colour. */
function detailLine(paint: Paint, label: string, value: string, callsigns: readonly string[], child: boolean): LedLine {
	const held = label === "waiting for" || label === "waited on by" || label === "queued for";
	const age = /^(.*?)( \((?:[^()]* ago|just now)\))$/.exec(value);
	const color = child ? "dim" : "muted";
	const shown = age && label === "task" ? `${childText(paint, age[1] ?? "", callsigns, color)}${paint.fg("dim", age[2] ?? "")}` : childText(paint, value, callsigns, label === "recently changed" ? "dim" : color);
	return labelled(paint, DETAIL_LABEL[label] ?? label, shown, LABEL_WIDTH, held ? "warning" : "dim");
}

/** An agent's line with what hangs from it: its details, then its subagents. */
function agentLines(paint: Paint, node: AgentNode): Line[] {
	// What is known of an agent runs down its rail; only agents branch off it, so a subagent never
	// reads as one more field.
	const rail = paint.fg("dim", "│ ");
	const below = node.details.length + node.children.length > 0;
	return [
		{ first: "", rest: below ? rail : "  ", text: node.head },
		...node.details.map((d) => lead(rail, rail, d)),
		...tree(paint, node.children.map((c) => agentLines(paint, c))),
	];
}

/**
 * The board (or a brief's body) as a tree: each agent with a state dot, its task, waits and claims
 * on branches under it, and its subagents after those; then locks and unanswered asks under their
 * headings. This agent comes first, as in the widget. An update's lines are grouped by agent. The
 * text is the model's, parsed for display: a line of no known form is shown as it is, in place.
 * A board's first line is its title; `spacious` puts a blank row between agents.
 */
export function styleBoard(
	paint: Paint,
	source: string,
	callsigns: readonly string[],
	opts: { spacious?: boolean; title?: boolean } = {},
): Line[] {
	const text = (t: string) => paintCallsigns(paint, t, callsigns);
	const quiet = (t: string) => childText(paint, t, callsigns);
	const lines = tilde(source).split("\n");
	const top: Line[] = opts.title ? [headText(paint, unmarked(lines.shift() ?? ""), callsigns, HEADER_COLOR)] : [];
	const agents: AgentNode[] = [];
	const news = new Map<string, Array<{ label: string; value: string }>>();
	/** What follows the agents: a heading with its branches, or one line of text. */
	const after: Array<{ head: string; branches: Line[][] }> = [];
	let current: AgentNode | null = null;
	/** "Locks:" or "Unanswered asks" was the last heading: the next indented lines are its branches. */
	let listing = false;
	for (const line of lines) {
		if (!line.trim()) {
			current = null;
			continue;
		}
		const peer = PEER_LINE.exec(line);
		if (peer) {
			const callsign = peer[3] ?? "";
			const parent = /\(subagent of ([^)]+)\)/.exec(peer[4] ?? "")?.[1];
			const above = parent ? findAgent(agents, parent) : undefined;
			const node: AgentNode = { callsign, ...agentHead(paint, peer, callsigns, above !== undefined), details: [], children: [] };
			(above ? above.children : agents).push(node);
			current = node;
			continue;
		}
		const detail = DETAIL_LINE.exec(line);
		if (current && detail) {
			current.details.push(detailLine(paint, detail[1] ?? "", detail[2] ?? "", callsigns, current.child));
			continue;
		}
		const ask = ASK_LINE.exec(line);
		const lock = LOCK_LINE.exec(line);
		if (listing && (ask || lock)) {
			after.at(-1)?.branches.push([ask ? styleAsk(paint, ask) : labelled(paint, lock?.[1] ?? "", quiet((lock?.[2] ?? "").replace("; queue:", " · queue:")), LABEL_WIDTH, "text")]);
			continue;
		}
		const asks = /^(Unanswered asks)(.*?):?$/.exec(line);
		listing = line === "Locks:" || asks !== null;
		if (listing) {
			const head = asks ? `${paint.bold(paint.fg("warning", asks[1] ?? ""))}${paint.fg("muted", asks[2] ?? "")}` : headText(paint, "Locks", [], HEADER_COLOR);
			after.push({ head, branches: [] });
			continue;
		}
		const update = NEWS_LINE.exec(line);
		if (update && callsigns.includes(update[1] ?? "")) {
			const list = news.get(update[1] ?? "") ?? [];
			news.set(update[1] ?? "", list);
			list.push({ label: NEWS_LABEL[update[2] ?? ""] ?? "", value: update[3] ?? "" });
			continue;
		}
		const head = /^(?:\(|… and )/.test(line) ? paint.fg("dim", line) : /^• /.test(line) ? `${paint.fg("muted", "•")} ${text(line.slice(2))}` : line.startsWith("⚠ ") ? `${paint.fg("warning", "!")} ${text(unmarked(line))}` : dimCalls(paint, line, text);
		after.push({ head, branches: [] });
	}
	// This agent first, with the subagents the board lists as its own.
	const self = agents.find((a) => a.you);
	if (self) {
		const own = agents.filter((a) => a.yours);
		self.children.push(...own);
		agents.splice(0, agents.length, self, ...agents.filter((a) => a !== self && !a.yours));
	}
	const blocks: Line[][] = [
		...agents.map((a) => agentLines(paint, a)),
		...(news.size > 0 ? [newsLines(paint, news, quiet)] : []),
		...after.map(({ head, branches }) => [head, ...branches.flat().map((line) => lead("  ", "  ", line))]),
	];
	const out: Line[] = [...top];
	for (const [i, block] of blocks.entries()) {
		// A row of space sets apart what has branches; one-line entries stay together.
		const tall = block.length > 1 || (blocks[i - 1]?.length ?? 0) > 1;
		if (opts.spacious && i > 0 && tall) out.push("");
		out.push(...block);
	}
	return out;
}

/** The agent named `callsign`, at any depth. */
function findAgent(agents: readonly AgentNode[], callsign: string): AgentNode | undefined {
	for (const agent of agents) {
		const found = agent.callsign === callsign ? agent : findAgent(agent.children, callsign);
		if (found) return found;
	}
	return undefined;
}

/** An update as a tree: a branch per agent, what changed about it in labelled lines. */
function newsLines(paint: Paint, news: ReadonlyMap<string, ReadonlyArray<{ label: string; value: string }>>, text: (t: string) => string): Line[] {
	const nameWidth = Math.max(...[...news.keys()].map((n) => n.length));
	const labelWidth = Math.max(0, ...[...news.values()].flat().map((n) => n.label.length));
	return tree(
		paint,
		[...news].map(([name, list]) =>
			list.map(({ label, value }, i) => {
				const line: Line = label ? labelled(paint, label, text(value), labelWidth) : text(value);
				const gap = " ".repeat(nameWidth - name.length + 2);
				return lead(i === 0 ? quietCallsign(paint, name) + gap : " ".repeat(nameWidth + 2), " ".repeat(nameWidth + 2), line);
			}),
		),
	);
}

/** A team log entry: `2m ago bravo (you) claimed src/**`. */
const LOG_ENTRY = /^(just now|\S+ ago) ([a-z0-9][a-z0-9_-]*)( \(you\))? (.*)$/;

/** The team log: its title, then a row per entry with the times in one column. */
export function styleLog(paint: Paint, source: string): Line[] {
	const [first = "", ...rest] = tilde(source).split("\n");
	const entries = rest.map((line) => LOG_ENTRY.exec(line));
	const names = [...new Set(entries.flatMap((m) => (m?.[2] ? [m[2]] : [])))];
	const width = Math.max(0, ...entries.map((m) => m?.[1]?.length ?? 0));
	return [
		headText(paint, unmarked(first), names, HEADER_COLOR),
		...rest.map((line, i): Line => {
			const m = entries[i];
			if (!m) return dimCalls(paint, line, (t) => paintCallsigns(paint, t, names));
			const [, when = "", who = "", you, what = ""] = m;
			return labelled(paint, when, `${quietCallsign(paint, who)}${you ? paint.fg("accent", " (you)") : ""} ${childText(paint, what, names)}`, width);
		}),
	];
}

/** Every callsign a board or brief text names, from its agent lines. */
export function boardCallsigns(text: string): string[] {
	const found = new Set<string>();
	for (const line of text.split("\n")) {
		const peer = PEER_LINE.exec(line);
		if (peer?.[3]) found.add(peer[3]);
		// Older boards and briefs still render when their session resumes.
		const you = /(?:[Yy]our (?:callsign|session number) is |You are |you are ")([a-z0-9][a-z0-9_-]*)/.exec(line);
		if (you?.[1]) found.add(you[1]);
		const ask = ASK_LINE.exec(line);
		if (ask?.[3]) found.add(ask[3]);
	}
	return [...found];
}

// ------------------------------------------------------------------ messages from peers

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n");
}

/** A line written for the model, not the human: an instruction or a telecom note in parentheses. */
function isHint(line: string): boolean {
	return /^\(.*\)\.?$/.test(line.trim()) || /^(?:Reply with|Answer each with|Re-read before|Stay out of their claimed paths)\b/.test(line.trim());
}

function toneColor(tone: TelecomMessageDetails["tone"]): ThemeColor {
	return tone === "warning" ? "warning" : tone === "accent" ? "accent" : HEADER_COLOR;
}

/** The header: `**📡 Ask from bravo** — they are blocked`, bold, without its marks. */
function styleHeader(paint: Paint, first: string, color: ThemeColor, callsigns: readonly string[]): string {
	const match = /^\*\*(.*?)\*\*(.*)$/.exec(first);
	const strong = unmarked((match ? match[1] : first.replace(/\*\*/g, "")) ?? "");
	return headText(paint, strong + (match?.[2] ?? ""), callsigns, color);
}

/** Messages whose body an agent (or its human) wrote: Markdown. The rest is telecom's own text. */
const PROSE_TYPES: ReadonlySet<string> = new Set([MESSAGE_TYPES.message, MESSAGE_TYPES.ask, MESSAGE_TYPES.reply, MESSAGE_TYPES.broadcast]);

/** Several pieces of news in one message (two waits ended, two locks handed on): each has a header of its own. */
const INNER_HEAD = /^\*\*📡 .*\*\*/u;

function styleBody(paint: Paint, customType: string, lines: readonly string[], callsigns: readonly string[]): Line[] {
	if (customType === MESSAGE_TYPES.brief) return styleBoard(paint, lines.join("\n"), callsigns);
	if (customType === MESSAGE_TYPES.change) return styleChanges(paint, lines, callsigns);
	if (PROSE_TYPES.has(customType)) {
		const prose = proseStyler(paint, callsigns);
		return lines.map((line) => (isHint(line) ? paint.fg("dim", line) : INNER_HEAD.test(line) ? styleHeader(paint, line, HEADER_COLOR, callsigns) : prose(line)));
	}
	return lines.map((line) => {
		if (isHint(line)) return paint.fg("dim", line);
		if (INNER_HEAD.test(line)) return styleHeader(paint, line, HEADER_COLOR, callsigns);
		const ask = ASK_LINE.exec(line);
		if (ask) return `  ${styleAsk(paint, ask)}`;
		return dimCalls(paint, line, (t) => paintCallsigns(paint, t, callsigns));
	});
}

/** A change notice's file line: `  • path — edited, … · why`. */
const CHANGED_FILE = /^\s*• (.+?) — (.*)$/;

/** A change notice: a branch per file, with the lines that changed under it. */
function styleChanges(paint: Paint, lines: readonly string[], callsigns: readonly string[]): Line[] {
	const files: string[][] = [];
	const after: Line[] = [];
	for (const line of lines) {
		const file = CHANGED_FILE.exec(line);
		const diff = DIFF_LINE.exec(line);
		if (file) files.push([`${plainText(paint, tilde(file[1] ?? ""))}  ${paint.fg("dim", file[2] ?? "")}`]);
		else if (diff && files.length > 0) files.at(-1)?.push(paint.fg(diff[2] === "+" ? "toolDiffAdded" : "toolDiffRemoved", line.slice((diff[1] ?? "").length)));
		else after.push(isHint(line) ? paint.fg("dim", line) : dimCalls(paint, line, (t) => paintCallsigns(paint, t, callsigns)));
	}
	return [...tree(paint, files), ...after];
}

/** A message header, as the human reads it: who it is from, to whom, and what kind. */
interface Route {
	from: string;
	/** "you", "team", or the recipients besides you. */
	to: string;
	/** `ask`, `reply`, …; none for a plain message. */
	kind?: string;
	/** Said after the kind, quieter: `about src/db`, `cc delta`. */
	note?: string;
	/** A reply: the question it answers, quoted. */
	re?: string;
	/** Said after the kind in the tone's colour: `blocked until you reply`. */
	flag?: string;
}

/**
 * The header of a peer's message, a reply or a broadcast, read as a route (`bravo → you · ask`),
 * or null for any other header (it is shown as written). Display only: the model reads the
 * content as sent, and an older or newer peer's wording that does not match falls back to it.
 */
export function routeOf(first: string): Route | null {
	const head = /^\*\*📡 (.*?)\*\*(.*)$/.exec(first.trim());
	if (!head) return null;
	const [, strong = "", after = ""] = head;
	const human = (t: string) => / \(from their human\)/.test(t);
	const who = (t: string) => `${t.replace(/ \(from their human\).*$/, "")}${human(t) ? "'s human" : ""}`;
	// "— also to b", "— also to b; cc: c", "— cc: c", and on a copy "— to b; cc: you, c".
	let m = /^Message from (\S+(?: \(from their human\))?)(?: — (also to|to) ([^;]+?))?(?:(?:; | — )cc: (.+))?$/.exec(strong);
	if (m) {
		const [, sender = "", rel, list, cc] = m;
		const to = rel === "to" ? (list ?? "") : list ? `you, ${list}` : "you";
		return { from: who(sender), to, ...(cc ? { note: `cc ${cc}` } : {}) };
	}
	m = /^Ask from (\S+(?: \(from their human\))?)$/.exec(strong);
	if (m) return { from: who(m[1] ?? ""), to: "you", kind: "ask", ...(/blocked until you reply/.test(after) ? { flag: "they wait" } : {}) };
	// "Late reply" is only in transcripts from telecom 0.8, whose asks blocked.
	m = /^(Late reply|Reply) from (\S+(?: \(from their human\))?)$/.exec(strong);
	if (m) {
		const about = /^ to your ask (".*")$/.exec(after);
		return { from: who(m[2] ?? ""), to: "you", kind: m[1] === "Late reply" ? "late reply" : "reply", ...(about?.[1] ? { re: about[1] } : {}) };
	}
	m = /^Broadcast from (\S+(?: \(from their human\))?)(?: — about (.+))?$/.exec(strong);
	if (m) return { from: who(m[1] ?? ""), to: "team", ...(m[2] ? { note: `about ${m[2]}` } : {}) };
	return null;
}

function styleRoute(paint: Paint, route: Route, color: ThemeColor, callsigns: readonly string[]): string {
	const muted = (t: string) => headText(paint, t, callsigns, "muted");
	const from = /^[a-z0-9][a-z0-9_-]*/.exec(route.from)?.[0] ?? route.from;
	let out = `${callsignText(paint, from)}${muted(`${route.from.slice(from.length)} → ${route.to}`)}`;
	if (route.kind) out += `${muted(" · ")}${headText(paint, route.kind, [], color)}`;
	if (route.flag) out += `${muted(" · ")}${headText(paint, route.flag, [], color)}`;
	if (route.note) out += muted(` · ${route.note}`);
	// The question is not this message's: said, but not in the header's weight.
	if (route.re) out += childText(paint, ` · re ${route.re}`, callsigns);
	return out;
}

/** A brief's first line, shortened: `team` (the first brief) or `team update`. */
function briefTitle(paint: Paint, first: string): string | null {
	if (/^📡 Telecom — team update\b/.test(first)) return paint.bold(paint.fg(HEADER_COLOR, "team update"));
	if (/^📡 Telecom — /.test(first)) return paint.bold(paint.fg(HEADER_COLOR, "team"));
	return null;
}

/** `teammates`: callsigns to colour wherever a message mentions them. */
export function registerRenderers(pi: ExtensionAPI, teammates: () => readonly string[] = () => []): void {
	for (const customType of Object.values(MESSAGE_TYPES)) {
		pi.registerMessageRenderer<TelecomMessageDetails>(customType, (message, options, theme) => {
			// omp passes no `outputPad`: the panel then takes pi's default.
			const { expanded } = options;
			const outputPad = (options as { outputPad?: number }).outputPad;
			const details = message.details ?? {};
			const raw = textOf(message.content).trim();
			const [first = "", ...rest] = raw.split("\n");
			const callsigns = [
				...(details.fromCallsign ? [details.fromCallsign] : []),
				...(details.callsigns ?? []),
				...teammates(),
				// Briefs from older runtimes carry no callsigns: find them in the text.
				...(customType === MESSAGE_TYPES.brief && !details.callsigns ? boardCallsigns(raw) : []),
			];
			const tone = toneColor(details.tone);
			// The edge takes the sender's colour, so one agent's messages read as one thread; news
			// with no single sender (a brief, an expiry) takes the tone's.
			const edge = details.fromCallsign ? agentColor(details.fromCallsign, theme) : details.tone ? tone : "borderMuted";
			// A folded brief is one row: what changed, after its title.
			if (customType === MESSAGE_TYPES.brief && !expanded) {
				const title = briefTitle(theme, first) ?? styleHeader(theme, first, tone, callsigns);
				const summary = details.summary ? `${theme.fg("muted", " · ")}${paintCallsigns(theme, details.summary, callsigns, (t) => theme.fg("muted", t))}` : "";
				return telecomPanel(theme, `${title}${summary}`, edge, outputPad, { clipped: new Set([0]) });
			}
			const route = routeOf(first);
			const header: Line[] = [
				route
					? styleRoute(theme, route, tone, callsigns)
					: customType === MESSAGE_TYPES.brief
						? (briefTitle(theme, first) ?? styleHeader(theme, first, tone, callsigns))
						: styleHeader(theme, first, tone, callsigns),
			];
			let lines = rest.join("\n").replace(/^\n+/, "").replace(/\n+$/, "").split("\n");
			// Folded, the lines written for the model (how to reply, notes in parentheses) are left
			// out, and blank rows close up: the human reads the message itself.
			if (!expanded) lines = lines.filter((l) => !isHint(l)).filter((l, i, all) => l.trim() !== "" || (i > 0 && all[i - 1]?.trim() !== ""));
			while (lines.length > 0 && lines.at(-1)?.trim() === "") lines.pop();
			const body = lines.some((l) => l.trim()) ? styleBody(theme, customType, lines, callsigns) : [];
			return telecomPanel(theme, [...header, ...body], edge, outputPad, {
				// A reply's header quotes the question: one row of it is enough to know which.
				...(route?.re && !expanded ? { clipped: new Set([0]) } : {}),
				...(expanded ? {} : { foldRows: FOLD_ROWS, expandKey: expandKeyOf(options) }),
			});
		});
	}
}
