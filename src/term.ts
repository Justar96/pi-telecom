/**
 * term — the terminal basics telecom draws with: how wide text is, wrapping and cutting it, which
 * key was pressed, and the little it needs from a host's UI.
 *
 * These come from `@earendil-works/pi-tui` on pi, but omp (since 19.7) refuses to load an extension
 * that imports that package, a type included. Both hosts draw any object with `render(width)`, so
 * nothing else of the package is needed.
 *
 * pi ends the session when a row is wider than the terminal by ITS count, so `visibleWidth` must never
 * say less than pi-tui's does: `test/term.test.ts` compares the two over every code point. Pure.
 */

/** What both hosts draw: rows at a width. */
export interface Component {
	render(width: number): string[];
	handleInput?(data: string): void;
	invalidate(): void;
}

/** The host's side of a panel or widget: pi passes its `TUI`, omp an object with `size()`. */
export interface UiHost {
	requestRender(): void;
	terminal?: { rows: number };
	size?(): { rows: number };
}

/** Rows assumed when a host tells no size. */
const DEFAULT_ROWS = 24;

export function screenRows(ui: UiHost): number {
	return ui.terminal?.rows ?? ui.size?.().rows ?? DEFAULT_ROWS;
}

// ------------------------------------------------------------------ width

/** Escape sequences as pi-tui delimits them: what it counts as text must count here too. */
const ANSI = /\x1b\[[^mGKHJ]*[mGKHJ]|\x1b[\]_](?:(?!\x1b\\)[^\x07])*(?:\x07|\x1b\\)/;
const ANSI_ALL = new RegExp(ANSI, "g");
const SIMPLE = /^[\x20-\x7e]*$/;
/** Two columns each, besides emoji: CJK, Hangul, fullwidth forms, and the old scripts beside them. */
const WIDE =
	/[\u{1100}-\u{115f}\u{2329}\u{232a}\u{2630}-\u{2637}\u{268a}-\u{268f}\u{2e80}-\u{303e}\u{3041}-\u{3247}\u{3250}-\u{a4c6}\u{a960}-\u{a97c}\u{ac00}-\u{d7a3}\u{f900}-\u{faff}\u{fe10}-\u{fe19}\u{fe30}-\u{fe6b}\u{ff01}-\u{ff60}\u{ffe0}-\u{ffe6}\u{16fe0}-\u{1b2fb}\u{1d300}-\u{1d376}\u{1f200}-\u{1f265}\u{20000}-\u{3fffd}\p{Emoji_Presentation}]/u;
/** An emoji newer than this runtime's Unicode tables: wide, to be on the safe side. */
const UNKNOWN_EMOJI = /(?=[\u{1f300}-\u{1faff}])\p{Unassigned}/u;
// Made from strings: the `v` flag is newer than the language version the sources are checked as.
const EMOJI = new RegExp("^\\p{RGI_Emoji}$", "v");
const INVISIBLE = /^[\p{Default_Ignorable_Code_Point}\p{Control}\p{Format}\p{Mark}\p{Surrogate}]$/u;
const INVISIBLE_CLUSTER = /^[\p{Default_Ignorable_Code_Point}\p{Control}\p{Mark}\p{Surrogate}]+$/u;
const MARK = /^\p{Mark}$/u;
/** Marks terminals give a column of their own. */
const SPACING_MARK = new RegExp(
	"^[[\\p{Spacing_Mark}--[\\u{1734}\\u{302e}\\u{302f}]]\\u{65f}\\u{f7f}\\u{102b}\\u{102c}\\u{1031}\\u{1033}-\\u{1035}\\u{1038}\\u{103a}-\\u{103e}]$",
	"v",
);
/** The Thai and Lao vowel AM, drawn beside its consonant. */
const VOWEL_AM = /^[\u{e33}\u{eb3}]$/u;
const HALF_OR_FULL_WIDTH = /^[\u{ff00}-\u{ffef}]$/u;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const charWidth = (char: string): number => (WIDE.test(char) || UNKNOWN_EMOJI.test(char) ? 2 : 1);

