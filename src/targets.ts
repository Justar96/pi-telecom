/**
 * targets — which files a tool call names. pi's `edit`, `write` and `read` say it in one `path`. Two
 * kinds of call do not:
 *
 * - omp's edit tool takes most edits as one text in one of several grammars, for one file or several,
 *   and its `read` takes a line range at the end of the path (`src/a.ts:50-100`).
 * - A shell command says nothing of the files it changes, and agents make most of their edits with
 *   one (`sed -i`, a Python script in a heredoc). The files it mentions are what it can be held to:
 *   the guard compares them before and after the call (`guard.ts`), so nothing here has to tell a
 *   command that writes from one that reads.
 *
 * Pure, but for the home directory.
 */
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

/** Tools that run a command or a script, and the input field that holds it. */
const SHELL_TOOLS: Readonly<Record<string, string>> = { bash: "command", powershell: "command", eval: "code" };
/** Paths a command is checked for; past it, a long script's words would each cost a look at the disk. */
const MENTIONS_CAP = 400;
const MENTION_CHARS = 512;
/** Folders a command's relative paths are read against: where it starts, and where it goes. */
const BASES_CAP = 4;
/** `sel` in omp's `read` for one range: `50`, `50-100`, `50-`, `50..60`, `50+150`. */
const RANGE = /^L?(\d+)(?:(-|\.\.|\+)L?(\d+)?)?$/i;
/** `[src/a.ts#1F0C]`: omp names a file with the tag of the read it saw. */
const TAGGED = /^\[(.+)#[0-9a-f]{4}\]$/i;
/** An omp internal address (`local://plan.md`): not a file of the project. `file://` is a path. */
const ADDRESS = /^(?!file:)[a-z][a-z0-9+.-]*:\/\//i;

const untagged = (path: string): string => TAGGED.exec(path.trim())?.[1] ?? path.trim();
const isText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/** The files an `edit` or `write` call is about to change, as written; moves name both ends. */
export function editTargets(input: unknown): string[] {
	const call = (input ?? {}) as { path?: unknown; _path?: unknown; input?: unknown; edits?: unknown };
	let named: unknown[];
	// With a text to parse, `path` is omp's guess at it, and takes a line such as `[dependencies]` for one.
	if (typeof call.input === "string") named = patchTargets(call.input);
	else {
		const edits = Array.isArray(call.edits) ? (call.edits as Array<{ rename?: unknown } | null>) : [];
		named = [call.path ?? call._path, ...edits.map((e) => e?.rename)];
	}
	return [...new Set(named.filter(isText).map(untagged))].filter((p) => !ADDRESS.test(p));
}

/** The files a patch text names, in whichever of omp's grammars its first line shows. */
function patchTargets(text: string): string[] {
	const lines = text.split(/\r?\n/);
	const head = lines.filter((l) => l.trim() !== "" && !/^(?:<<|\*\*\* Begin Patch)/.test(l.trim()))[0] ?? "";
	const collect = (...patterns: RegExp[]): string[] => lines.flatMap((l) => patterns.flatMap((p) => p.exec(l)?.[1]?.trim() ?? []));
	if (head.startsWith("@@:")) {
		return collect(/^@@:open (.+)$/).map((p) => {
			if (!p.startsWith('"')) return p;
			try {
				return String(JSON.parse(p));
			} catch {
				return p;
			}
		});
	}
	if (head.startsWith("***")) return collect(/^\*\*\* (?:Add|Update|Delete) File:(.+)$/, /^\*\*\* Move to:(.+)$/);
	if (head.startsWith("[")) return collect(/^\[(.+)#[0-9a-f]{4}\]\s*$/i, /^MV (.+)$/).map((p) => p.replace(/^(["'])(.*)\1$/, "$2"));
	if (head.startsWith("# ")) return collect(/^# +(\S.*)$/);
	return [];
}

/** One file an edit changed, with what the tool's result says of the change. */
export interface EditedFile {
	path: string;
	details: unknown;
}

/**
 * The files an `edit` or `write` changed, from its result. omp reports each file (several in
 * `perFileResults`), also when only some of them failed; pi's result is about the one `path`.
 */
export function editedFiles(input: unknown, details: unknown, isError: boolean): EditedFile[] {
	const d = (details ?? {}) as { path?: unknown; perFileResults?: unknown; diff?: unknown };
	const each = Array.isArray(d.perFileResults) ? (d.perFileResults as Array<Record<string, unknown> | null>) : isText(d.path) ? [d as Record<string, unknown>] : [];
	const files = each.flatMap((f) => (f && isText(f.path) && f.isError !== true && !f.errorText ? [{ path: f.path, details: { ...f, patch: f.patch ?? f.diff } }] : []));
	if (files.length > 0) return files;
	return isError ? [] : editTargets(input).map((path) => ({ path, details }));
}

/** What a `read` showed: the file, and which lines of it (`null`: all of them). */
export interface ReadShown {
	path: string;
	/** First and last line shown, from 1; an empty range (`[1, 0]`) when it cannot be told. */
	lines: [number, number] | null;
}

export function readShown(input: unknown, details: unknown): ReadShown | null {
	const call = (input ?? {}) as { path?: unknown; offset?: unknown; limit?: unknown };
	const d = (details ?? {}) as { readTarget?: { path?: unknown; sel?: unknown }; truncation?: { truncated?: unknown; outputLines?: unknown } };
	const target = isText(d.readTarget?.path) ? d.readTarget.path : call.path;
	if (!isText(target)) return null;
	const path = untagged(target);
	if (ADDRESS.test(path)) return null;
	const sel = isText(d.readTarget?.sel) ? d.readTarget.sel : "";
	let from = typeof call.offset === "number" && call.offset > 0 ? call.offset : 1;
	let to = typeof call.limit === "number" ? from + call.limit - 1 : Number.POSITIVE_INFINITY;
	if (sel && sel.toLowerCase() !== "raw") {
		const range = RANGE.exec(sel.replace(/^raw:|:raw$/i, ""));
		if (!range) return { path, lines: [1, 0] };
		from = Number(range[1]);
		const end = range[3] === undefined ? undefined : Number(range[3]);
		to = range[2] === undefined ? from : end === undefined ? Number.POSITIVE_INFINITY : range[2] === "+" ? from + end - 1 : end;
	}
	if (d.truncation?.truncated === true) to = Math.min(to, from + (typeof d.truncation.outputLines === "number" ? d.truncation.outputLines : 0) - 1);
	return { path, lines: from === 1 && to === Number.POSITIVE_INFINITY ? null : [from, to] };
}

/** The command or script a tool call runs; null for a tool that runs none. */
export function shellText(toolName: string, input: unknown): string | null {
	const field = Object.hasOwn(SHELL_TOOLS, toolName) ? SHELL_TOOLS[toolName] : undefined;
	const text = field === undefined ? undefined : (input as Record<string, unknown> | null)?.[field];
	return isText(text) ? text : null;
}

/** Where a command goes (`cd x`, `git -C x`) and the variables it sets, in the order written. */
const SETS = /(?:^|[\s;&|(])(?:([A-Za-z_]\w*)=|(cd|-C)\s+)("[^"\n]*"|'[^'\n]*'|[^\s;&|()<>]+)/g;
/** A quoted string on one line, or a bare word. */
const WORDS = /"([^"\n]+)"|'([^'\n]+)'|([^\s"'`()<>;|&=,]+)/g;

/**
 * The absolute paths a command mentions, whether or not they exist. Relative ones are read against
 * each folder it works in; one built from pieces at run time is missed.
 */
export function shellPaths(text: string, cwd: string): string[] {
	const vars = new Map([["HOME", homedir()], ["PWD", cwd]]);
	const expand = (word: string): string =>
		word.replace(/^~(?=\/|$)/, homedir()).replace(/\$(?:\{(\w+)\}|(\w+))/g, (whole, a?: string, b?: string) => vars.get(a ?? b ?? "") ?? whole);
	const bases = [cwd];
	for (const [, name, , value = ""] of text.matchAll(SETS)) {
		const word = expand(value.replace(/^(["'])(.*)\1$/, "$2"));
		if (name) vars.set(name, word);
		else if (!word.includes("$") && bases.length < BASES_CAP) bases.push(resolve(bases.at(-1) ?? cwd, word));
	}
	const words = new Set<string>();
	const add = (raw: string | undefined): void => {
		const word = expand((raw ?? "").trim()).replace(/[:,.]+$/, "");
		if (word.length < 2 || word.length > MENTION_CHARS || !/[./\\]/.test(word) || /[$*]|:\/\/|^-/.test(word)) return;
		words.add(word);
	};
	for (const [, double, single, bare] of text.matchAll(WORDS)) {
		add(double ?? single ?? bare);
		// A script passed as one quoted argument (`sh -c "…"`) mentions its files inside it.
		for (const inner of (double ?? single ?? "").split(/[\s"'`()<>;|&=,]+/)) add(inner);
	}
	// A long script has many dotted words (`re.sub`): those with a folder in them are paths first.
	const ranked = [...words].sort((a, b) => Number(/[/\\]/.test(b)) - Number(/[/\\]/.test(a))).slice(0, MENTIONS_CAP);
	const folders = [...new Set(bases)];
	return [...new Set(ranked.flatMap((w) => (isAbsolute(w) ? [resolve(w)] : folders.map((b) => resolve(b, w)))))];
}
