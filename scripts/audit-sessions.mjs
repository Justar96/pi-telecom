#!/usr/bin/env node
/**
 * audit-sessions — what telecom did in real pi sessions on this machine, counted.
 *
 * A change to how telecom behaves should rest on what agents did, not on a handful of
 * transcripts read by eye: several changes proposed that way were wrong once every session was
 * counted. This reads pi's session files (read-only, no model calls) and prints the measures
 * telecom's rules were decided on, so a claim in a changelog entry or a comment can be checked
 * again, and a new one tested before it is made.
 *
 *   npm run audit                       every session under ~/.pi/agent/sessions
 *   npm run audit -- sols_market        only sessions whose folder name contains this
 *   PI_CODING_AGENT_DIR=<dir> npm run audit
 *
 * The numbers describe one machine's sessions: they belong in a pull request or a release note,
 * never in the README. Exit 0 = a report, 2 = no session with a telecom call was found.
 */
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const root = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "sessions");
const only = process.argv[2];

/** A session file's entries, skipping lines that are not JSON. */
function entriesOf(file) {
	const out = [];
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line) continue;
		try {
			out.push(JSON.parse(line));
		} catch {
			/* a torn line */
		}
	}
	return out;
}

function sessionFiles() {
	const files = [];
	let folders = [];
	try {
		folders = readdirSync(root).filter((d) => !only || d.includes(only));
	} catch {
		return files;
	}
	for (const folder of folders) {
		try {
			for (const name of readdirSync(join(root, folder))) if (name.endsWith(".jsonl")) files.push(join(root, folder, name));
		} catch {
			/* not a folder */
		}
	}
	return files;
}

const textOf = (message) => (message?.content ?? []).map((p) => p.text ?? "").join("\n");
const at = (entry) => Date.parse(entry.timestamp);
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
const pct = (n, of) => (of ? `${Math.round((100 * n) / of)}%` : "–");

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

/** The telecom calls a code-mode script makes: each one's arguments as written, or null when they
 *  are not an object literal with a written-out action. */
