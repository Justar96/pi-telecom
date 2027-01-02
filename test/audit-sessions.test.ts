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

const jsonl = (entries: Entry[]): string => `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`;

/** Run the script over `sessions` (one folder, one file each), and remove them after. */
function audit(sessions: Entry[][], args: string[] = []): { status: number | null; out: string } {
	const dir = mkdtempSync(join(tmpdir(), "audit-"));
	try {
		const folder = join(dir, "sessions", "--p--");
		mkdirSync(folder, { recursive: true });
		sessions.forEach((entries, i) => writeFileSync(join(folder, `s${i}.jsonl`), jsonl(entries)));
		const run = spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...process.env, PI_CODING_AGENT_DIR: dir }, encoding: "utf8" });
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

const LOCK_WAITS = 'lock waits (from the claim that queued to "is yours now")';
const claimed = (min: number, id: string, paths: string[], details: Entry): Entry[] => [assistant(min, [call(id, { action: "claim", paths })]), result(min, id, "ok", { ok: true, ...details })];
const handed = (min: number, lock: string): Entry => notice(min, "telecom-claim", `**📡 ${lock} is yours now (bravo released it)**\n\nRelease when done.`);

test("audit: a lock wait runs from the claim that queued to the handoff, once, and not when the agent left the line", () => {
	const { status, out } = audit([
		[
			{ type: "session", id: "w1", timestamp: new Date(T0).toISOString(), cwd: "/p" },
			...claimed(0, "l1", ["@cargo", "@db"], { queued: ["@cargo", "@db"] }),
			// Claimed again while in line: the place, and so the wait, is the first claim's.
			...claimed(5, "l2", ["@Cargo"], { queued: ["@cargo"] }),
			notice(10, "telecom-claim", "**📡 @cargo is yours now (bravo released it)**\n**📡 @db is yours now (it was free)**\n\nRelease when done."),
			...claimed(20, "l3", ["@cargo"], { queued: ["@cargo"] }),
			handed(22, "@cargo"),
			// Left the line, then took it from a new claim's line later.
			...claimed(30, "l4", ["@npm"], { queued: ["@npm"] }),
			assistant(31, [call("l5", { action: "release", paths: ["@npm"] })]),
			result(31, "l5", "released", { ok: true }),
			...claimed(90, "l6", ["@npm"], { queued: ["@npm"] }),
			handed(90.5, "@npm"),
			// Never queued for in this session: nothing to measure from.
			handed(95, "@e2e"),
		],
	]);
	assert.equal(status, 0, out);
	const lines = sections(out).get(LOCK_WAITS);
	assert.equal(value(lines, "waits, median, 90th percentile"), "4, 10 min, 10 min");
	assert.deepEqual(lines?.slice(1).map((l) => l.trim().replace(/\s{2,}/, " ")), ["@cargo 2, 10 min, 10 min", "@db 1, 10 min, 10 min", "@npm 1, 30 s, 30 s"]);
});

const PYTHON = [
	"cd ../repo-wt/gone && python3 - <<'EOF'",
	"from pathlib import Path",
	"B='src/'",
	"def sub(p, pairs):",
	"    s=open(p).read()",
	"    for a,b in pairs: s=s.replace(a,b)",
	"    open(p,'w').write(s)",
	`sub(B+'a.py',[("""open('src/not-a-write.py','w')""","y")])`,
	"p='src/b.py'; s=open(p).read()",
	"open(p,'w').write(s)",
	"p=Path('src')/'c.py'",
	"p.write_text('x')",
	"for f, old in [('src/d.py','1'),('src/e.py','2')]:",
	"    open(f, mode='w').write(old)",
	"open(compute(),'w')",
	"open('/tmp/scratch.txt','w')",
	"EOF",
	"sed -n 1,5p src/b.py > /tmp/out.txt",
].join("\n");

