#!/usr/bin/env node
/**
 * audit-sessions — what telecom did in real pi and oh-my-pi sessions on this machine, counted.
 *
 * A change to how telecom behaves should rest on what agents did, not on a handful of
 * transcripts read by eye: several changes proposed that way were wrong once every session was
 * counted. This reads the session files (read-only, no model calls) and prints the measures
 * telecom's rules were decided on, so a claim in a changelog entry or a comment can be checked
 * again, and a new one tested before it is made.
 *
 *   npm run audit                       every session under ~/.pi/agent and ~/.omp/agent
 *   npm run audit -- sols_market        only sessions whose folder name contains this
 *   npm run audit -- --since 2026-12-17 --until 2026-12-24
 *                                       only what happened from the 17th up to, not on, the 24th
 *   PI_CODING_AGENT_DIR=<dir> npm run audit
 *
 * A day starts at 00:00 UTC, the zone session files are written in. What came before the period
 * still tells a run's state (a lock queued for, a wait declared), and what came after it how
 * something in it ended; neither is counted itself.
 *
 * The numbers describe one machine's sessions: they belong in a pull request or a release note,
 * never in the README. Exit 0 = a report, 2 = no session with a telecom call was found, or the
 * arguments were not understood.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, posix } from "node:path";

const USAGE = `usage: npm run audit -- [folder] [--since <when>] [--until <when>]
  folder    only sessions whose folder name contains this
  --since   count from here on: YYYY-MM-DD (00:00 UTC) or an ISO time, 2026-12-17T09:30:00Z
  --until   count up to here, the moment itself left out: the same forms`;

/** A day or an ISO time as milliseconds, or null. One written without a zone is UTC, as a day is. */
function timeOf(text) {
	const m = /^(\d{4}-\d\d-\d\d)(T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(Z|[+-]\d\d:?\d\d)?)?$/i.exec(text ?? "");
	if (!m) return null;
	const day = new Date(`${m[1]}T00:00:00Z`);
	// 30 February reads as 2 March.
	if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== m[1]) return null;
	const time = Date.parse(m[2] && !m[3] ? `${text}Z` : text);
	return Number.isNaN(time) ? null : time;
}

/** The command line, or null when it is not understood. */
function optionsOf(argv) {
	const out = { folder: undefined, since: null, until: null };
	for (let i = 0; i < argv.length; i++) {
		const flag = /^(--since|--until)(?:=(.*))?$/.exec(argv[i]);
		if (flag) {
			const time = timeOf(flag[2] ?? argv[++i]);
			if (time === null) return null;
			out[flag[1].slice(2)] = time;
		} else if (argv[i].startsWith("--") || out.folder !== undefined) return null;
		else out.folder = argv[i];
	}
	return out.since !== null && out.until !== null && out.since >= out.until ? null : out;
}

const options = optionsOf(process.argv.slice(2));
if (!options) {
	console.error(USAGE);
	process.exit(2);
}
const { folder: only, since, until } = options;

const HOSTS = process.env.PI_CODING_AGENT_DIR
	? [{ name: "PI_CODING_AGENT_DIR", root: join(process.env.PI_CODING_AGENT_DIR, "sessions"), nested: false }]
	: [
			{ name: "pi", root: join(homedir(), ".pi", "agent", "sessions"), nested: false },
			// oh-my-pi keeps a session's subagents in a folder beside its file.
			{ name: "oh-my-pi", root: join(homedir(), ".omp", "agent", "sessions"), nested: true },
		];

/** A session file's entries, skipping lines that are not JSON; none when it never names telecom. */
function entriesOf(file) {
	const out = [];
	// Read line by line from the bytes: one file can be longer than the longest string.
	const bytes = readFileSync(file);
	if (!bytes.includes("telecom")) return out;
	for (let from = 0; from < bytes.length; ) {
		const newline = bytes.indexOf(10, from);
		const end = newline === -1 ? bytes.length : newline;
		if (end > from) {
			try {
				out.push(JSON.parse(bytes.toString("utf8", from, end)));
			} catch {
				/* a torn line */
			}
		}
		from = end + 1;
	}
	return out;
}

/** What `dir` holds; nothing when it is missing or not a folder. */
function listed(dir) {
	try {
		return readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
}

function sessionFiles() {
	const files = [];
	for (const host of HOSTS) {
		const collect = (dir, nested) => {
			for (const item of listed(dir)) {
				if (item.name.endsWith(".jsonl")) files.push({ host, file: join(dir, item.name) });
				else if (nested && item.isDirectory()) collect(join(dir, item.name), false);
			}
		};
		for (const folder of listed(host.root)) if (!only || folder.name.includes(only)) collect(join(host.root, folder.name), host.nested);
	}
	return files;
}

const textOf = (message) => (message?.content ?? []).map((p) => p.text ?? "").join("\n");
const at = (entry) => Date.parse(entry.timestamp);
/** Is this entry in the period asked for? An entry without a time is, when no period was given. */
const inPeriod = (entry) => (since === null || at(entry) >= since) && (until === null || at(entry) < until);
/**
 * A tool call's arguments as telecom read them. A model sometimes writes `paths` as one string, which
 * the host makes a list of one before telecom runs; the session file keeps what the model wrote.
 */
function argsOf(part) {
	const args = part.arguments ?? {};
	return typeof args.paths === "string" ? { ...args, paths: [args.paths] } : args;
}
const isLock = (p) => String(p).trim().startsWith("@");
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
/** The 90th percentile: the smallest value at least nine in ten are not above. */
const p90 = (list) => [...list].sort((a, b) => a - b)[Math.ceil(list.length * 0.9) - 1];
const pct = (n, of) => (of ? `${Math.round((100 * n) / of)}%` : "–");
/** A stretch of time: "42 s", "12 min", "3.5 h". */
function span(ms) {
	if (ms < 60_000) return `${Math.round(ms / 1_000)} s`;
	return ms < 7_200_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`;
}

/** The tool calls an agent made after entry `i`, up to its human's next prompt: at most `max`. */
function callsAfter(entries, i, max, withinMs = Number.POSITIVE_INFINITY) {
	const calls = [];
	for (let j = i + 1; j < entries.length && calls.length < max; j++) {
		const message = entries[j].message;
		if (!message) continue;
		if (message.role === "user" || at(entries[j]) - at(entries[i]) > withinMs) break;
		if (message.role !== "assistant") continue;
		for (const part of message.content ?? []) if (part.type === "toolCall") calls.push({ name: part.name, args: argsOf(part), dt: at(entries[j]) - at(entries[i]) });
	}
	return calls;
}

const telecom = (calls, action) => calls.filter((c) => c.name === "telecom" && (!action || c.args.action === action));

// ---------------------------------------------------------------- code mode

/**
 * Tools whose script calls telecom as `tools.telecom({ … })`: those calls are neither `telecom` tool
 * calls nor results, so the measures read from those miss them. Where a measure needs only a call's
 * arguments, they are read from the script as written (never run); its result is mixed into the
 * script's other output, so no outcome is read. A call in a loop counts once.
 */
const CODE_MODE = new Set(["codemode"]);
/** A value a script computes (a variable, a call, a template with `${}`): read as unknown. */
const UNKNOWN = Symbol("unknown");
const SPACE = /(?:\s|\/\/[^\n]*|\/\*[^]*?\*\/)*/y;
const IDENT = /[A-Za-z_$][\w$]*/y;
const NUMBER = /-?(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
const WORD = /(?:true|false|null|undefined)(?![\w$])/y;
const WORDS = { true: true, false: false, null: null, undefined };
const ESCAPES = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0" };

/** The JavaScript literal at `src[from]`, with UNKNOWN for each part the script computes. */
function literalAt(src, from) {
	let i = from;
	const skip = () => {
		SPACE.lastIndex = i;
		SPACE.exec(src);
		i = SPACE.lastIndex;
	};
	const take = (re) => {
		re.lastIndex = i;
		const m = re.exec(src);
		if (m) i = re.lastIndex;
		return m?.[0];
	};
	/** Past an expression, up to the `,` or closing bracket that ends it. */
	const skipExpression = () => {
		let depth = 0;
		while (i < src.length) {
			const c = src[i];
			if (c === '"' || c === "'" || c === "`") {
				string();
				continue;
			}
			if ("([{".includes(c)) depth++;
			else if (")]}".includes(c)) {
				if (depth === 0) return;
				depth--;
			} else if (c === "," && depth === 0) return;
			i++;
		}
	};
	const string = () => {
		const quote = src[i++];
		let out = "";
		let computed = false;
		while (i < src.length && src[i] !== quote) {
			const c = src[i++];
			if (c === "\\") {
				const e = src[i++] ?? "";
				const hex = e === "u" ? /^(?:\{([\da-fA-F]{1,6})\}|([\da-fA-F]{4}))/.exec(src.slice(i, i + 8)) : null;
				if (hex) {
					out += String.fromCodePoint(Number.parseInt(hex[1] ?? hex[2], 16));
					i += hex[0].length;
				} else if (e !== "\n") out += ESCAPES[e] ?? e;
				continue;
			}
			if (quote === "`" && c === "$" && src[i] === "{") {
				computed = true;
				i++;
				skipExpression();
				i++;
				continue;
			}
			out += c;
		}
		i++;
		return computed ? UNKNOWN : out;
	};
	/** A literal followed by more of an expression (`"a" + b`) is computed. */
	const ended = (value) => {
		skip();
		if (i >= src.length || ",)]}".includes(src[i])) return value;
		skipExpression();
		return UNKNOWN;
	};
	const value = (depth) => {
		skip();
		const c = src[i];
		if (c === "{" && depth < 8) {
			i++;
			const out = {};
			for (;;) {
				skip();
				const start = i;
				if (i >= src.length) return UNKNOWN;
				if (src[i] === "}") {
					i++;
					return ended(out);
				}
				if (src.startsWith("...", i)) {
					i += 3;
					skipExpression();
				} else {
					const key = src[i] === '"' || src[i] === "'" ? string() : take(IDENT);
					skip();
					if (typeof key !== "string") skipExpression();
					else if (src[i] === ":") {
						i++;
						out[key] = value(depth + 1);
					} else if (src[i] === "," || src[i] === "}") out[key] = UNKNOWN;
					else skipExpression();
				}
				skip();
				if (src[i] === ",") i++;
				else if (src[i] !== "}" || i === start) return UNKNOWN;
			}
		}
		if (c === "[" && depth < 8) {
			i++;
			const out = [];
			for (;;) {
				skip();
				const start = i;
				if (i >= src.length) return UNKNOWN;
				if (src[i] === "]") {
					i++;
					return ended(out);
				}
				if (src.startsWith("...", i)) {
					i += 3;
					skipExpression();
					out.push(UNKNOWN);
				} else out.push(value(depth + 1));
				skip();
				if (src[i] === ",") i++;
				else if (src[i] !== "]" || i === start) return UNKNOWN;
			}
		}
		if (c === '"' || c === "'" || c === "`") return ended(string());
		const word = take(WORD);
		if (word !== undefined) return ended(WORDS[word]);
		const number = take(NUMBER);
		if (number !== undefined) return ended(Number(number.replaceAll("_", "")));
		skipExpression();
		return UNKNOWN;
	};
	return value(0);
}