function scriptCalls(part) {
	if (!CODE_MODE.has(part.name)) return [];
	const out = [];
	for (const code of Object.values(part.arguments ?? {})) {
		if (typeof code !== "string") continue;
		for (const m of code.matchAll(/\btools\s*\.\s*telecom\s*\(/g)) {
			const args = literalAt(code, m.index + m[0].length);
			out.push(args && typeof args === "object" && !Array.isArray(args) && typeof args.action === "string" ? args : null);
		}
	}
	return out;
}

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
function auditMessages(entries, calls) {
	const m = sum.messages;
	for (const args of calls.values()) {
		const cc = String(args.cc ?? "").split(",").filter((n) => n.trim());
		if (args.action !== "send" || cc.length === 0) continue;
		m.ccSends++;
		m.ccNames += cc.length;
	}
	for (let i = 0; i < entries.length; i++) {
		const e = entries[i];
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
		if (!isPassiveNews(e) || !idleAt(entries, i)) continue;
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

/** Declared waits in one session: the calls that declare, clear and end them, telecom's news of an
 *  awaited teammate, and what an idle agent did in the run a teammate's finished run started. */
function auditWaits(entries, results) {
	const w = sum.waits;
	let declared = false;
	let set = "";
	for (let i = 0; i < entries.length; i++) {
		const e = entries[i];
		if (e.message?.role === "assistant") {
			for (const part of e.message.content ?? []) {
				if (part.type !== "toolCall") continue;
				if (part.name !== "telecom") {
					const scripted = scriptCalls(part);
					sum.code.calls += scripted.length;
					sum.code.unread += scripted.filter((args) => !args).length;
					for (const args of scripted) {
						if (args?.action === "status" && Array.isArray(args.waitingFor)) {
							if (args.waitingFor.length > 0) w.declared.code++;
							else w.cleared.code++;
						}
						if ((args?.action === "send" || args?.action === "reply") && args.unblocks === true) w.unblocks.code++;
					}
					continue;
				}
				const args = argsOf(part);
				const result = results.get(part.id);
				const refused = result?.isError === true;
				if (args.action === "status" && Array.isArray(args.waitingFor)) {
					const names = [...new Set(args.waitingFor.map((n) => String(n).trim().toLowerCase()).filter(Boolean))].sort().join(",");
					if (!names) {
						w.cleared.n++;
						if (!refused) set = "";
						continue;
					}
					declared = true;
					w.declared.n++;
					if (refused) w.declared.refused++;
					else if (names !== set) w.declared.changed++;
					if (!refused) set = names;
					if (result && /closes a wait cycle/.test(textOf(result))) w.declared.cycle++;
				}
				if ((args.action === "send" || args.action === "reply") && args.unblocks === true) {
					w.unblocks[args.action]++;
					if (refused) w.unblocks.refused++;
				}
			}
			continue;
		}
		if (e.type !== "custom_message" || typeof e.content !== "string" || !String(e.customType).startsWith("telecom-")) continue;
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

/** Locks in one session: what each lock claim got, locks handed on from a line, and races lost. */
function auditLocks(entries, calls) {
	const l = sum.lockUse;
	const lower = (list) => (Array.isArray(list) ? list.map((x) => String(x).trim().toLowerCase()) : []);
	let used = false;
	for (const e of entries) {
		const message = e.message;
		if (message?.role === "assistant") {
			for (const part of message.content ?? []) {
				if (part.type !== "toolCall") continue;
				for (const args of scriptCalls(part)) {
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
 * Tasks taken from prompts, as the session kept them (`telecom-task`): a session's first, and each
 * one that replaced an earlier task. How long each stood until the next, and whether the next was
 * a status set on purpose. Entries are written when a run ends and on the 15 s heartbeat, so a
 * prompt's task replaced within its first seconds never shows.
 */
function auditPromptTasks(entries) {
	const tasks = entries.filter((e) => e.customType === "telecom-task" && typeof e.data?.at === "number").map((e) => e.data);
	let end = 0;
	for (const e of entries) if (at(e) > end) end = at(e);
	tasks.forEach((task, k) => {
		if (task.explicit) return;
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
	["no live agent by that name", /no live agent answers/],
	["reply: no ask waiting", /no inbound ask/],
	["schema validation", /Validation failed/],
];

const sum = {
	sessions: 0,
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
	lockUse: { sessions: 0, calls: 0, items: 0, taken: 0, renewed: 0, queued: 0, refused: 0, lost: 0, code: { calls: 0, items: 0 }, handed: 0, how: {}, afterAll: 0 },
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

for (const file of sessionFiles()) {
	const entries = entriesOf(file);
	const calls = new Map();
	for (const e of entries) {
		if (e.message?.role !== "assistant") continue;
		for (const part of e.message.content ?? []) if (part.type === "toolCall" && part.name === "telecom") calls.set(part.id, argsOf(part));
	}
	if (calls.size === 0) continue;
	sum.sessions++;

	// The task as the session kept it (`telecom-task`): a status replaced by a prompt, and what followed.
	let last = null;
	let everExplicit = false;
	for (const e of entries) {
		if (e.customType !== "telecom-task" || !e.data) continue;
		sum.tasks.entries++;
		if (e.data.explicit) {
			sum.tasks.explicit++;
			everExplicit = true;
		} else if (last?.explicit) sum.tasks.overwritten.push((e.data.at - last.at) / 60_000);
		else if (everExplicit) sum.tasks.inferredAfter++;
		last = e.data;
	}

	for (let i = 0; i < entries.length; i++) {
		const e = entries[i];
		// A claim that expired: was it claimed again, and did the notice arrive mid-run?
		if (e.customType === "telecom-claim" && typeof e.content === "string") {
			const m = /^\*\*📡 \d+ claims? expired\*\*[^]*?Expired: (.*?)\. Claim again/.exec(e.content);
			if (!m) continue;
			const paths = m[1].split(", ").map((p) => p.replace(/ \(in [^)]*\)$/, "").trim()).filter((p) => p && !isLock(p) && !p.startsWith("…"));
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
	for (const e of entries) if (e.message?.role === "toolResult" && e.message.toolName === "telecom") results.set(e.message.toolCallId, e.message);
	auditWaits(entries, results);
	auditLocks(entries, calls);
	auditPromptTasks(entries);
	auditMessages(entries, calls);
	auditPassive(entries);
}

if (sum.sessions === 0) {
	console.error(`no session with a telecom call under ${root}${only ? ` matching "${only}"` : ""}`);
	process.exit(2);
}

const line = (label, value) => console.log(`  ${label.padEnd(58)} ${value}`);
console.log(`telecom in ${sum.sessions} session(s) under ${root}${only ? ` matching "${only}"` : ""}\n`);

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

const waits = sum.waits;
const woken = waits.woken;
console.log("\ndeclared waits");
line("status calls declaring a wait (waitingFor), sessions", `${waits.declared.n}, ${waits.sessions}${code(waits.declared.code)}`);
line("  refused", waits.declared.refused);
line("  naming a set unlike the session's previous declaration", waits.declared.changed);
line("  told the wait closes a cycle", waits.declared.cycle);
line("status calls clearing waits (waitingFor: [])", `${waits.cleared.n}${code(waits.cleared.code)}`);
line("send / reply marked unblocks: true (refused)", `${waits.unblocks.send} / ${waits.unblocks.reply} (${waits.unblocks.refused})${code(waits.unblocks.code)}`);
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