test("audit: files written through a shell, beside edit and write, and the claims that expired over them", () => {
	const bash = (min: number, id: string, command: string, name = "bash"): Entry[] => [assistant(min, [call(id, { command }, name)]), result(min, id, "", {}, false, name)];
	const { status, out } = audit([
		[
			// oh-my-pi writes a title before the session.
			{ type: "title", title: "t" },
			{ type: "session", id: "x1", timestamp: new Date(T0).toISOString(), cwd: "/no-such-home/u/repo" },
			...claimed(0, "x0", ["src/old.ts", "src/**", "docs", "lib/*.ts", "web/a.ts"], {}),
			// An hour too early to have kept a claim alive.
			...bash(1, "x1", "sed -i 's/a/b/' web/a.ts"),
			assistant(100, [
				call("x2", { path: "docs/a.md", edits: [] }, "edit"),
				call("x3", { path: "/no-such-home/u/repo/docs/b.md", content: "" }, "write"),
				call("x4", { path: "docs/refused.md", edits: [] }, "edit"),
				call("x5", { input: "@@:open docs/c.md\n@@:find\na\n@@:rep\nb\n@@:open docs/d.md\n" }, "edit"),
				call("x6", { path: "/no-such-home/u/notes.md", content: "" }, "write"),
			]),
			result(100, "x4", "held", {}, true, "edit"),
			// The first in a worktree since deleted. Left out: a commit message, /tmp, another machine.
			...bash(101, "x7", "cd /no-such-home/u/repo/.claude/worktrees/w1 && sed -i.bak -e 's/;/&&/' 'lib/x.ts' && for f in one two; do sed -i \"s/$f/x/\" lib/$f.txt; done"),
			...bash(102, "x8", "F=lib/run.sh\ncat > $F <<'E'\nsed -i s/a/b/ not/run.ts\ncat > nested.txt <<F\nE\ncat <<E | tee lib/log.txt >/dev/null\nhi\nE\ngit commit -F - <<E\nfix: a > b\nE\ncat > /tmp/x.sh <<E\nE\nssh host 'sed -i s/a/b/ etc.conf'"),
			...bash(103, "x9", "cat > notes.txt <<E\nE\ncat > .git/MSG <<E\nE"),
			...bash(104, "x10", PYTHON),
			// It stopped on its assert: nothing was written.
			assistant(105, [call("x11", { command: "python3 -c \"assert False; open('src/z.py','w')\"" }, "bash")]),
			result(105, "x11", 'Traceback (most recent call last):\n  File "<string>", line 1, in <module>\nAssertionError', {}, true, "bash"),
			// Two files in one variable; one given to the script; one in the home folder, outside any checkout.
			...bash(106, "x14", "F='gen/a.ts gen/b.ts'; sed -i s/a/b/ $F; python3 - gen/c.ts <<'E'\nimport os,sys\np=sys.argv[1]\nopen(p,'w')\nopen(os.path.expanduser('~/no-such-dir/x.md'),'w')\nE"),
			...bash(106, "x12", "Set-Location sub; Set-Content -Path 'win\\a.txt' -Value 'x'", "powershell"),
			assistant(107, [call("x13", { code: 'await tools.bash({ command: "sed -i s/a/b/ cm/a.ts" }); await tools.write({ path: "cm/b.ts", content: x });' }, "codemode")]),
			notice(130, "telecom-claim", "**📡 6 claims expired**\n\nNo edits inside them for 120 minutes, so peers may work there now. Expired: src/{a,b}.py, docs, lib/*.ts, web/a.ts, .claude/worktrees (in repo), src/cut-sh…. Claim again if you still need them."),
		],
	]);
	assert.equal(status, 0, out);
	const lines = sections(out).get("shell edits (an estimate, read from the text of each command)");
	assert.equal(value(lines, "shell: sed, perl -i / python / heredoc / PowerShell"), "7 / 6 / 3 / 1", out);
	assert.equal(value(lines, "files written in a repository: edit or write / shell"), "5 / 17 (77% shell)");
	assert.equal(value(lines, "shell writes to a path the command does not spell out"), "1 (anywhere, not counted above)");
	// src/a.py in the deleted worktree and lib/x.ts; docs only by edit, web/a.ts 129 min before.
	assert.equal(value(lines, "path claims expired, a shell wrote inside in the 2 h before"), "5, 2 (40%)");
});