/** Columns of one grapheme: what a reader sees as one character, however many code points it is. */
function graphemeWidth(cluster: string): number {
	if (cluster === "\t") return 3;
	if (cluster.length === 1 && SIMPLE.test(cluster)) return 1;
	const chars = [...cluster];
	if (chars.every((c) => SPACING_MARK.test(c))) return chars.length;
	if (INVISIBLE_CLUSTER.test(cluster)) return 0;
	if (EMOJI.test(cluster)) return 2;
	const start = chars.findIndex((c) => !INVISIBLE.test(c));
	const base = chars[start];
	if (base === undefined) return 0;
	// Half of a flag, as while one is being typed: terminals draw it as an emoji.
	let width = /\p{Regional_Indicator}/u.test(base) ? 2 : charWidth(base);
	// What follows joins its base, except where terminals give it columns: spacing marks, a letter
	// after a mark (Indic conjuncts), half- and fullwidth forms, and the vowel AM.
	let afterMark = false;
	for (const char of chars.slice(start + 1)) {
		if (SPACING_MARK.test(char)) width++;
		else if (MARK.test(char)) {
			afterMark = true;
			continue;
		} else if (INVISIBLE.test(char)) continue;
		else if (afterMark || HALF_OR_FULL_WIDTH.test(char)) width += charWidth(char);
		else if (VOWEL_AM.test(char)) width++;
		afterMark = false;
	}
	return width;
}

/** Columns `text` takes, escape sequences aside. */
export function visibleWidth(text: string): number {
	const shown = text.includes("\x1b") ? text.replace(ANSI_ALL, "") : text;
	if (SIMPLE.test(shown)) return shown.length;
	let width = 0;
	for (const { segment } of graphemes.segment(shown)) width += graphemeWidth(segment);
	return width;
}

// ------------------------------------------------------------------ cutting and wrapping

/** `text` as escape sequences and graphemes, in order, each with its columns. */
function* pieces(text: string): Generator<{ text: string; width: number; ansi: boolean }> {
	let rest = text;
	while (rest) {
		const ansi = ANSI.exec(rest);
		const plain = ansi ? rest.slice(0, ansi.index) : rest;
		for (const { segment } of graphemes.segment(plain)) yield { text: segment, width: graphemeWidth(segment), ansi: false };
		if (!ansi) return;
		yield { text: ansi[0], width: 0, ansi: true };
		rest = rest.slice(ansi.index + ansi[0].length);
	}
}

/** `text` in at most `width` columns; when it is cut, it ends with `ellipsis` and without its styles. */
export function truncateToWidth(text: string, width: number, ellipsis = "…"): string {
	if (width <= 0) return "";
	if (visibleWidth(text) <= width) return text;
	const room = width - visibleWidth(ellipsis);
	let out = "";
	let used = 0;
	for (const piece of pieces(text)) {
		if (used + piece.width > room) break;
		out += piece.text;
		used += piece.width;
	}
	return `${out}${text.includes("\x1b") ? "\x1b[0m" : ""}${room >= 0 ? ellipsis : ""}`;
}

/** What an SGR parameter styles, so that a later one replaces it, and whether it ends that style. */
function styleKind(code: number): { kind: string; ends: boolean } | null {
	if ((code >= 30 && code <= 38) || (code >= 90 && code <= 97)) return { kind: "fg", ends: false };
	if ((code >= 40 && code <= 48) || (code >= 100 && code <= 107)) return { kind: "bg", ends: false };
	const on: Record<number, string> = { 1: "bold", 2: "dim", 3: "italic", 4: "underline", 7: "inverse", 9: "strike" };
	const off: Record<number, string> = { 22: "bold", 23: "italic", 24: "underline", 27: "inverse", 29: "strike", 39: "fg", 49: "bg" };
	const kind = on[code] ?? off[code];
	return kind ? { kind, ends: code in off } : null;
}

/** The styles in force at a point of a text, to start the next row with. */
class Styles {
	private readonly active = new Map<string, string>();