/** The calls a code-mode script makes to the tools `names` matches: each one's arguments as
 *  written, or null when they are not an object literal. */
function scriptToolCalls(part, names) {
	if (!CODE_MODE.has(part.name)) return [];
	const out = [];
	for (const code of Object.values(part.arguments ?? {})) {
		if (typeof code !== "string") continue;
		for (const m of code.matchAll(/\btools\s*\.\s*(\w+)\s*\(/g)) {
			if (!names.test(m[1])) continue;
			const args = literalAt(code, m.index + m[0].length);
			out.push({ name: m[1], args: args && typeof args === "object" && !Array.isArray(args) ? args : null });
		}
	}
	return out;
}

/** The telecom calls a code-mode script makes: each one's arguments as written, or null when they
 *  are not an object literal with a written-out action. */
const scriptCalls = (part) => scriptToolCalls(part, /^telecom$/).map(({ args }) => (typeof args?.action === "string" ? args : null));

/** A tool call as work: telecom (a `telecom` call, or a script that calls only telecom), or other. */
function callKind(part) {
	if (part.name === "telecom") return "telecom";
	if (!CODE_MODE.has(part.name)) return "other";
	const used = new Set();
	for (const code of Object.values(part.arguments ?? {})) {
		if (typeof code === "string") for (const m of code.matchAll(/\btools\s*\.\s*(\w+)\s*\(/g)) used.add(m[1]);
	}
	return used.size > 0 && [...used].every((t) => t === "telecom") ? "telecom" : "other";
}

/** The arguments of every telecom call in a tool call: its own, or those its script writes out. */
const telecomArgs = (part) => (part.name === "telecom" ? [argsOf(part)] : scriptCalls(part).filter(Boolean));

// ---------------------------------------------------------------- runs

/** How long after a wake-up the run it started must have replied, to count as that run. */
const RUN_START_MS = 10 * 60_000;

/** Was the agent between runs when entry `i` arrived: its last message ended a run? */
function idleAt(entries, i) {
	for (let j = i - 1; j >= 0; j--) {
		const role = entries[j].message?.role;
		if (role === "user" || role === "toolResult") return false;
		if (role === "assistant") return entries[j].message.stopReason !== "toolUse";
	}
	return true;
}

/**
 * The run that began after entry `i` (its first reply within `RUN_START_MS`, before any human
 * prompt): its tool calls until it ended, and whether other telecom messages that can start a run
 * came in the same idle gap (then the run answers them as well). Null when no run began.
 */
function runAfter(entries, i) {
	const calls = [];
	let started = false;
	let company = false;
	for (let j = i - 1; j >= 0 && !entries[j].message; j--) if (WAKERS.has(entries[j].customType)) company = true;
	for (let j = i + 1; j < entries.length; j++) {
		const entry = entries[j];
		if (!started && WAKERS.has(entry.customType)) company = true;
		const message = entry.message;
		if (!message || message.role === "toolResult") continue;
		if (message.role !== "assistant") break;
		if (!started && at(entry) - at(entries[i]) > RUN_START_MS) break;
		started = true;
		for (const part of message.content ?? []) if (part.type === "toolCall") calls.push(part);
		if (message.stopReason !== "toolUse") break;
	}
	return started ? { calls, company } : null;
}

/** Telecom messages that can start a run: messages and wait news, asks, answers, lock handoffs. */
const WAKERS = new Set(["telecom-message", "telecom-ask", "telecom-reply", "telecom-claim"]);

/** The bold `**📡 …**` heads of a telecom message, one per line that starts with one. */
function headsOf(content) {
	const heads = [];
	for (const line of content.split("\n")) {
		const m = /^\*\*📡 (.*)\*\*\s*$/.exec(line) ?? /^\*\*📡 (.*?)\*\*/.exec(line);
		if (m) heads.push(m[1]);
	}
	return heads;
}

/**
 * News of a teammate a declared wait is on (`waiting.ts`), as every telecom version worded it. Two
 * kinds are gone: a new task woke the waiter before 0.5.1, and 0.6–0.8 ended a wait by a guess.
 */
const WAIT_NEWS = [
	["finished", /^.+? finished its run\b.* — you were waiting for them$/],
	["left", /^.+? left — you were waiting for them$/],
	["newTask", /^.+? is now on: .* — you were waiting for them$/],
	["idle", /^.+? has been idle for .* while you wait for it\./],
	["unread", /^.+? has not acted on a message it got .* while you wait for it/],
	["cycle", /^Wait cycle(?: stalled)?: /],
	["guessed", /^Your wait on .+ ended$/],
];

/** A peer message by its head: to this agent alone, to several, or a copy it was sent (`cc`). */
function messageKind(content) {
	const head = headsOf(content)[0] ?? "";
	if (!head.startsWith("Message from ")) return null;
	if (/ — (?:to [^;]+; )?cc: you\b/.test(head)) return "copy";
	return / — (?:also to |cc: )/.test(head) ? "group" : "direct";
}

/**
 * Peer messages in one session: `send` calls that copy teammates (`cc`), copies that reached this
 * agent idle (they start no run), and what a run did that one message started in an idle agent,
 * apart for a message to this agent alone and one to several. Runs that answer several messages
 * at once are left out: none of them alone started the run.
 */
function auditMessages(entries) {
	const m = sum.messages;
	for (let i = 0; i < entries.length; i++) {
		const e = entries[i];
		if (!inPeriod(e)) continue;
		if (e.message?.role === "assistant") {
			for (const part of e.message.content ?? []) {
				if (part.type !== "toolCall" || part.name !== "telecom") continue;
				const args = argsOf(part);
				const cc = String(args.cc ?? "").split(",").filter((n) => n.trim());
				if (args.action !== "send" || cc.length === 0) continue;
				m.ccSends++;
				m.ccNames += cc.length;
			}
			continue;
		}
		if (e.customType !== "telecom-message" || typeof e.content !== "string") continue;
		const kind = messageKind(e.content);
		if (!kind || !idleAt(entries, i)) continue;
		if (kind === "copy") {
			m.copiesIdle++;
			continue;
		}
		const run = runAfter(entries, i);
		if (!run || run.company) continue;
		const r = m[kind];
		r.runs++;
		if (run.calls.length === 0) r.none++;
		else if (run.calls.every((c) => c.name === "telecom")) r.telecomOnly++;
		else r.other++;
	}
}

/**
 * How soon after news reached an agent between runs a model turn counts as one the news made pi
 * take: a steer that lands while the model writes its last reply is read at once (seconds).
 */
const TAIL_MS = 60_000;

/** Information, never a wake-up (rule 8): a `cc` copy, a broadcast, a change notice, a team update. */
function isPassiveNews(e) {
	if (e.type !== "custom_message" || typeof e.content !== "string") return false;
	if (e.customType === "telecom-message") return messageKind(e.content) === "copy";
	return e.customType === "telecom-broadcast" || e.customType === "telecom-change" || e.customType === "telecom-brief";
}

/** A model reply's prompt: every token it read, cached or not. */
const promptTokens = (message) => (message.usage?.input ?? 0) + (message.usage?.cacheRead ?? 0) + (message.usage?.cacheWrite ?? 0);

/**
 * News that reached an agent between runs, and the model turns it was followed by that nothing else
 * asked for: no wake-up, prompt or message to act on in the same gap. Before 0.10.1 such news was
 * steered into a run, and one that landed while the model wrote its last reply made pi take one
 * more turn to read it, the agent's whole context read again. Several in one gap count once, at
 * the last.
 */
function auditPassive(entries) {
	const p = sum.passive;
	for (let i = 0; i < entries.length; i++) {
		const e = entries[i];
		if (!isPassiveNews(e) || !inPeriod(e) || !idleAt(entries, i)) continue;
		p.between++;
		const gap = [];
		for (let j = i - 1; j >= 0 && !entries[j].message; j--) gap.push(entries[j]);
		let j = i + 1;
		for (; j < entries.length && !entries[j].message; j++) gap.push(entries[j]);
		if (entries.slice(i + 1, j).some(isPassiveNews)) continue;
		if (gap.some((g) => WAKERS.has(g.customType) && !isPassiveNews(g))) continue;
		if (entries[j]?.message?.role !== "assistant" || at(entries[j]) - at(e) > TAIL_MS) continue;
		p.extended++;
		const calls = [];
		for (let k = j; k < entries.length; k++) {
			const message = entries[k].message;
			if (!message || message.role === "toolResult") continue;
			if (message.role !== "assistant") break;
			p.tokens += promptTokens(message);
			for (const part of message.content ?? []) if (part.type === "toolCall") calls.push(part);
			if (message.stopReason !== "toolUse") break;
		}
		if (calls.length === 0) p.none++;
		else if (calls.every((c) => c.name === "telecom")) p.telecomOnly++;
		else p.other++;
	}
}

/** An entry of `waitingFor` that names a process (`pid:48211`, `pid:48211 develop CI`), not a teammate. */
const isProcess = (name) => typeof name === "string" && /^pid:\s*\d+(\s|$)/i.test(name.trim());

/** Declared waits in one session: the calls that declare, clear and end them, telecom's news of an
 *  awaited teammate, and what an idle agent did in the run a teammate's finished run started. A wait
 *  for a process is counted apart: nobody declares, blocks or answers it. */
function auditWaits(entries, results) {
	const w = sum.waits;
	const p = sum.processWaits;
	let declared = false;
	let set = "";
	for (let i = 0; i < entries.length; i++) {
		const e = entries[i];
		const counted = inPeriod(e);
		if (e.message?.role === "assistant") {
			for (const part of e.message.content ?? []) {
				if (part.type !== "toolCall") continue;
				if (part.name !== "telecom") {
					if (!counted) continue;
					const scripted = scriptCalls(part);
					sum.code.calls += scripted.length;
					sum.code.unread += scripted.filter((args) => !args).length;
					for (const args of scripted) {
						if (args?.action === "status" && Array.isArray(args.waitingFor)) {
							if (args.waitingFor.some(isProcess)) p.code++;
							if (args.waitingFor.some((n) => !isProcess(n))) w.declared.code++;
							else if (args.waitingFor.length === 0) w.cleared.code++;
						}
						if ((args?.action === "send" || args?.action === "reply") && args.unblocks === true) w.unblocks.code++;
					}
					continue;
				}
				const args = argsOf(part);
				const result = results.get(part.id);
				const refused = result?.isError === true;
				if (args.action === "status" && Array.isArray(args.waitingFor)) {
					const process = args.waitingFor.some(isProcess);
					const names = [...new Set(args.waitingFor.filter((n) => !isProcess(n)).map((n) => String(n).trim().toLowerCase()).filter(Boolean))].sort().join(",");
					if (counted && process) {
						p.n++;
						if (names) p.mixed++;
						if (refused) p.refused++;
						if (result?.details?.finished?.length) p.finished++;
					}
					if (!counted || !names) {
						if (counted && !process) w.cleared.n++;
						if (!refused) set = names;
						continue;
					}
					declared = true;
					w.declared.n++;
					if (refused) w.declared.refused++;
					else if (names !== set) w.declared.changed++;
					if (!refused) set = names;
					if (result && /closes a wait cycle/.test(textOf(result))) w.declared.cycle++;
				}
				if (counted && (args.action === "send" || args.action === "reply") && args.unblocks === true) {
					w.unblocks[args.action]++;
					if (refused) w.unblocks.refused++;
				}
			}
			continue;
		}
		if (!counted || e.type !== "custom_message" || typeof e.content !== "string" || !String(e.customType).startsWith("telecom-")) continue;
		if (e.customType === "telecom-message" && e.content.includes("\n\n(Still waiting for ")) w.news.stillWaiting++;
		if (e.customType === "telecom-claim" && /\bYour wait on .+? ended with it\./.test(e.content)) w.news.handoff++;
		if (e.customType !== "telecom-message") continue;
		const heads = headsOf(e.content);
		const kinds = heads.flatMap((h) => WAIT_NEWS.find(([, re]) => re.test(h))?.[0] ?? []);
		for (const kind of kinds) w.news[kind]++;
		if (!kinds.includes("finished")) continue;
		const finished = heads.flatMap((h) => /^(\S+) finished its run\b/.exec(h)?.[1].toLowerCase() ?? []);
		// A teammate this agent waits for finished its run: did the run it woke the agent for do work?
		const r = w.woken;
		r.messages++;
		if (!idleAt(entries, i)) {
			r.steered++;
			continue;
		}
		r.idle++;
		if (/wake-ups in the last minute was reached|wake-ups are off/.test(e.content)) {
			r.limited++;
			continue;
		}
		const run = runAfter(entries, i);
		if (!run) {
			r.noRun++;
			continue;
		}
		const work = run.calls.map(callKind);
		if (work.length === 0) r.none++;
		else if (work.every((k) => k === "telecom")) r.telecomOnly++;
		else r.other++;
		// The wait as the run left it: its last status naming whom it waits for. Without one, the wait
		// stands, since nothing but such a call (or a message marked unblocks, a handoff, a departure)
		// ends it.
		const last = run.calls.flatMap((p) => telecomArgs(p)).filter((a) => a.action === "status" && Array.isArray(a.waitingFor)).at(-1);
		const names = last ? last.waitingFor.filter((n) => typeof n === "string").map((n) => n.trim().toLowerCase()) : [];
		if (!last || names.length < last.waitingFor.length) r.waitKept++;
		else if (finished.some((n) => names.includes(n))) r.waitAgain++;
		else r.waitDropped++;
		if (run.company) r.company++;
		r.sizes.push(run.calls.length);
	}
	if (declared) w.sessions++;
}

const lower = (list) => (Array.isArray(list) ? list.map((x) => String(x).trim().toLowerCase()) : []);

/** Locks in one session: what each lock claim got, locks handed on from a line, and races lost. */
function auditLocks(entries, calls) {
	const l = sum.lockUse;
	let used = false;
	for (const e of entries) {
		if (!inPeriod(e)) continue;
		const message = e.message;
		if (message?.role === "assistant") {
			for (const part of message.content ?? []) {
				if (part.type !== "toolCall") continue;
				for (const args of scriptCalls(part)) {
					if (args?.action === "release" && args.to !== undefined) l.toCode++;
					if (args?.action === "claim" && args.slots !== undefined) l.slotsCode++;
					const locks = args?.action === "claim" && Array.isArray(args.paths) ? args.paths.filter((p) => typeof p === "string" && isLock(p)) : [];
					if (locks.length === 0) continue;
					l.code.calls++;
					l.code.items += locks.length;
				}
			}
			continue;
		}
		if (message?.role === "toolResult" && message.toolName === "telecom") {
			const args = calls.get(message.toolCallId) ?? {};
			// A field a model fills with null or "" was not used.
			if (args.action === "release" && args.to) {
				l.to++;
				if (message.isError) l.toRefused++;
			}
			if (args.action === "claim" && args.slots) {
				l.slots++;
				if (message.isError) l.slotsRefused++;
			}
			const locks = args.action === "claim" && Array.isArray(args.paths) ? [...new Set(lower(args.paths.filter(isLock)))] : [];
			if (locks.length === 0) continue;
			used = true;
			l.calls++;
			l.items += locks.length;
			const d = message.details ?? {};
			const text = textOf(message);
			const listed = (re) => [...text.matchAll(re)].flatMap((m) => lower(m[1].split(", ")));
			const lost = [...lower(d.lost), ...listed(/(?:^|\n)([^\n:]+): another agent took (?:it|them) at the same moment, first/g)];
			const queued = lower(d.queued);
			const refused = lower(d.refused);
			const claims = Array.isArray(d.claims) ? lower(d.claims) : null;
			const renewed = listed(/(?:^|\n)renewed ([^\n:]+):/g);
			for (const lock of locks) {
				if (lost.includes(lock)) l.lost++;
				else if (queued.includes(lock)) l.queued++;
				else if (message.isError || refused.includes(lock) || (claims && !claims.includes(lock))) l.refused++;
				else if (renewed.includes(lock)) l.renewed++;
				else l.taken++;
			}
			continue;
		}
		if (e.customType !== "telecom-claim" || typeof e.content !== "string") continue;
		for (const head of headsOf(e.content)) {
			const handed = /^@\S+ is yours now \((.*)\)$/.exec(head);
			if (handed) {
				l.handed++;
				const how = /released it$/.test(handed[1])
					? "released"
					: /claim on it expired$/.test(handed[1])
						? "expired"
						: / left$/.test(handed[1])
							? "left"
							: handed[1] === "it was free"
								? "free"
								: "other";
				l.how[how] = (l.how[how] ?? 0) + 1;
			}
			if (/^@\S+ is not yours after all: /.test(head)) l.afterAll++;
		}
	}
	if (used) l.sessions++;
}

/**
 * How long each lock was waited for in one session: from the claim result that put the agent in
 * line (`queued`) to telecom's word that the lock is its own. A second claim while in line keeps
 * the first one's place, and an agent that left the line, or took the lock itself, waits no more.
 * A wait counts in the period it ended in.
 */
function auditLockWaits(entries, calls) {
	const queuedAt = new Map();
	for (const e of entries) {
		const message = e.message;
		if (message?.role === "toolResult" && message.toolName === "telecom") {
			const args = calls.get(message.toolCallId) ?? {};
			if (args.action === "release" && !message.isError) {
				if (Array.isArray(args.paths) && args.paths.length > 0) for (const lock of lower(args.paths)) queuedAt.delete(lock);
				else queuedAt.clear();
			}
			if (args.action !== "claim") continue;
			const queued = lower(message.details?.queued);
			for (const lock of lower(message.details?.claimed)) if (!queued.includes(lock)) queuedAt.delete(lock);
			for (const lock of queued) if (!queuedAt.has(lock)) queuedAt.set(lock, at(e));
			continue;
		}
		if (e.customType !== "telecom-claim" || typeof e.content !== "string") continue;
		for (const head of headsOf(e.content)) {
			const lock = /^(@\S+) is yours now\b/.exec(head)?.[1].toLowerCase();
			const from = queuedAt.get(lock);
			if (from === undefined) continue;
			queuedAt.delete(lock);
			if (!inPeriod(e)) continue;
			if (!sum.lockWaits.has(lock)) sum.lockWaits.set(lock, []);
			sum.lockWaits.get(lock).push(at(e) - from);
		}
	}
}

// ---------------------------------------------------------------- shell edits

/** A character that stands for a `$` the shell leaves alone (quoted), and one for text only running
 *  the command would give (`$(…)`). */
const DOLLAR = "\u0001";
const COMPUTED = "\u0002";

/** Where the bracket opened at `src[from]` closes, or -1. Quotes are not read. */
function closeOf(src, from) {
	let depth = 0;
	for (let i = from; i < src.length; i++) {
		if (src[i] === "(") depth++;
		else if (src[i] === ")" && --depth === 0) return i;
	}
	return -1;
}

/**
 * A shell script as its simple commands, in order: `words`, output redirect `targets`, heredoc
 * `bodies`, and `from`, the command piped into it. A subshell's brackets are entries of their own.
 * Enough of the grammar for the scripts agents write; what it misreads is a file not counted.
 */
function commandsOf(src, powershell) {
	const out = [];
	const fresh = (from = null) => ({ words: [], targets: [], bodies: [], from });
	let command = fresh();
	let word = null;
	let next = "word";
	let heredocs = [];
	let i = 0;
	const endWord = () => {
		if (word === null) return;
		if (next === "word") command.words.push(word);
		else if (next === "target") command.targets.push(word);
		word = null;
		next = "word";
	};
	const endCommand = (piped = false) => {
		endWord();
		if (command.words.length + command.targets.length + command.bodies.length > 0 || heredocs.some((h) => h.command === command)) out.push(command);
		command = fresh(piped ? command : null);
	};
	/** `$(…)` at `i`: past it, as computed text. */
	const substitution = () => {
		const close = closeOf(src, i + 1);
		i = close === -1 ? i + 2 : close + 1;
		return COMPUTED;
	};
	const escape = powershell ? "`" : "\\";
	while (i < src.length) {
		const c = src[i];
		if (c === escape) {
			if (src[i + 1] !== "\n") word = (word ?? "") + (src[i + 1] === "$" ? DOLLAR : (src[i + 1] ?? ""));
			i += 2;
		} else if (c === "'") {
			const close = src.indexOf("'", i + 1);
			const end = close === -1 ? src.length : close;
			word = (word ?? "") + src.slice(i + 1, end).replaceAll("$", DOLLAR);
			i = end + 1;
		} else if (c === '"') {
			word ??= "";
			i++;
			while (i < src.length && src[i] !== '"') {
				if (src[i] === escape && (powershell || '"\\$`\n'.includes(src[i + 1]))) {
					if (src[i + 1] !== "\n") word += src[i + 1] === "$" ? DOLLAR : (src[i + 1] ?? "");
					i += 2;
				} else if (src.startsWith("$(", i)) word += substitution();
				else word += src[i++];
			}
			i++;
		} else if (src.startsWith("$(", i)) word = (word ?? "") + substitution();
		else if (c === "`") {
			const close = src.indexOf("`", i + 1);
			word = (word ?? "") + COMPUTED;
			i = close === -1 ? i + 1 : close + 1;
		} else if (c === "#" && word === null) {
			while (i < src.length && src[i] !== "\n") i++;
		} else if (c === "\n") {
			endCommand();
			i++;
			for (const h of heredocs) {
				const lines = [];
				while (i < src.length) {
					const newline = src.indexOf("\n", i);
					const end = newline === -1 ? src.length : newline;
					const text = src.slice(i, end);
					i = end + 1;
					if ((h.dash ? text.replace(/^\t+/, "") : text) === h.end) break;
					lines.push(text);
				}
				h.command.bodies.push({ text: lines.join("\n"), literal: h.literal });
			}
			heredocs = [];
		} else if (c === ">" || src.startsWith("&>", i)) {
			// `2>` holds errors, not a file someone writes.
			const errors = word === "2";
			if (word !== null && /^\d$/.test(word)) word = null;
			endWord();
			const m = /^&?>>?\|?(&[\d-]+)?/.exec(src.slice(i, i + 8));
			i += m[0].length;
			if (!m[1]) next = errors ? "skip" : "target";
		} else if (!powershell && c === "<") {
			endWord();
			const m = /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([\w.!+-]+))/.exec(src.slice(i, i + 80));
			if (m) {
				heredocs.push({ command, dash: m[1] === "-", end: m[2] ?? m[3] ?? m[4], literal: m[4] === undefined });
				i += m[0].length;
			} else {
				next = "skip";
				while (src[i] === "<") i++;
			}
		} else if (";&|()".includes(c)) {
			const pipe = c === "|" && src[i + 1] !== "|";
			endCommand(pipe);
			if (c === "(" || c === ")") out.push({ bracket: c });
			i += src[i + 1] === c && c !== "(" && c !== ")" ? 2 : 1;
			if (pipe && src[i] === "&") i++;
		} else if (/\s/.test(c)) {
			endWord();
			i++;
		} else {
			word = (word ?? "") + c;
			i++;
		}
	}
	endCommand();
	return out;
}

/** The files `sed -i` or `perl -i` rewrites, from the words after its name. */
function inPlaceFiles(program, words) {
	const flags = program === "sed" ? { edit: /^(?:-[nErsuz]*i|--in-place)/, script: /^(?:-[nErsuz]*[ef]|--expression|--file)$/ } : { edit: /^-[\dlnpswa]*i/, script: /^-[\dA-Za-z.]*e$/ };
	const files = [];
	let inPlace = false;
	let script = false;
	for (let k = 0; k < words.length; k++) {
		const word = words[k];
		if (word.length > 1 && word.startsWith("-")) {
			if (flags.edit.test(word)) inPlace = true;
			if (flags.script.test(word)) {
				script = true;
				k++;
			}
		} else if (word === "") continue;
		else if (script) files.push(word);
		else if (program === "sed") script = true;
		else return [];
	}
	return inPlace ? files : [];
}

const KEYWORDS = new Set(["then", "do", "else", "elif", "if", "while", "until", "!", "{", "time", "sudo", "exec", "command", "nohup", "env", "export"]);
/** Programs whose script runs on another machine or in a container. */
const ELSEWHERE = new Set(["ssh", "docker", "podman", "kubectl"]);
const SHELLS = new Set(["bash", "sh", "zsh"]);
const PS_WRITERS = new Set(["set-content", "add-content", "out-file"]);

/**
 * The files a shell command writes, read from its text (never run): `sed -i` and `perl -i`, Python's
 * `open(…, "w")` and `write_text`, and heredocs sent to a file, by redirect or `tee`. `found` gets
 * each path, or null for a write whose path the text does not give. `cd` is followed.
 */
function shellWrites(src, { dir, powershell = false, python = true, depth = 0 }, found) {
	const vars = new Map();
	/** What a word may stand for: several values in a loop, none when only running it would tell. */
	const expand = (word) => {
		let values = [word];
		for (let round = 0; round < 8; round++) {
			const m = /\$(?:\{(\w+)\}|(\w+))/.exec(values[0] ?? "");
			if (!m) break;
			const name = m[1] ?? m[2];
			const known = name === "PWD" && dir ? [dir] : name === "HOME" ? [homedir()] : (vars.get(name) ?? []);
			values = values.flatMap((v) => known.map((k) => v.replace(m[0], () => k)));
		}
		const braces = (v) => {
			const m = /\{([^{}]*,[^{}]*)\}/.exec(v);
			return m ? m[1].split(",").flatMap((part) => braces(v.slice(0, m.index) + part + v.slice(m.index + m[0].length))) : [v];
		};
		return values.filter((v) => !/[$\u0002]/.test(v)).flatMap(braces).map((v) => v.replaceAll(DOLLAR, "$"));
	};
	/** The files a word names: a variable may hold several (`F="a.ts b.ts"; sed -i … $F`). */
	const split = (word) => (word.includes("$") ? expand(word).flatMap((v) => v.split(/\s+/).filter(Boolean)) : expand(word));
	/** A script given as text: the variables known here filled in, unless it was quoted. */
	const filled = (text) => text.replace(/\$(?:\{(\w+)\}|(\w+))/g, (all, a, b) => (vars.get(a ?? b)?.length === 1 ? vars.get(a ?? b)[0] : all)).replaceAll(DOLLAR, "$");
	const write = (word, form) => {
		const paths = split(word);
		if (paths.length === 0) found(null, form);
		for (const path of paths) found(resolvePath(dir, powershell ? path.replaceAll("\\", "/") : path), form);
	};
	const outer = [];
	for (const command of commandsOf(src, powershell)) {
		if (command.bracket === "(") outer.push(dir);
		if (command.bracket === ")" && outer.length > 0) dir = outer.pop();
		if (command.bracket) continue;
		const words = [...command.words];
		const assigned = [];
		for (;;) {
			const m = /^([A-Za-z_]\w*)=([^]*)$/.exec(words[0] ?? "");
			if (m) assigned.push(m);
			else if (words[0] === "timeout") words.shift();
			else if (!KEYWORDS.has(words[0])) break;
			words.shift();
		}
		if (words.length === 0) for (const [, name, value] of assigned) vars.set(name, expand(value));
		const program = (words[0] ?? "").replace(/^.*\//, "").toLowerCase();
		const args = words.slice(1);
		if (program === "for" && args[1] === "in") {
			vars.set(args[0], args.slice(2).flatMap(split));
			continue;
		}
		if (program === "cd" || program === "pushd" || program === "set-location") {
			const to = args.find((w) => !/^-\w/.test(w));
			const paths = to === undefined ? [homedir()] : to === "-" ? [] : expand(to);
			dir = paths.length === 1 ? resolvePath(dir, powershell ? paths[0].replaceAll("\\", "/") : paths[0]) : null;
			continue;
		}
		if (ELSEWHERE.has(program)) continue;
		let heredoc = false;
		for (let c = command; c; c = c.from) if (c.bodies.length > 0) heredoc = true;
		if (heredoc) {
			for (const target of command.targets) write(target, "heredoc");
			if (program === "tee") for (const file of args) if (!file.startsWith("-")) write(file, "heredoc");
		}
		if (program === "sed" || program === "perl") for (const file of inPlaceFiles(program, args)) write(file, "inPlace");
		if (powershell && PS_WRITERS.has(program)) {
			const flag = args.findIndex((w) => /^-(?:literalpath|path|filepath)$/i.test(w));
			const path = flag === -1 ? args[0] : args[flag + 1];
			if (path && !path.startsWith("-")) write(path, "powershell");
		}
		const body = command.bodies.at(-1);
		const given = body && (body.literal ? body.text : filled(body.text));
		const py = words.slice(0, 4).findIndex((w) => /(?:^|\/)python[\d.]*$/.test(w));
		if (py !== -1 && python) {
			const rest = words.slice(py + 1);
			const c = rest.indexOf("-c");
			const code = c !== -1 ? filled(rest[c + 1] ?? "") : rest.every((w) => w === "-" || /^-[a-zA-Z]+$/.test(w)) || rest[0] === "-" ? given : undefined;
			// `sys.argv`: the script, then what follows it.
			const argv = rest.slice(c !== -1 ? c + 1 : Math.max(0, rest.indexOf("-"))).map(expand);
			if (code) pythonWrites(code, argv, (path) => found(path === null ? null : resolvePath(dir, path), "python"));
		}
		if (SHELLS.has(program) && depth < 3) {
			const c = args.findIndex((w) => /^-\w*c$/.test(w));
			const code = c !== -1 ? filled(args[c + 1] ?? "") : args.every((w) => w.startsWith("-")) ? given : undefined;
			if (code) shellWrites(code, { dir, python, depth: depth + 1 }, found);
		}
	}
}

/** Python source with the insides of its strings and its comments blanked, so that brackets, commas
 *  and names found in it are code. Every position stays the same. */
function blankPython(code) {
	return code.replace(/("""|''')(?:\\[^]|(?!\1)[^])*(?:\1|$)|(["'])(?:\\[^]|(?!\2)[^\n\\])*(?:\2|$|(?=\n))|#[^\n]*/g, (all, triple, single) => {
		if (!triple && !single) return " ".repeat(all.length);
		const quote = (triple ?? single).length;
		return all.length < 2 * quote ? all : all.slice(0, quote) + all.slice(quote, -quote).replace(/[^\n]/g, " ") + all.slice(-quote);
	});
}

/**
 * The files a Python script opens for writing: `open(path, "w")` (or "a", "x", "r+") and
 * `path.write_text(…)`. The path is read when it is written out: a literal, joined from literals,
 * a variable set to one (`p = "…"`), a loop over a list, an argument of a function defined in the
 * script, or one of the script's own (`argv`, each with its values). `found(null)` for any other.
 */
function pythonWrites(code, argv, found) {
	const bare = blankPython(code);
	/** The range `from`–`to` cut at each top-level character in `marks`, trimmed; `once`: the first part. */
	const cut = (from, to, marks, once = false) => {
		const parts = [];
		let depth = 0;
		let start = from;
		for (let i = from; i <= to; i++) {
			const c = i < to ? bare[i] : "";
			if (c && "([{".includes(c)) depth++;
			else if (c && ")]}".includes(c)) depth--;
			if (i < to && !(depth === 0 && marks.includes(c))) continue;
			parts.push(trim(start, i));
			if (once) break;
			start = i + 1;
		}
		return parts;
	};
	const trim = (from, to) => {
		while (from < to && /\s/.test(code[from])) from++;
		while (to > from && /\s/.test(bare[to - 1]) && /\s/.test(code[to - 1])) to--;
		return [from, to];
	};
	/** The arguments of the call whose `(` is at `open`, and where it closes. */
	const callAt = (open) => {
		const close = closeOf(bare, open);
		const end = close === -1 ? bare.length : close;
		return { args: cut(open + 1, end, ",").filter(([a, b]) => b > a), end };
	};

	const defs = [];
	for (const m of bare.matchAll(/(^|\n)([ \t]*)def[ \t]+(\w+)[ \t]*\(/g)) {
		const { args, end } = callAt(m.index + m[0].length - 1);
		let to = bare.indexOf("\n", end);
		while (to !== -1) {
			const line = /^\n([ \t]*)(\S?)/.exec(bare.slice(to, to + 200));
			if (line?.[2] && line[1].length <= m[2].length) break;
			to = bare.indexOf("\n", to + 1);
		}
		defs.push({ name: m[3], from: m.index, body: end, to: to === -1 ? bare.length : to, params: args.map(([a]) => /^\**(\w+)/.exec(bare.slice(a))?.[1]) });
	}
	/** Where names get a value: `p = …`, `for p, q in …:`. */
	const bindings = [];
	for (const m of bare.matchAll(/(?:^|[\n;:])[ \t]*(\w+)[ \t]*=(?!=)/g)) {
		const from = m.index + m[0].length;
		bindings.push({ name: m[1], at: from, range: cut(from, bare.length, ";\n", true)[0] });
	}
	for (const m of bare.matchAll(/\bfor[ \t]+\(?([\w, \t]+?)\)?[ \t]+in\b/g)) {
		const from = m.index + m[0].length;
		const names = m[1].split(",").map((n) => n.trim());
		names.forEach((name, index) => bindings.push({ name, at: from, range: cut(from, bare.length, ":\n", true)[0], loop: { index, of: names.length } }));
	}
	bindings.sort((a, b) => a.at - b.at);
	const bindingOf = (name, pos) => bindings.findLast((b) => b.name === name && b.at <= pos);

	const whole = (a, b, open) => bare[open] === "(" && closeOf(bare, open) === b - 1 && open >= a;
	/** The values an expression may have; none when it is computed. */
	const valuesOf = ([a, b], pos, depth = 0) => {
		if (b <= a || depth > 8) return [];
		const join2 = (parts, glue) => parts.map((p) => valuesOf(p, pos, depth + 1)).reduce((left, right) => left.flatMap((l) => right.map((r) => (glue && l !== "" ? `${l.replace(/\/$/, "")}/${r}` : l + r))));
		for (const [mark, glue] of [["+", false], ["/", true]]) {
			const parts = cut(a, b, mark);
			if (parts.length > 1) return join2(parts, glue);
		}
		const text = code.slice(a, b);
		const literal = /^([rbuf]{0,2})("""|'''|"|')/i.exec(text);
		if (literal) {
			const inner = text.slice(literal[0].length, -literal[2].length);
			if (/["']/.test(bare.slice(a + literal[0].length, b - literal[2].length))) return [];
			if (!/f/i.test(literal[1])) return [inner];
			let values = [inner];
			for (const m of inner.matchAll(/\{(\w+)\}/g)) values = values.flatMap((v) => nameValues(m[1], pos, depth + 1).map((k) => v.replace(m[0], () => k)));
			return values.filter((v) => !/[{}]/.test(v));
		}
		if (/^\w+$/.test(text)) return nameValues(text, pos, depth + 1);
		if (/^(?:pathlib\.)?Path\.cwd\(\)$|^os\.getcwd\(\)$/.test(text)) return ["."];
		if (/^(?:pathlib\.)?Path\.home\(\)$/.test(text)) return ["~"];
		const given = /^sys\.argv\[(\d+)\]$/.exec(text);
		if (given) return argv[Number(given[1])] ?? [];
		const call = /^(?:(?:\w+\.)?Path|(?:os\.)?path\.(?:join|expanduser)|str|)\(/.exec(text);
		if (!call || !whole(a, b, a + call[0].length - 1)) return [];
		const { args } = callAt(a + call[0].length - 1);
		return args.length > 0 ? join2(args, true) : [];
	};
	/** The elements of a list, tuple or dict (its keys and values) an expression names. */
	const elementsOf = ([a, b], pos, depth = 0) => {
		const text = bare.slice(a, b);
		if (text.endsWith(".items()")) return elementsOf([a, b - 8], pos, depth);
		if (/^\w+$/.test(text)) {
			const binding = bindingOf(text, a);
			return binding && !binding.loop && depth < 4 ? elementsOf(binding.range, binding.at, depth + 1) : [];
		}
		if (!/^[([{]/.test(text) || !/[)\]}]$/.test(text)) return [];
		return cut(a + 1, b - 1, ",").filter(([x, y]) => y > x).map((range) => (text[0] === "{" ? cut(...range, ":") : [range]));
	};
	const nameValues = (name, pos, depth) => {
		if (depth > 8) return [];
		const def = defs.findLast((d) => pos > d.body && pos < d.to && d.params.includes(name));
		const binding = bindingOf(name, pos);
		if (def && !(binding && binding.at > def.body)) {
			const index = def.params.indexOf(name);
			const values = [];
			for (const m of bare.matchAll(new RegExp(`(?<!def[ \\t]+)(?<![\\w.])${def.name}[ \\t]*\\(`, "g"))) {
				const { args } = callAt(m.index + m[0].length - 1);
				const named = args.find(([a]) => new RegExp(`^${name}[ \\t]*=(?!=)`).test(bare.slice(a, a + name.length + 8)));
				const range = named ? trim(bare.indexOf("=", named[0]) + 1, named[1]) : args[index];
				if (range) values.push(...valuesOf(range, m.index, depth + 1));
			}
			return values;
		}
		if (!binding) return [];
		if (!binding.loop) return valuesOf(binding.range, binding.at - 1, depth + 1);
		return elementsOf(binding.range, binding.at).flatMap((parts) => {
			const [range] = parts;
			if (binding.loop.of === 1) return valuesOf(range, binding.at - 1, depth + 1);
			const items = parts.length > 1 ? parts : /^[([]/.test(bare.slice(...range)) ? cut(range[0] + 1, range[1] - 1, ",") : [];
			return items[binding.loop.index] ? valuesOf(items[binding.loop.index], binding.at - 1, depth + 1) : [];
		});
	};

	/** The expression that ends at `end`, before a `.method(`. */
	const receiver = (end) => {
		let i = end;
		while (i > 0) {
			const c = bare[i - 1];
			if (c === ")") {
				let depth = 0;
				do {
					i--;
					if (bare[i] === ")") depth++;
					else if (bare[i] === "(") depth--;
				} while (i > 0 && depth > 0);
			} else if (/[\w.]/.test(c)) i--;
			else break;
		}
		return [i, end];
	};
	const report = (range, pos) => {
		const paths = range ? valuesOf(range, pos) : [];
		if (paths.length === 0) found(null);
		for (const path of paths) found(path);
	};
	for (const m of bare.matchAll(/\.write_(?:text|bytes)[ \t]*\(/g)) report(receiver(m.index), m.index);
	for (const m of bare.matchAll(/(?<!\w)open[ \t]*\(/g)) {
		const { args } = callAt(m.index + m[0].length - 1);
		// `path.open("w")`, unlike `io.open(path, "w")`.
		const method = bare[m.index - 1] === "." && !/(?:^|\W)(?:io|codecs|gzip|bz2|lzma|tarfile)\.$/.test(bare.slice(Math.max(0, m.index - 10), m.index));
		const named = args.find(([a]) => /^mode[ \t]*=/.test(bare.slice(a, a + 8)));
		const mode = named ?? args[method ? 0 : 1];
		if (!mode || !/^(?:mode[ \t]*=[ \t]*)?["'][rwaxbt+]*[wax+][rwaxbt+]*["']$/.test(code.slice(...mode))) continue;
		report(method ? receiver(m.index - 1) : args[0], m.index);
	}
}

/** A path as written, made absolute from `dir`, with `/` separators; null when `dir` is unknown. */
function resolvePath(dir, path) {
	let full = /^[A-Za-z]:[\\/]/.test(path) ? path.replaceAll("\\", "/") : path;
	if (full === "~" || full.startsWith("~/")) full = homedir().replaceAll("\\", "/") + full.slice(1);
	if (!/^(?:\/|[A-Za-z]:\/)/.test(full)) {
		if (!dir) return null;
		full = `${dir}/${full}`;
	}
	return posix.normalize(full).replace(/(.)\/$/, "$1");
}

const within = (path, dir) => path === dir || path.startsWith(`${dir}/`);

const TEMP_DIRS = ["/tmp", "/var/tmp", "/private/tmp", "/var/folders", resolvePath("/", tmpdir())];
const isTemp = (path) => TEMP_DIRS.some((dir) => within(path, dir)) || /\/AppData\/Local\/Temp(?:\/|$)/i.test(path);

const seenDirs = new Map();
/** The nearest folder from `dir` up that holds a `.git`, or null. */
function gitAbove(dir) {
	const known = seenDirs.get(dir);
	if (known !== undefined) return known;
	const parent = posix.dirname(dir);
	const root = existsSync(`${dir}/.git`) ? dir : parent === dir || parent === "." ? null : gitAbove(parent);
	seenDirs.set(dir, root);
	return root;
}

/** A folder where worktrees are kept, by its name, and the worktree in it. */
const WORKTREE = /^(.*?\/(?:\.?worktrees|[^/]+[-.](?:wt|worktrees))\/[^/]+)(?:\/|$)/;

/**
 * The checkout a path is in, or null. Agents delete their worktrees when the work is merged, so
 * one that is gone from the disk is known by its shape: a folder in `.claude/worktrees`, `repo-wt`
 * and the like, `repo-something` beside the session's checkout `home`, or the session's own folder.
 */
function checkoutOf(path, home) {
	const real = gitAbove(path);
	const shaped = WORKTREE.exec(path)?.[1];
	// Inside the main checkout, a worktree that is gone would read as a folder of it.
	if (shaped && (!real || real.length < shaped.length) && !existsSync(shaped)) return shaped;
	if (real) return real;
	if (!home) return null;
	if (within(path, home)) return home;
	const beside = path.startsWith(`${home}-`) ? path.slice(0, path.indexOf("/", home.length)) : "";
	return beside.length > home.length && !existsSync(beside) ? beside : null;
}

/** The checkout a session works in: null for one started outside any (a home folder). */
function homeOf(cwd) {
	if (typeof cwd !== "string" || !cwd) return null;
	const path = resolvePath("/", cwd);
	return checkoutOf(path, null) ?? (existsSync(path) || isTemp(path) ? null : path);
}

/** Does a claim cover a written file? A relative claim binds in every checkout its owner works in.
 *  `*`, `**`, `?`, `[…]` and `{a,b}` as telecom reads them, and everything under what they name. */
function claimCovers(pattern) {
	const absolute = /^(?:\/|~\/|[A-Za-z]:[\\/])/.test(pattern);
	const clean = (absolute ? resolvePath("/", pattern) : posix.normalize(pattern)).replace(/\/$/, "").replace(/(?:^|\/)\*\*$/, "");
	if (clean === "" || clean === ".") return () => true;
	let group = 0;
	const source = clean.replace(/\*\*\/|\*\*|\*|\?|\[[^\]]*\]|[{},]|[\\^$.|+()[\]]/g, (c) => {
		if (c === "**/") return "(?:.*/)?";
		if (c === "**") return ".*";
		if (c === "*") return "[^/]*";
		if (c === "?") return "[^/]";
		if (c === "{") {
			group++;
			return "(?:";
		}
		if (c === "}") return group > 0 && group-- ? ")" : "\\}";
		if (c === ",") return group > 0 ? "|" : ",";
		if (c.length > 1) return `[${c.slice(1, -1).replace(/^!/, "^").replaceAll("\\", "\\\\")}]`;
		return `\\${c}`;
	});
	let re;
	try {
		re = new RegExp(`^${source}(?:/.*)?$`);
	} catch {
		return () => false;
	}
	return (file) => re.test(absolute ? file.path : file.path.slice(file.root.length + 1));
}

/** How long before a claim expired a shell write in it counts as work telecom did not see: the
 *  default time a claim lasts without an edit. */
const BEFORE_EXPIRY_MS = 2 * 3_600_000;

/** The path claims an expiry notice names, as claimed; null for any other message. The last one may
 *  be cut short (`src/ma…`). */
function expiredPaths(content) {
	const m = /^\*\*📡 \d+ claims? expired\*\*[^]*?Expired: (.*?)\. Claim again/.exec(content);
	return m && m[1].split(", ").map((p) => p.replace(/ \(in [^)]*\)$/, "").trim()).filter((p) => p && !isLock(p) && !p.startsWith("…"));
}

/** The files an `edit` or `write` call names: `path`, or each file of an oh-my-pi edit script. */
function editedFiles(args) {
	const path = args.path ?? args.file_path;
	const files = typeof path === "string" ? [path] : typeof args.input === "string" ? [...args.input.matchAll(/^(?:@@:open|\*\*\* (?:Add|Update) File:) +(.+)$/gm)].map((m) => m[1].trim()) : [];
	// `agent://…` and the like are no files.
	return files.filter((f) => !/^[a-z][\w+.-]+:\/\//i.test(f));
}

/**
 * Files written in a repository through a shell, which telecom before 0.12 did not see at all, beside those written with `edit` and `write`: each file once per call. And, of the
 * path claims that expired as unused, those a shell had written in shortly before.
 */
function auditShellEdits(entries, results) {
	const s = sum.shell;
	const session = entries.find((e) => e.type === "session");
	const cwd = typeof session?.cwd === "string" ? resolvePath("/", session.cwd) : null;
	const home = homeOf(cwd);
	const written = [];
	const inRepository = (path) => {
		const root = path && checkoutOf(path, home);
		return root && path !== root && !within(path, `${root}/.git`) ? { path, root } : null;
	};
	for (const e of entries) {
		const counted = inPeriod(e);
		if (e.customType === "telecom-claim" && typeof e.content === "string" && counted) {
			for (const claim of expiredPaths(e.content) ?? []) {
				if (claim.endsWith("…")) continue;
				s.expired++;
				const covers = claimCovers(claim);
				if (written.some((w) => w.at <= at(e) && at(e) - w.at <= BEFORE_EXPIRY_MS && covers(w))) s.expiredWritten++;
			}
			continue;
		}
		if (e.message?.role !== "assistant") continue;
		for (const part of e.message.content ?? []) {
			if (part.type !== "toolCall") continue;
			const result = results.get(part.id);
			const direct = /^(?:edit|write|bash|powershell)$/.test(part.name) ? [{ name: part.name, args: part.arguments }] : scriptToolCalls(part, /^(?:edit|write|bash|powershell)$/);
			for (const { name, args } of direct) {
				if (!args) continue;
				if (name === "edit" || name === "write") {
					if (!counted || (result?.isError && part.name === name)) continue;
					s.edits += new Set(editedFiles(args).map((f) => resolvePath(cwd, f)).filter(inRepository)).size;
					continue;
				}
				if (typeof args.command !== "string") continue;
				const files = new Map();
				// A script that stopped on an error (an assert on the text it replaces) wrote nothing.
				const python = !(result && /File "<(?:stdin|string)>", line/.test(textOf(result)));
				const dir = typeof args.cwd === "string" ? resolvePath(cwd, args.cwd) : cwd;
				shellWrites(args.command, { dir, powershell: name === "powershell", python }, (path, form) => {
					if (path === null) {
						if (counted) s.unread++;
						return;
					}
					const file = files.has(path) ? null : inRepository(path);
					if (!file) return;
					files.set(path, form);
					written.push({ ...file, at: at(e) });
					if (!counted) return;
					s.writes++;
					s.forms[form]++;
				});
			}
		}
	}
}

/**
 * Tasks taken from prompts, as the session kept them (`telecom-task`): a session's first, and each
 * one that replaced an earlier task. How long each stood until the next, and whether the next was
 * a status set on purpose. Entries are written when a run ends and on the 15 s heartbeat, so a
 * prompt's task replaced within its first seconds never shows.
 */
function auditPromptTasks(entries) {
	const kept = entries.filter((e) => e.customType === "telecom-task" && typeof e.data?.at === "number");
	const tasks = kept.map((e) => e.data);
	let end = 0;
	for (const e of entries) if (at(e) > end) end = at(e);
	tasks.forEach((task, k) => {
		if (task.explicit || !inPeriod(kept[k])) return;
		const before = tasks[k - 1];
		const next = tasks[k + 1];
		const record = { session: sum.sessions, stood: ((next?.at ?? end) - task.at) / 60_000, next: next ? (next.explicit ? "status" : "prompt") : null };
		(before ? (before.explicit ? sum.promptTasks.afterStatus : sum.promptTasks.afterPrompt) : sum.promptTasks.first).push(record);
	});
}

const REFUSALS = [
	["a lock held, claimed with queue: false", /is held by .* since/],
	["a lock free, with a line ahead (queue: false)", /is free, but .* is first in line/],
	["release: nothing matches", /none of those match your claims/],
	["claim: overlaps a teammate's", /overlaps/],
	["claim: outside the repository", /outside this repository|overlaps a checkout/],
	["ask: several agents", /an ask goes to one agent/],
	["ask: with cc (refused before 0.11)", /`cc` goes with send\b.*an ask's answer comes back/],
	["reply: with cc", /`cc` goes with send\b.*a reply goes to whom asked/],
	["too many recipients", /one message goes to at most \d+/],
	["no live agent by that name", /no live agent answers/],
	["reply: no ask waiting", /no inbound ask/],
	["schema validation", /Validation failed/],
];

const sum = {
	sessions: 0,
	/** Sessions with telecom, by host. */
	hosts: new Map(HOSTS.map((host) => [host, 0])),
	calls: 0,
	actions: {},
	refused: 0,
	refusals: {},
	tasks: { entries: 0, explicit: 0, overwritten: [], inferredAfter: 0 },
	asks: { total: 0, several: 0, askedEach: 0, askedOne: 0, sentAll: 0 },
	expiry: { notices: 0, midRun: 0, paths: 0, reclaimed: 0, midPaths: 0, midReclaimed: 0 },
	stale: { hinted: {}, plain: { n: 0, followed: 0 } },
	locks: { several: 0, partial: 0, undone: 0 },
	unheld: 0,
	code: { calls: 0, unread: 0 },
	waits: {
		sessions: 0,
		declared: { n: 0, refused: 0, changed: 0, cycle: 0, code: 0 },
		cleared: { n: 0, code: 0 },
		unblocks: { send: 0, reply: 0, refused: 0, code: 0 },
		news: { finished: 0, left: 0, newTask: 0, idle: 0, unread: 0, cycle: 0, guessed: 0, handoff: 0, stillWaiting: 0 },
		woken: { messages: 0, steered: 0, idle: 0, limited: 0, noRun: 0, none: 0, telecomOnly: 0, other: 0, waitKept: 0, waitAgain: 0, waitDropped: 0, company: 0, sizes: [] },
	},
	lockUse: {
		sessions: 0,
		calls: 0,
		items: 0,
		taken: 0,
		renewed: 0,
		queued: 0,
		refused: 0,
		lost: 0,
		code: { calls: 0, items: 0 },
		handed: 0,
		how: {},
		afterAll: 0,
		to: 0,
		toRefused: 0,
		toCode: 0,
		slots: 0,
		slotsRefused: 0,
		slotsCode: 0,
	},
	/** Lock name → how long each wait for it took, in ms. */
	lockWaits: new Map(),
	processWaits: { n: 0, mixed: 0, refused: 0, finished: 0, code: 0 },
	shell: { edits: 0, writes: 0, forms: { inPlace: 0, python: 0, heredoc: 0, powershell: 0 }, unread: 0, expired: 0, expiredWritten: 0 },
	promptTasks: { first: [], afterStatus: [], afterPrompt: [] },
	messages: {
		ccSends: 0,
		ccNames: 0,
		copiesIdle: 0,
		direct: { runs: 0, none: 0, telecomOnly: 0, other: 0 },
		group: { runs: 0, none: 0, telecomOnly: 0, other: 0 },
	},
	passive: { between: 0, extended: 0, none: 0, telecomOnly: 0, other: 0, tokens: 0 },
};

const HINT = /Peers still see your task as [^\n]*?\(set (?:(\d+)d )?(?:(\d+)h )?(?:(\d+)m)?/;

for (const { host, file } of sessionFiles()) {
	const entries = entriesOf(file);
	const calls = new Map();
	for (const e of entries) {
		if (e.message?.role !== "assistant") continue;
		for (const part of e.message.content ?? []) if (part.type === "toolCall" && part.name === "telecom") calls.set(part.id, argsOf(part));
	}
	if (calls.size === 0) continue;
	// With telecom in the period: a call, or a message telecom gave it there.
	const active = (e) => String(e.customType).startsWith("telecom-") || (e.message?.role === "assistant" && (e.message.content ?? []).some?.((p) => p.type === "toolCall" && calls.has(p.id)));
	if (!entries.some((e) => inPeriod(e) && active(e))) continue;
	sum.sessions++;
	sum.hosts.set(host, sum.hosts.get(host) + 1);

	// The task as the session kept it (`telecom-task`): a status replaced by a prompt, and what followed.
	let last = null;
	let everExplicit = false;
	for (const e of entries) {
		if (e.customType !== "telecom-task" || !e.data) continue;
		if (inPeriod(e)) {
			sum.tasks.entries++;
			if (e.data.explicit) sum.tasks.explicit++;
			else if (last?.explicit) sum.tasks.overwritten.push((e.data.at - last.at) / 60_000);
			else if (everExplicit) sum.tasks.inferredAfter++;
		}
		if (e.data.explicit) everExplicit = true;
		last = e.data;
	}

	for (let i = 0; i < entries.length; i++) {
		const e = entries[i];
		if (!inPeriod(e)) continue;
		// A claim that expired: was it claimed again, and did the notice arrive mid-run?
		if (e.customType === "telecom-claim" && typeof e.content === "string") {
			const paths = expiredPaths(e.content);
			if (!paths) continue;
			const before = entries[i - 1];
			const midRun = Boolean(before?.message && before.message.role !== "user" && at(e) - at(before) < 120_000);
			const again = new Set();
			for (const c of telecom(callsAfter(entries, i, 400, 6 * 3_600_000), "claim")) {
				for (const p of c.args.paths ?? []) for (const q of paths) if (p === q || p.endsWith(`/${q}`) || q.endsWith(`/${p}`)) again.add(q);
			}
			sum.expiry.notices++;
			sum.expiry.paths += paths.length;
			sum.expiry.reclaimed += again.size;
			if (midRun) {
				sum.expiry.midRun++;
				sum.expiry.midPaths += paths.length;
				sum.expiry.midReclaimed += again.size;
			}
			continue;
		}
		const message = e.message;
		if (message?.role !== "toolResult" || message.toolName !== "telecom") continue;
		const args = calls.get(message.toolCallId) ?? {};
		const text = textOf(message);
		const paths = args.paths ?? [];
		sum.calls++;
		sum.actions[args.action ?? "?"] = (sum.actions[args.action ?? "?"] ?? 0) + 1;
		if (message.isError) {
			sum.refused++;
			const kind = REFUSALS.find(([, re]) => re.test(text))?.[0] ?? `${args.action ?? "?"}: other`;
			sum.refusals[kind] = (sum.refusals[kind] ?? 0) + 1;
			if (/none of those match your claims/.test(text) && paths.length > 0 && paths.every(isLock)) sum.unheld++;
		}
		if (args.action === "ask") {
			sum.asks.total++;
			if (String(args.to ?? "").includes(",") && message.isError) {
				sum.asks.several++;
				const next = telecom(callsAfter(entries, i, 6));
				const asks = next.filter((c) => c.args.action === "ask").length;
				if (asks >= 2) sum.asks.askedEach++;
				else if (asks === 1) sum.asks.askedOne++;
				else if (next.some((c) => c.args.action === "send" && String(c.args.to ?? "").includes(","))) sum.asks.sentAll++;
			}
		}
		if (args.action !== "claim" || message.isError) continue;
		// A path claim, with or without the hint that the task may be stale: was the status set next?
		if (paths.some((p) => !isLock(p))) {
			const followed = telecom(callsAfter(entries, i, 8), "status").some((c) => c.args.message);
			const hint = HINT.exec(text);
			if (hint) {
				const minutes = Number(hint[1] ?? 0) * 1_440 + Number(hint[2] ?? 0) * 60 + Number(hint[3] ?? 0);
				const bucket = minutes < 5 ? "under 5 min" : minutes < 15 ? "5–15 min" : minutes < 60 ? "15–60 min" : "over an hour";
				const b = (sum.stale.hinted[bucket] ??= { n: 0, followed: 0 });
				b.n++;
				if (followed) b.followed++;
			} else {
				sum.stale.plain.n++;
				if (followed) sum.stale.plain.followed++;
			}
		}
		// Several locks in one claim: some taken while in line for the rest, and undone soon after?
		const locks = paths.filter(isLock).map((p) => p.trim().toLowerCase());
		if (locks.length < 2) continue;
		sum.locks.several++;
		const queued = (message.details?.queued ?? []).map((q) => String(q).toLowerCase());
		const claimed = (/(?:^|\n)claimed ([^\n:]*?)(?: — [^\n]*?)?:/.exec(text)?.[1] ?? "").split(", ");
		const taken = locks.filter((l) => claimed.includes(l) && !queued.includes(l));
		if (queued.length === 0 || taken.length === 0 || args.queue === false) continue;
		sum.locks.partial++;
		const undone = telecom(callsAfter(entries, i, 60, 300_000), "release").some((c) => !c.args.paths || c.args.paths.some((p) => taken.includes(String(p).toLowerCase())));
		if (undone) sum.locks.undone++;
	}

	const results = new Map();
	for (const e of entries) if (e.message?.role === "toolResult") results.set(e.message.toolCallId, e.message);
	auditWaits(entries, results);
	auditLocks(entries, calls);
	auditLockWaits(entries, calls);
	auditShellEdits(entries, results);
	auditPromptTasks(entries);
	auditMessages(entries);
	auditPassive(entries);
}

const day = (time) => new Date(time).toISOString().replace("T00:00:00.000Z", "");
const asked = `${only ? ` matching "${only}"` : ""}${since === null ? "" : ` since ${day(since)}`}${until === null ? "" : ` until ${day(until)}`}`;
if (sum.sessions === 0) {
	console.error(`no session with a telecom call under ${HOSTS.map((h) => h.root).join(" or ")}${asked}`);
	process.exit(2);
}

const line = (label, value) => console.log(`  ${label.padEnd(58)} ${value}`);
console.log(`telecom in ${sum.sessions} session(s)${asked}: ${HOSTS.map((h) => `${sum.hosts.get(h)} from ${h.name} (${h.root})`).join(", ")}\n`);

console.log("calls");
line("telecom calls", sum.calls);
for (const [action, n] of Object.entries(sum.actions).sort((a, b) => b[1] - a[1])) line(`  ${action}`, `${n} (${pct(n, sum.calls)})`);
line("refused", `${sum.refused} (${pct(sum.refused, sum.calls)})`);
for (const [kind, n] of Object.entries(sum.refusals).sort((a, b) => b[1] - a[1])) line(`  ${kind}`, n);
line("  of those, a release of a lock no longer held", sum.unheld);
line("telecom calls in code-mode scripts (not counted above)", sum.code.calls);
line("  their arguments not written out in the script", sum.code.unread);

const over = sum.tasks.overwritten;
console.log("\ntasks (as each session kept them)");
line("task entries, set on purpose", `${sum.tasks.entries}, ${sum.tasks.explicit} (${pct(sum.tasks.explicit, sum.tasks.entries)})`);
line("a status replaced by a prompt", over.length ? `${over.length} (after ${Math.round(Math.min(...over))}–${Math.round(Math.max(...over))} min, median ${Math.round(median(over))})` : 0);
line("tasks taken from prompts after one", sum.tasks.inferredAfter);
/** Tasks taken from prompts: how many, how long each stood until the next task, and what that was. */
function promptTaskLines(label, records) {
	const ended = records.filter((r) => r.next !== null);
	const status = (within) => ended.filter((r) => r.next === "status" && r.stood <= within).length;
	line(label, `${records.length}, ${new Set(records.map((r) => r.session)).size}`);
	if (records.length === 0) return;
	const stood = ended.length ? `${Math.round(median(ended.map((r) => r.stood)))} min` : "–";
	line("  stood until the next task, median", `${stood} (${records.length - ended.length} stood to the session's end)`);
	line("  then a status within 5 min / within 30 min / later", `${status(5)} / ${status(30) - status(5)} / ${ended.filter((r) => r.next === "status").length - status(30)}`);
	line("  then another prompt's task", ended.filter((r) => r.next === "prompt").length);
}
promptTaskLines("a session's first task taken from a prompt, sessions", sum.promptTasks.first);
promptTaskLines("a prompt's task replacing a status, sessions", sum.promptTasks.afterStatus);
promptTaskLines("a prompt's task replacing a prompt's, sessions", sum.promptTasks.afterPrompt);

console.log("\nasks");
line("asks, naming several agents (refused)", `${sum.asks.total}, ${sum.asks.several}`);
line("  then asked each / asked one / sent to all", `${sum.asks.askedEach} / ${sum.asks.askedOne} / ${sum.asks.sentAll}`);

console.log("\nclaims");
line("expiry notices, mid-run", `${sum.expiry.notices}, ${sum.expiry.midRun}`);
line("path claims expired, claimed again within 6 h", `${sum.expiry.paths}, ${sum.expiry.reclaimed} (${pct(sum.expiry.reclaimed, sum.expiry.paths)})`);
line("  of those that expired mid-run", `${sum.expiry.midPaths}, ${sum.expiry.midReclaimed} (${pct(sum.expiry.midReclaimed, sum.expiry.midPaths)})`);
line("path claims without a stale-task hint, status set next", `${sum.stale.plain.n}, ${sum.stale.plain.followed} (${pct(sum.stale.plain.followed, sum.stale.plain.n)})`);
for (const bucket of ["under 5 min", "5–15 min", "15–60 min", "over an hour"]) {
	const b = sum.stale.hinted[bucket];
	if (b) line(`  with the hint, task set ${bucket} before`, `${b.n}, ${b.followed} (${pct(b.followed, b.n)})`);
}
line("claims for several locks", sum.locks.several);
line("  took some while in line for the rest", sum.locks.partial);
line("  and released what they took within 5 min", `${sum.locks.undone} (${pct(sum.locks.undone, sum.locks.partial)})`);

const lockUse = sum.lockUse;
const code = (n, what = "") => (n ? ` (+${n}${what} in code mode)` : "");
console.log("\nlocks (claims naming an @lock)");
line("claim calls, lock items, sessions", `${lockUse.calls}, ${lockUse.items}, ${lockUse.sessions}${code(lockUse.code.items, " items")}`);
line("  taken at once", `${lockUse.taken} (${pct(lockUse.taken, lockUse.items)})`);
line("  renewed (already held)", `${lockUse.renewed} (${pct(lockUse.renewed, lockUse.items)})`);
line("  queued behind a holder", `${lockUse.queued} (${pct(lockUse.queued, lockUse.items)})`);
line("  refused", `${lockUse.refused} (${pct(lockUse.refused, lockUse.items)})`);
line("  lost a race in the claim itself", lockUse.lost);
line("handed on from the line (\"is yours now\")", lockUse.handed);
line("  holder released it / left / its claim expired / free", ["released", "left", "expired", "free"].map((k) => lockUse.how[k] ?? 0).join(" / ") + (lockUse.how.other ? ` (other: ${lockUse.how.other})` : ""));
line("told \"not yours after all\" (a race lost after the take)", lockUse.afterAll);
const takes = lockUse.taken + lockUse.handed;
line("races lost, per lock taken (at once or from the line)", `${lockUse.lost + lockUse.afterAll} of ${takes} (${takes ? ((100 * (lockUse.lost + lockUse.afterAll)) / takes).toFixed(2) : "–"}%)`);
line("release calls handing a lock over (to), refused", `${lockUse.to}, ${lockUse.toRefused}${code(lockUse.toCode)}`);
line("claim calls with slots, refused", `${lockUse.slots}, ${lockUse.slotsRefused}${code(lockUse.slotsCode)}`);

console.log("\nlock waits (from the claim that queued to \"is yours now\")");
const waited = (list) => (list.length ? `${list.length}, ${span(median(list))}, ${span(p90(list))}` : "0");
line("waits, median, 90th percentile", waited([...sum.lockWaits.values()].flat()));
for (const [lock, list] of [...sum.lockWaits].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1)).slice(0, 8)) line(`  ${lock}`, waited(list));

const shell = sum.shell;
console.log("\nshell edits (an estimate, read from the text of each command)");
line("files written in a repository: edit or write / shell", `${shell.edits} / ${shell.writes} (${pct(shell.writes, shell.edits + shell.writes)} shell)`);
line("  shell: sed, perl -i / python / heredoc / PowerShell", [shell.forms.inPlace, shell.forms.python, shell.forms.heredoc, shell.forms.powershell].join(" / "));
line("  shell writes to a path the command does not spell out", `${shell.unread} (anywhere, not counted above)`);
line("path claims expired, a shell wrote inside in the 2 h before", `${shell.expired}, ${shell.expiredWritten} (${pct(shell.expiredWritten, shell.expired)})`);

const waits = sum.waits;
const woken = waits.woken;
console.log("\ndeclared waits");
line("status calls declaring a wait (waitingFor), sessions", `${waits.declared.n}, ${waits.sessions}${code(waits.declared.code)}`);
line("  refused", waits.declared.refused);
line("  naming a set unlike the session's previous declaration", waits.declared.changed);
line("  told the wait closes a cycle", waits.declared.cycle);
line("status calls clearing waits (waitingFor: [])", `${waits.cleared.n}${code(waits.cleared.code)}`);
line("send / reply marked unblocks: true (refused)", `${waits.unblocks.send} / ${waits.unblocks.reply} (${waits.unblocks.refused})${code(waits.unblocks.code)}`);
const processes = sum.processWaits;
line("status calls waiting for a process (pid:…), refused", `${processes.n}, ${processes.refused}${code(processes.code)}`);
line("  naming teammates too (counted above as well)", processes.mixed);
line("  naming one that had finished (refused before 0.13)", processes.finished);
line("news of an awaited teammate: it finished its run", waits.news.finished);
line("  it left", waits.news.left);
line("  it is idle 30 min / has not acted on a message", `${waits.news.idle} / ${waits.news.unread}`);
line("  wait cycle stalled", waits.news.cycle);
line("  it set a new task (before 0.5.1)", waits.news.newTask);
line("  your wait ended, by a guess (0.6–0.8)", waits.news.guessed);
line("  a lock handoff ended the wait", waits.news.handoff);
line("  its message ended no wait (\"Still waiting for\" line)", waits.news.stillWaiting);
line("\"finished its run\" messages: mid-run (steered) / idle", `${woken.messages}: ${woken.steered} / ${woken.idle}`);
line("  idle: no run (wake limit / none within 10 min)", `${woken.limited} / ${woken.noRun}`);
const runs = woken.none + woken.telecomOnly + woken.other;
const shares = (...counts) => `${counts.join(" / ")} (${counts.map((n) => pct(n, runs)).join(" / ")})`;
line("  runs: no tool call / telecom calls only / other tools", shares(woken.none, woken.telecomOnly, woken.other));
// Waits for whoever finished (waitingFor names it), dropped it (names others, or []), or no call.
line("  then the wait: on it again / dropped / left as it was", shares(woken.waitAgain, woken.waitDropped, woken.waitKept));
line("  other telecom messages came in the same idle gap", `${woken.company} (${pct(woken.company, runs)})`);
line("  tool calls in the run, median", runs ? median(woken.sizes) : "–");

const msgs = sum.messages;
const outcome = (r) => `${r.none} / ${r.telecomOnly} / ${r.other} (${[r.none, r.telecomOnly, r.other].map((n) => pct(n, r.runs)).join(" / ")})`;
console.log("\nmessages");
line("idle runs one message started: to it alone, to several", `${msgs.direct.runs}, ${msgs.group.runs}`);
line("  to it alone: no tool call / telecom calls only / other tools", outcome(msgs.direct));
line("  to several: no tool call / telecom calls only / other tools", outcome(msgs.group));
line("send calls copying teammates (cc), agents copied", `${msgs.ccSends}, ${msgs.ccNames}`);
line("  copies that reached an agent between runs", msgs.copiesIdle);

const passive = sum.passive;
const turns = (n) => pct(n, passive.extended);
console.log("\npassive news (copies, broadcasts, change notices, team updates)");
line("reached an agent between runs", passive.between);
line("  followed by a turn nothing else asked for", `${passive.extended} (${pct(passive.extended, passive.between)})`);
line("    that turn: no tool call / telecom calls only / other tools", `${passive.none} / ${passive.telecomOnly} / ${passive.other} (${[passive.none, passive.telecomOnly, passive.other].map(turns).join(" / ")})`);
line("    prompt tokens those turns read", passive.tokens);