test("audit: cc on an ask or a reply and too many recipients are refusals of their own", () => {
	const refusal = (id: string, args: Record<string, unknown>, text: string): Entry[] => [assistant(1, [call(id, args)]), result(1, id, `telecom: ${text}`, { ok: false }, true)];
	const { status, out } = audit([
		[
			{ type: "session", id: "r1", timestamp: new Date(T0).toISOString(), cwd: "/p" },
			...refusal("r1", { action: "ask", to: "bravo", cc: "charlie" }, "`cc` goes with send: an ask's answer comes back to you alone. Nothing was sent."),
			...refusal("r2", { action: "reply", cc: "charlie" }, "`cc` goes with send: a reply goes to whom asked. Nothing was sent."),
			...refusal("r3", { action: "reply", cc: "charlie" }, "`cc` goes with send and ask: a reply goes to whom asked. Nothing was sent."),
			...refusal("r4", { action: "send", to: "a", cc: "b" }, "`to` and `cc` name 9 agents, and one message goes to at most 8. Nothing was sent."),
			...refusal("r5", { action: "send", to: "a" }, "something else"),
		],
	]);
	assert.equal(status, 0, out);
	const lines = sections(out).get("calls");
	assert.equal(value(lines, "ask: with cc (refused before 0.11)"), "1");
	assert.equal(value(lines, "reply: with cc"), "2");
	assert.equal(value(lines, "too many recipients"), "1");
	assert.equal(value(lines, "send: other"), "1");
});

test("audit: waits for a process are counted apart from teammates, as are direct handoffs and slots", () => {
	const ok = (min: number, id: string, args: Record<string, unknown>): Entry[] => [assistant(min, [call(id, args)]), result(min, id, "ok", { ok: true })];
	const { status, out } = audit([
		[
			{ type: "session", id: "q1", timestamp: new Date(T0).toISOString(), cwd: "/p" },
			...ok(1, "q1", { action: "status", waitingFor: ["bravo"] }),
			// The same teammate, with a process: no new set of teammates.
			...ok(2, "q2", { action: "status", waitingFor: ["pid:48211", "bravo"] }),
			// A process alone declares no wait on a teammate, and clears none by hand.
			assistant(3, [call("q3", { action: "status", waitingFor: ["pid:48211 develop CI"] })]),
			result(3, "q3", "ok", { ok: true, finished: [48211] }),
			...ok(4, "q4", { action: "status", waitingFor: [] }),
			...ok(5, "q5", { action: "release", paths: ["@cargo"], to: "bravo" }),
			...ok(6, "q6", { action: "claim", paths: ["@e2e"], slots: 2 }),
			...ok(7, "q7", { action: "claim", paths: ["@e2e"] }),
		],
	]);
	assert.equal(status, 0, out);
	const waits = sections(out).get("declared waits");
	assert.equal(value(waits, "status calls declaring a wait (waitingFor), sessions"), "2, 1");
	assert.equal(value(waits, "naming a set unlike the session's previous declaration"), "1");
	assert.equal(value(waits, "status calls clearing waits (waitingFor: [])"), "1");
	assert.equal(value(waits, "status calls waiting for a process (pid:…), refused"), "2, 0");
	assert.equal(value(waits, "naming teammates too (counted above as well)"), "1");
	assert.equal(value(waits, "naming one that had finished (refused before 0.13)"), "1");
	const locks = sections(out).get("locks (claims naming an @lock)");
	assert.equal(value(locks, "release calls handing a lock over (to), refused"), "1, 0");
	assert.equal(value(locks, "claim calls with slots, refused"), "1, 0");
});