	read(sequence: string): void {
		const params = /^\x1b\[([\d;:]*)m$/.exec(sequence)?.[1];
		if (params === undefined) return;
		const codes = params.split(";");
		for (let i = 0; i < codes.length; i++) {
			const code = Number.parseInt(codes[i] || "0", 10);
			if (code === 0) this.active.clear();
			const style = styleKind(code);
			if (!style) continue;
			// "38;5;n" and "38;2;r;g;b": the colour is in the parameters that follow.
			const extra = code === 38 || code === 48 ? (codes[i + 1] === "5" ? 2 : codes[i + 1] === "2" ? 4 : 0) : 0;
			if (style.ends) {
				this.active.delete(style.kind);
				// 22 ends bold and dim both.
				if (code === 22) this.active.delete("dim");
			} else this.active.set(style.kind, codes.slice(i, i + 1 + extra).join(";"));
			i += extra;
		}
	}

	toString(): string {
		return this.active.size > 0 ? `\x1b[${[...this.active.values()].join(";")}m` : "";
	}
}

/** Where a row may break: at spaces, and around each CJK character, as those are written without. */
const CJK = "\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}\\p{scx=Hangul}\\p{scx=Bopomofo}";
const TOKENS = new RegExp(`\\s+|[${CJK}]|[^\\s${CJK}]+`, "gu");

/**
 * `text` in rows of at most `width` columns, broken at spaces; a word longer than a row is cut. Each
 * row starts with the styles in force there, and ends with them open: a background drawn behind the
 * rows must not be ended by one of them.
 */
export function wrapText(text: string, width: number): string[] {
	const styles = new Styles();
	const rows: string[] = [];
	for (const line of text.split(/\r\n|\r|\n/)) {
		let row = styles.toString();
		let used = 0;
		const flush = () => {
			rows.push(row.trimEnd());
			row = styles.toString();
			used = 0;
		};
		for (const [token] of line.matchAll(TOKENS)) {
			if (used + visibleWidth(token) > width) {
				if (used > 0) flush();
				// Space at a break is dropped, not carried to the next row.
				if (!token.trim()) continue;
			}
			for (const piece of pieces(token)) {
				if (piece.ansi) styles.read(piece.text);
				else if (used > 0 && used + piece.width > width) flush();
				row += piece.text;
				used += piece.width;
			}
		}
		rows.push(row.trimEnd());
	}
	return rows;
}

// ------------------------------------------------------------------ keys

/** A host's key bindings. omp's `matches` takes its own key events; it answers key names by `matchesId`. */
export interface Keybindings {
	matches(data: string, action: string): boolean;
	matchesId?(id: string, action: string): boolean;
}

const KEY_BYTES: Record<string, string> = { "\t": "tab", "\r": "enter", "\n": "enter", "\x1b": "escape", "\x7f": "backspace", " ": "space" };
const KEY_CODES: Record<number, string> = { 9: "tab", 13: "enter", 27: "escape", 32: "space", 127: "backspace", 57414: "enter" };
const KEY_LETTERS: Record<string, string> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end" };
const KEY_NUMBERS: Record<string, string> = { 5: "pageUp", 6: "pageDown" };

/** `name` with the modifiers of the terminal protocols' bits, in omp's order; lock keys are left out. */
function withModifiers(name: string, modifiers: string | undefined): string {
	const bits = Math.max(0, Number(modifiers || 1) - 1);
	return `${bits & 4 ? "ctrl+" : ""}${bits & 2 ? "alt+" : ""}${bits & 1 ? "shift+" : ""}${bits & 8 ? "super+" : ""}${name}`;
}

/** The key behind raw terminal input (`"tab"`, `"ctrl+c"`, `"q"`), in the plain or the kitty encoding. */
export function keyName(data: string): string {
	const named = KEY_BYTES[data];
	if (named) return named;
	const coded = /^\x1b\[(\d+)(?::\d*)*(?:;(\d*)(?::\d+)?)?(?:;[\d:]*)?u$/.exec(data);
	if (coded) {
		const code = Number(coded[1]);
		return withModifiers(KEY_CODES[code] ?? String.fromCodePoint(Math.min(code, 0x10ffff)), coded[2]);
	}
	const letter = /^\x1b(?:O|\[(?:1;(\d+)(?::\d+)?)?)([A-DHF])$/.exec(data);
	if (letter) return withModifiers(KEY_LETTERS[letter[2] ?? ""] ?? data, letter[1]);
	const number = /^\x1b\[([56])(?:;(\d+)(?::\d+)?)?~$/.exec(data);
	if (number) return withModifiers(KEY_NUMBERS[number[1] ?? ""] ?? data, number[2]);
	if (/^[\x01-\x1a]$/.test(data)) return `ctrl+${String.fromCharCode(data.charCodeAt(0) + 96)}`;
	return data;
}

/** Is `data` a key the human bound to `action`? */
export function pressed(keys: Keybindings, data: string, action: string): boolean {
	return typeof keys.matchesId === "function" ? keys.matchesId(keyName(data), action) : keys.matches(data, action);
}
