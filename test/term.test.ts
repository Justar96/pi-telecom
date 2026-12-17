/**
 * The terminal basics (`src/term.ts`), held against pi's own: a row wider than the terminal by pi-tui's
 * count ends the pi session, so telecom must never count a text narrower than pi does.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import * as piTui from "@earendil-works/pi-tui";
import { keyName, pressed, screenRows, truncateToWidth, visibleWidth, wrapText } from "../src/term.ts";

const SAMPLES = [
	"plain text", "\x1b[1mbold\x1b[22m and \x1b[38;5;12mblue\x1b[39m", "tab\there", "日本語のテキスト", "한국어 문장", "ﾊﾝｶｸ ＦＵＬＬ",
	"👩‍👩‍👧 family", "👍🏽 ok", "🇹🇭 flag", "⚠ plain, ⚠️ emoji", "✓ ✗ ● ○ ◌ ├─ └─ │ →", "สวัสดี น้ำ", "ກຳ", "हिन्दी क्षत्रिय", "e\u{301}tude", "zero\u{200b}width",
	"\x1b]8;;https://example.com\x07link\x1b]8;;\x07", "\x1b[?25l odd escape", "e\u{301}\u{302}\u{303}", "ᄒ\u{1161}\u{11ab}",
];

test("term: no code point is counted narrower than pi counts it, and text in use is counted the same", () => {
	const narrower: string[] = [];
	let wider = 0;
	for (let code = 0x20; code <= 0x3ffff; code++) {
		if (code >= 0xd800 && code <= 0xdfff) continue;
		const char = String.fromCodePoint(code);
		const ours = visibleWidth(char);
		const pis = piTui.visibleWidth(char);
		if (ours < pis) narrower.push(code.toString(16));
		// Wider is safe, and only for characters Unicode has not assigned yet.
		else if (ours > pis && !/\p{Unassigned}/u.test(char)) wider++;
	}
	assert.deepEqual(narrower, []);
	assert.equal(wider, 0);
	for (const text of SAMPLES) assert.equal(visibleWidth(text), piTui.visibleWidth(text), JSON.stringify(text));
});

test("term: wrapped and cut rows fit by pi's count, lose no text, and keep their styles", () => {
	const strip = (s: string) => s.replace(/\x1b\[[^mGKHJ]*[mGKHJ]/g, "");
	for (const text of [...SAMPLES, SAMPLES.join(" "), "averyveryverylongword/with/a/path.ts and more"]) {
		for (const width of [4, 5, 9, 20, 79]) {
			const rows = wrapText(text, width);
			for (const row of [...rows, truncateToWidth(text, width), truncateToWidth(text, width, "")]) {
				assert.ok(piTui.visibleWidth(row) <= width, `${width}: ${JSON.stringify(row)}`);
			}
			if (!text.includes("\x1b]")) assert.equal(strip(rows.join("")).replace(/\s/g, ""), strip(text).replace(/\s/g, ""));
		}
	}
	assert.deepEqual(wrapText("one two three", 7), ["one two", "three"]);
	assert.deepEqual(wrapText("a\n\nb", 7), ["a", "", "b"]);
	assert.deepEqual(wrapText("\x1b[1m\x1b[38;2;1;2;3mone two\x1b[39m\x1b[22m three", 4), ["\x1b[1m\x1b[38;2;1;2;3mone", "\x1b[1;38;2;1;2;3mtwo\x1b[39m\x1b[22m", "thre", "e"]);
	assert.equal(truncateToWidth("abcdef", 4), "abc…");
	assert.equal(truncateToWidth("abcd", 4), "abcd");
	assert.equal(truncateToWidth("日本語", 4), "日…");
});

test("term: keys are told apart in the plain and the kitty encoding, as pi tells them", () => {
	const keys: Array<[string, string]> = [
		["\t", "tab"], ["\x1b[9u", "tab"], ["\x1b[9;1:1u", "tab"], ["\x1b[D", "left"], ["\x1bOD", "left"], ["\x1b[1;1:1C", "right"], ["\x1b", "escape"],
		["\x1b[27u", "escape"], ["\r", "enter"], ["\x1b[A", "up"], ["\x1b[B", "down"], ["\x1b[5~", "pageUp"], ["\x1b[6~", "pageDown"], ["\x03", "ctrl+c"], ["\x1b[99;5u", "ctrl+c"],
	];
	for (const [data, name] of keys) {
		assert.equal(keyName(data), name, JSON.stringify(data));
		assert.ok(piTui.matchesKey(data, name as any), `pi: ${JSON.stringify(data)} is ${name}`);
	}
	assert.equal(keyName("q"), "q");
	assert.equal(keyName("\x1b[113u"), "q");
	assert.equal(keyName("\x1b[1;2D"), "shift+left");
});

test("term: a host's bindings and size are read whichever way it offers them", () => {
	// pi matches raw input.
	assert.ok(pressed({ matches: (data, action) => data === "\x1b" && action === "tui.select.cancel" }, "\x1b", "tui.select.cancel"));
	// omp's `matches` takes its own key events, never a string, and `matchesId` takes names.
	const omp = { matches: () => false, matchesId: (id: string, action: string) => id === "escape" && action === "tui.select.cancel" };
	assert.ok(pressed(omp, "\x1b", "tui.select.cancel"));
	assert.ok(!pressed(omp, "q", "tui.select.cancel"));
	assert.equal(screenRows({ requestRender() {}, terminal: { rows: 50 } }), 50);
	assert.equal(screenRows({ requestRender() {}, size: () => ({ rows: 40 }) }), 40);
	assert.equal(screenRows({ requestRender() {} }), 24);
});

test("term: nothing in src imports pi-tui, not even a type: omp refuses to load an extension that does", () => {
	const src = new URL("../src/", import.meta.url);
	for (const name of readdirSync(src)) {
		assert.doesNotMatch(readFileSync(new URL(name, src), "utf8"), /(?:from|import)\s*\(?\s*["']@[\w-]+\/pi-tui/, name);
	}
});