test("audit: --since and --until count only their period, read with what came before it", () => {
	const DAY = 24 * 60;
	const days: Entry[] = [
		{ type: "session", id: "d1", timestamp: new Date(T0).toISOString(), cwd: "/no-such-home/u/repo" },
		assistant(1, [call("d1", { action: "status", waitingFor: ["bravo"] })]),
		result(1, "d1", "ok", { ok: true }),
		...claimed(DAY - 610, "d2", ["@cargo"], { queued: ["@cargo"] }),
		// Midnight UTC, 21 November: ten hours short of a day after T0.
		handed(DAY - 590, "@cargo"),
		assistant(DAY, [call("d3", { action: "status", waitingFor: ["bravo"] })]),
		result(DAY, "d3", "ok", { ok: true }),
		assistant(DAY, [call("d4", { path: "a.ts", edits: [] }, "edit")]),
		assistant(2 * DAY, [call("d5", { action: "status", waitingFor: ["charlie"] })]),
		result(2 * DAY, "d5", "ok", { ok: true }),
	];
	const { status, out } = audit([days], ["--until", "2026-11-22", "p", "--since=2026-11-21"]);
	assert.equal(status, 0, out);
	assert.match(out, /^telecom in 1 session\(s\) matching "p" since 2026-11-21 until 2026-11-22: 1 from /);
	const report = sections(out);
	assert.equal(value(report.get("calls"), "telecom calls"), "1");
	// Bravo was already waited for: the declaration in the period names no new set.
	assert.equal(value(report.get("declared waits"), "status calls declaring a wait (waitingFor), sessions"), "1, 1");
	assert.equal(value(report.get("declared waits"), "naming a set unlike the session's previous declaration"), "0");
	assert.equal(value(report.get("locks (claims naming an @lock)"), "claim calls, lock items, sessions"), "0, 0, 0");
	assert.equal(value(report.get(LOCK_WAITS), "waits, median, 90th percentile"), "1, 20 min, 20 min");
	assert.equal(value(report.get("shell edits (an estimate, read from the text of each command)"), "files written in a repository: edit or write / shell"), "1 / 0 (0% shell)");
	// A full time is taken too, and the end is left out.
	assert.equal(value(sections(audit([days], ["--until", "2026-11-21T10:00:00Z"]).out).get("calls"), "telecom calls"), "2");
	assert.equal(audit([days], ["--since", "2026-12-01"]).status, 2);
});

test("audit: a flag it does not know, or a date that is none, prints the usage and exits 2", () => {
	for (const args of [["--from", "2026-11-20"], ["--since"], ["--since", "yesterday"], ["--until", "2026-02-30"], ["--since", "2026-11-22", "--until", "2026-11-21"], ["a", "b"]]) {
		const { status, out } = audit([session], args);
		assert.equal(status, 2, args.join(" "));
		assert.match(out, /^usage: /, args.join(" "));
		assert.doesNotMatch(out, /telecom calls/);
	}
});

test("audit: without PI_CODING_AGENT_DIR both hosts' sessions are read, and a missing one is no error", () => {
	const home = mkdtempSync(join(tmpdir(), "audit-home-"));
	try {
		const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
		delete env.PI_CODING_AGENT_DIR;
		const run = (): string => {
			const done = spawnSync(process.execPath, [SCRIPT], { env, encoding: "utf8" });
			assert.equal(done.status, 0, done.stderr);
			assert.equal(done.stderr, "");
			return done.stdout;
		};
		// oh-my-pi keeps a session's subagents beside it, in a folder of its name.
		const omp = join(home, ".omp", "agent", "sessions", "-p");
		mkdirSync(join(omp, "s0"), { recursive: true });
		writeFileSync(join(omp, "s0.jsonl"), jsonl([{ type: "title", title: "t" }, ...session]));
		writeFileSync(join(omp, "s0", "Worker.jsonl"), jsonl(session));
		assert.match(run(), /^telecom in 2 session\(s\): 0 from pi \(.*\), 2 from oh-my-pi \(/);
		const pi = join(home, ".pi", "agent", "sessions", "--p--");
		mkdirSync(pi, { recursive: true });
		writeFileSync(join(pi, "s0.jsonl"), jsonl(session));
		assert.match(run(), /^telecom in 3 session\(s\): 1 from pi \(.*\), 2 from oh-my-pi \(/);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("audit: no session with a telecom call is a missing precondition (exit 2)", () => {
	const { status, out } = audit([[{ type: "session", id: "s2", timestamp: new Date(T0).toISOString(), cwd: "/p" }, assistant(1, [], "hello")]]);
	assert.equal(status, 2, out);
	assert.match(out, /no session with a telecom call/);
});
