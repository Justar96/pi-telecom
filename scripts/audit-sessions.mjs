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
		for (const part of message.content ?? []) if (part.type === "toolCall") calls.push({ name: part.name, args: part.arguments ?? {}, dt: at(entries[j]) - at(entries[i]) });
	}
	return calls;
}

const telecom = (calls, action) => calls.filter((c) => c.name === "telecom" && (!action || c.args.action === action));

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
};

const HINT = /Peers still see your task as [^\n]*?\(set (?:(\d+)d )?(?:(\d+)h )?(?:(\d+)m)?/;

for (const file of sessionFiles()) {
	const entries = entriesOf(file);
	const calls = new Map();
	for (const e of entries) {
		if (e.message?.role !== "assistant") continue;
		for (const part of e.message.content ?? []) if (part.type === "toolCall" && part.name === "telecom") calls.set(part.id, part.arguments ?? {});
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

const over = sum.tasks.overwritten;
console.log("\ntasks (as each session kept them)");
line("task entries, set on purpose", `${sum.tasks.entries}, ${sum.tasks.explicit} (${pct(sum.tasks.explicit, sum.tasks.entries)})`);
line("a status replaced by a prompt", over.length ? `${over.length} (after ${Math.round(Math.min(...over))}–${Math.round(Math.max(...over))} min, median ${Math.round(median(over))})` : 0);
line("tasks taken from prompts after one", sum.tasks.inferredAfter);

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
