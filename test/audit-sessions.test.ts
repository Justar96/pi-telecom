/**
 * audit-sessions — the evidence script counts what agents did from the structured parts of a
 * session file (tool-call arguments, tool results, telecom's own messages), each once: a call and
 * its result both name a wait, and a raw text count read the call twice.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../scripts/audit-sessions.mjs", import.meta.url));
const T0 = Date.parse("2026-11-20T10:00:00.000Z");

type Entry = Record<string, unknown>;
type Part = { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

let ids = 0;
const entry = (min: number, body: Entry): Entry => ({ id: `e${++ids}`, parentId: null, timestamp: new Date(T0 + min * 60_000).toISOString(), ...body });
const call = (id: string, args: Record<string, unknown>, name = "telecom"): Part => ({ type: "toolCall", id, name, arguments: args });
const assistant = (min: number, parts: Part[], text = ""): Entry =>
	entry(min, { type: "message", message: { role: "assistant", content: [...(text ? [{ type: "text", text }] : []), ...parts], stopReason: parts.length > 0 ? "toolUse" : "stop" } });
const result = (min: number, id: string, text: string, details: Entry = {}, isError = false, toolName = "telecom"): Entry =>
	entry(min, { type: "message", message: { role: "toolResult", toolCallId: id, toolName, content: [{ type: "text", text }], details, isError } });
const notice = (min: number, customType: string, content: string): Entry => entry(min, { type: "custom_message", customType, content, display: true, details: {} });
const task = (min: number, text: string, explicit = false): Entry =>
	entry(min, { type: "custom", customType: "telecom-task", data: { task: text, at: T0 + min * 60_000, session: "s1", ...(explicit ? { explicit: true } : {}) } });

/** Run the script over `sessions` (one folder, one file each), and remove them after. */
function audit(sessions: Entry[][]): { status: number | null; out: string } {
	const dir = mkdtempSync(join(tmpdir(), "audit-"));
	try {
		const folder = join(dir, "sessions", "--p--");
		mkdirSync(folder, { recursive: true });
		sessions.forEach((entries, i) => writeFileSync(join(folder, `s${i}.jsonl`), `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`));
		const run = spawnSync(process.execPath, [SCRIPT], { env: { ...process.env, PI_CODING_AGENT_DIR: dir }, encoding: "utf8" });
		return { status: run.status, out: `${run.stdout}${run.stderr}` };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** The report's sections: their lines, by heading. */
function sections(out: string): Map<string, string[]> {
	const map = new Map<string, string[]>();
	for (const block of out.split("\n\n")) {
		const [head = "", ...lines] = block.split("\n");
		map.set(head, lines);
	}
	return map;
}

/** The value printed for `label` (labels are padded to one column). */
function value(lines: readonly string[] | undefined, label: string): string | undefined {
	const line = lines?.find((l) => l.trimStart().startsWith(label));
	return line?.slice(line.indexOf(label) + label.length).trim();
}

const SCRIPTED = [
	'const sha = "abc";',
	'await tools.telecom({ action: "status", message: `at ${sha}`, waitingFor: ["bravo"] });',
	"await tools.telecom({action:'send', to, message: msg, unblocks: true});",
	"await tools.telecom(args);",
	'text(await tools.telecom({ action: "claim", paths: ["@cargo", "src/a.ts"] }));',
	'await tools.telecom({ "action": "status", /* done */ waitingFor: [] });',
].join("\n");

const FINISHED = (who: string) => `**📡 ${who} finished its run (task: build the **thing**) — you were waiting for them**\n\nIf that is what you waited for, end the wait: telecom({ action: "status", waitingFor: [] }).`;

const session: Entry[] = [
	{ type: "session", id: "s1", timestamp: new Date(T0).toISOString(), cwd: "/p" },
	entry(1, { type: "message", message: { role: "user", content: [{ type: "text", text: "fix the parser" }] } }),
	task(1, "fix the parser"),
	assistant(2, [call("c1", { action: "status", message: "Parser: fixing", waitingFor: ["bravo"] })]),
	result(2, "c1", "status set · waiting for bravo. The wait lasts until one sends you a message that unblocks you, or you clear it with waitingFor: []", { ok: true, waitingFor: ["bravo"] }),
	task(2, "Parser: fixing", true),
	assistant(3, [call("c2", { action: "status", waitingFor: ["Bravo "] })]),
	result(3, "c2", "task unchanged · waiting for bravo\nThis closes a wait cycle: alpha → bravo → alpha.", { ok: true, waitingFor: ["bravo"] }),
	assistant(4, [call("c3", { action: "send", to: "bravo", message: "go", unblocks: true }), call("c4", { action: "reply", message: "yes", unblocks: true })]),
	result(4, "c3", "sent to bravo (idle — this wakes them)", { ok: true, to: "bravo" }),
	result(4, "c4", "replied to bravo", { ok: true }),
	assistant(5, [call("c5", { code: SCRIPTED }, "codemode")]),
	result(5, "c5", 'Script completed\n{"ok":true,"waitingFor":["bravo"]}', {}, false, "codemode"),
	assistant(6, [call("c6", { action: "status", waitingFor: [] })]),
	result(6, "c6", "task unchanged · no longer waiting for anyone", { ok: true }),
	assistant(7, [call("c7", { action: "claim", paths: ["@cargo", "src/a.ts"] })]),
	result(7, "c7", "claimed src/a.ts.\nclaimed @cargo: yours until you release it.", { ok: true, claims: ["src/a.ts", "@cargo"] }),
	assistant(8, [call("c8", { action: "claim", paths: ["@cargo"] })]),
	result(8, "c8", "renewed @cargo: yours for another 120 min.", { ok: true, claims: ["src/a.ts", "@cargo"] }),
	assistant(9, [call("c9", { action: "claim", paths: ["@DB"] })]),
	result(9, "c9", "queued for @db; ahead of you: bravo. Not yours yet. You are woken when it is.", { ok: true, claims: ["src/a.ts", "@cargo"], queued: ["@db"] }),
	assistant(10, [call("c10", { action: "claim", paths: ["@db"], queue: false })]),
	result(10, "c10", "@db is held by bravo since 5m ago. You are not in line (queue: false).", { ok: false, refused: ["@db"] }, true),
	assistant(11, [call("c11", { action: "claim", paths: ["@npm"] })]),
	result(11, "c11", "@npm: another agent took it at the same moment, first. You are first in line, and woken when it frees.", { ok: true, claims: ["src/a.ts", "@cargo"], lost: ["@npm"] }),
	assistant(12, [], "done"),
	notice(13, "telecom-claim", "**📡 @db is yours now (bravo released it)**\n\nYou queued for it, so telecom claimed it for you. Your wait on bravo ended with it. Release when done."),
	notice(13, "telecom-claim", "**📡 @npm is not yours after all: charlie took it at the same moment, first**\n\nStop any work that needs it until you hold it again."),
	assistant(14, [], "noted"),
	// Idle, alone: the run it starts makes one telecom call and waits on bravo again.
	notice(16, "telecom-message", FINISHED("bravo")),
	notice(16, "telecom-brief", "📡 Telecom — you are alpha."),
	assistant(17, [call("c12", { action: "status", waitingFor: ["bravo"] })]),
	result(17, "c12", "task unchanged · waiting for bravo", { ok: true, waitingFor: ["bravo"] }),
	assistant(17, [], "still waiting"),
	// Mid-run: steered in, not a wake-up.
	assistant(18, [call("c13", { command: "ls" }, "bash")]),
	notice(18, "telecom-message", FINISHED("charlie")),
	result(18, "c13", "a.ts", {}, false, "bash"),
	assistant(19, [], "listed"),
	// Idle: the run ends without a tool call, and the wait stands.
	notice(20, "telecom-message", FINISHED("charlie")),
	assistant(21, [], "nothing to do yet"),
	// Idle, with a message in the same gap: other tools, and the wait dropped.
	notice(22, "telecom-message", FINISHED("delta")),
	notice(22, "telecom-message", "**📡 Message from delta**\n\nmerged"),
	assistant(23, [call("c14", { command: "git log" }, "bash")]),
	result(23, "c14", "abc", {}, false, "bash"),
	assistant(23, [call("c15", { action: "status", message: "rebasing", waitingFor: [] })]),
	result(23, "c15", "status set · no longer waiting for anyone", { ok: true }),
	assistant(24, [], "rebased"),
	notice(25, "telecom-message", "**📡 bravo has been idle for 31m while you wait for it.**\n\nIt may never have got, or seen, what it needs to move."),
	notice(25, "telecom-message", "**📡 Wait cycle stalled: alpha → bravo → alpha**\n\nEach of you declared it waits for the next."),
	notice(25, "telecom-message", "**📡 bravo left — you were waiting for them**\n\nWhoever left is off your waits."),
	notice(25, "telecom-message", '**📡 Message from bravo**\n\nhello\n\n(Still waiting for bravo. If this is what you waited for from bravo, drop the wait: telecom({ action: "status", waitingFor: [] }).)'),
	notice(25, "telecom-message", "**📡 Your wait on bravo ended**\n\nYou got to work after hearing from them."),
	task(40, "what is the progress of the tests"),
	task(50, "run e2e and report"),
	assistant(60, [], "reported"),
];

test("audit: declared waits, locks and prompt tasks are counted once each, from calls, results and telecom's messages", () => {
	const { status, out } = audit([session]);
	assert.equal(status, 0, out);
	const report = sections(out);
	const calls: Array<[string, string]> = [
		["telecom calls in code-mode scripts (not counted above)", "5"],
		["their arguments not written out in the script", "1"],
	];
	for (const [label, want] of calls) assert.equal(value(report.get("calls"), label), want, label);
	// One item each, by what the claim's result says; a code-mode claim has no result to read.
	const locks: Array<[string, string]> = [
		["claim calls, lock items, sessions", "5, 5, 1 (+1 items in code mode)"],
		["taken at once", "1 (20%)"],
		["renewed (already held)", "1 (20%)"],
		["queued behind a holder", "1 (20%)"],
		["refused", "1 (20%)"],
		["lost a race in the claim itself", "1"],
		['handed on from the line ("is yours now")', "1"],
		["holder released it / left / its claim expired / free", "1 / 0 / 0 / 0"],
		['told "not yours after all" (a race lost after the take)', "1"],
		["races lost, per lock taken (at once or from the line)", "2 of 2 (100.00%)"],
	];
	for (const [label, want] of locks) assert.equal(value(report.get("locks (claims naming an @lock)"), label), want, label);
	// A result repeats the wait and names `waitingFor: []`: neither is a call.
	const waits: Array<[string, string]> = [
		["status calls declaring a wait (waitingFor), sessions", "3, 1 (+1 in code mode)"],
		// Bravo, Bravo again, cleared, bravo once more.
		["naming a set unlike the session's previous declaration", "2"],
		["told the wait closes a cycle", "1"],
		["status calls clearing waits (waitingFor: [])", "2 (+1 in code mode)"],
		["send / reply marked unblocks: true (refused)", "1 / 1 (0) (+1 in code mode)"],
		["news of an awaited teammate: it finished its run", "4"],
		["it left", "1"],
		["it is idle 30 min / has not acted on a message", "1 / 0"],
		["wait cycle stalled", "1"],
		["your wait ended, by a guess (0.6–0.8)", "1"],
		["a lock handoff ended the wait", "1"],
		['its message ended no wait ("Still waiting for" line)', "1"],
		['"finished its run" messages: mid-run (steered) / idle', "4: 1 / 3"],
		["idle: no run (wake limit / none within 10 min)", "0 / 0"],
		["runs: no tool call / telecom calls only / other tools", "1 / 1 / 1 (33% / 33% / 33%)"],
		["then the wait: on it again / dropped / left as it was", "1 / 1 / 1 (33% / 33% / 33%)"],
		["other telecom messages came in the same idle gap", "1 (33%)"],
		["tool calls in the run, median", "1"],
	];
	for (const [label, want] of waits) assert.equal(value(report.get("declared waits"), label), want, label);
	// The first task from a prompt, set on purpose a minute later; a prompt over that status,
	// replaced 10 min on by another prompt, which stood to the end.
	const tasks = (report.get("tasks (as each session kept them)") ?? []).join("\n");
	assert.match(tasks, /first task taken from a prompt, sessions\s+1, 1\n\s+stood until the next task, median\s+1 min \(0 stood to the session's end\)\n\s+then a status within 5 min \/ within 30 min \/ later\s+1 \/ 0 \/ 0\n\s+then another prompt's task\s+0\n/);
	assert.match(tasks, /replacing a status, sessions\s+1, 1\n\s+stood until the next task, median\s+10 min \(0 stood to the session's end\)\n\s+then a status within 5 min \/ within 30 min \/ later\s+0 \/ 0 \/ 0\n\s+then another prompt's task\s+1\n/);
	assert.match(tasks, /replacing a prompt's, sessions\s+1, 1\n\s+stood until the next task, median\s+– \(1 stood to the session's end\)\n/);
});

test("audit: what a run did that one message started in an idle agent, alone or one of several, and cc copies", () => {
	const idle = (min: number) => assistant(min, [], "done");
	const msgs: Entry[] = [
		{ type: "session", id: "s3", timestamp: new Date(T0).toISOString(), cwd: "/p" },
		idle(1),
		// To this agent alone: a run that works.
		notice(2, "telecom-message", "**📡 Message from alpha**\n\nrun the gate"),
		assistant(3, [call("b1", { command: "npm test" }, "bash")]),
		result(3, "b1", "ok", {}, false, "bash"),
		idle(4),
		// To several: a run that only writes.
		notice(5, "telecom-message", "**📡 Message from alpha — also to charlie**\n\nR6 approved"),
		idle(6),
		// One of several with a copy: a run that only answers.
		notice(7, "telecom-message", "**📡 Message from alpha — cc: delta**\n\nyour turn"),
		assistant(8, [call("m1", { action: "send", to: "alpha", cc: "charlie, delta", message: "on it" })]),
		result(8, "m1", "sent", { ok: true }),
		idle(9),
		// A copy starts no run; its reader's next run is the human's.
		notice(10, "telecom-message", "**📡 Message from alpha — to charlie; cc: you**\n\nfyi"),
		entry(11, { type: "message", message: { role: "user", content: [{ type: "text", text: "next" }] } }),
		idle(12),
		// Two messages in one idle gap: the run belongs to neither alone.
		notice(13, "telecom-message", "**📡 Message from alpha**\n\none"),
		notice(13, "telecom-message", "**📡 Message from charlie — also to delta**\n\ntwo"),
		idle(14),
	];
	const { status, out } = audit([msgs]);
	assert.equal(status, 0, out);
	const lines = sections(out).get("messages");
	assert.equal(value(lines, "idle runs one message started: to it alone, to several"), "1, 2");
	assert.equal(value(lines, "to it alone: no tool call / telecom calls only / other tools"), "0 / 0 / 1 (0% / 0% / 100%)");
	assert.equal(value(lines, "to several: no tool call / telecom calls only / other tools"), "1 / 1 / 0 (50% / 50% / 0%)");
	assert.equal(value(lines, "send calls copying teammates (cc), agents copied"), "1, 2");
	assert.equal(value(lines, "copies that reached an agent between runs"), "1");
});

test("audit: news between runs, and the turns it made pi take that nothing else asked for", () => {
	const used = (min: number, parts: Part[], prompt: number): Entry => {
		const e = assistant(min, parts, parts.length ? "" : "read it");
		(e.message as Entry).usage = { input: 10, cacheRead: prompt - 10, cacheWrite: 0, output: 5 };
		return e;
	};
	const news: Entry[] = [
		{ type: "session", id: "s4", timestamp: new Date(T0).toISOString(), cwd: "/p" },
		assistant(1, [call("s0", { action: "status", message: "reviewing" })]),
		result(1, "s0", "status set", { ok: true }),
		assistant(1, [], "done"),
		// Steered in as the last reply was written: one more turn, with nothing to do.
		notice(1, "telecom-message", "**📡 Message from alpha — to charlie; cc: you**\n\nmerged"),
		used(1, [], 1_000),
		// A broadcast its human's next prompt finds: no turn of its own.
		notice(3, "telecom-broadcast", "**📡 Broadcast from alpha**\n\nmain is green"),
		entry(4, { type: "message", message: { role: "user", content: [{ type: "text", text: "next" }] } }),
		assistant(4, [], "ok"),
		// A message to act on in the same gap: the turn is its.
		notice(5, "telecom-message", "**📡 Message from alpha — to charlie; cc: you**\n\nfyi"),
		notice(5, "telecom-message", "**📡 Message from alpha**\n\nrebase"),
		assistant(5, [], "rebased"),
		// Two notices in one gap, then a turn that works: counted once.
		notice(7, "telecom-change", "**📡 bravo changed a file you are working with**"),
		notice(7, "telecom-brief", "📡 Team update: charlie joined"),
		used(7, [call("t1", { command: "git pull" }, "bash")], 2_000),
		result(7, "t1", "ok", {}, false, "bash"),
		used(7, [], 2_000),
	];
	const { status, out } = audit([news]);
	assert.equal(status, 0, out);
	const lines = sections(out).get("passive news (copies, broadcasts, change notices, team updates)");
	assert.equal(value(lines, "reached an agent between runs"), "5");
	assert.equal(value(lines, "followed by a turn nothing else asked for"), "2 (40%)");
	assert.equal(value(lines, "that turn: no tool call / telecom calls only / other tools"), "1 / 0 / 1 (50% / 0% / 50%)");
	assert.equal(value(lines, "prompt tokens those turns read"), "5000");
});

test("audit: paths a model wrote as one string are read as the list of one telecom got", () => {
	const { status, out } = audit([
		[
			{ type: "session", id: "s5", timestamp: new Date(T0).toISOString(), cwd: "/p" },
			assistant(1, [call("p1", { action: "release", paths: "@cargo" })]),
			result(1, "p1", "telecom: none of those match your claims: src/**", {}, true),
			assistant(2, [call("p2", { action: "claim", paths: "@cargo" })]),
			result(2, "p2", "Claimed @cargo.", { ok: true }),
		],
	]);
	assert.equal(status, 0, out);
});

test("audit: no session with a telecom call is a missing precondition (exit 2)", () => {
	const { status, out } = audit([[{ type: "session", id: "s2", timestamp: new Date(T0).toISOString(), cwd: "/p" }, assistant(1, [], "hello")]]);
	assert.equal(status, 2, out);
	assert.match(out, /no session with a telecom call/);
});
