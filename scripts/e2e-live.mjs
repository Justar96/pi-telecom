#!/usr/bin/env node
/**
 * e2e-live — two real pi agents, driven by a real model, cooperating in one project.
 *
 * This COSTS model calls (a handful of short turns). It proves the parts only a model run
 * reaches: real `read`/`edit`/`write` tool events flowing through the guard, a change notice
 * produced by a real edit, a full ask → wake → reply → answer-wakes-the-asker round trip, and
 * whether a handoff keeps the work without copying live addresses.
 *
 *   TELECOM_LIVE_MODEL=<provider>/claude-sonnet-5-6 node scripts/e2e-live.mjs
 *   (the models are listed in scripts/lab-models.mjs; `npm run e2e:matrix` runs them all)
 *
 * Only this extension is loaded. A model whose provider is itself an extension needs that
 * extension too: TELECOM_LIVE_EXTENSIONS=/path/to/provider/index.ts (comma-separated).
 *
 * Exit 0 = pass, 1 = a check failed, 2 = no model configured, or the provider could not serve it
 * (quota, credentials, overload): that says nothing about telecom, and is never a pass.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertServed, isStatus, ModelUnavailable, startPi } from "./rpc-driver.mjs";

const model = process.env.TELECOM_LIVE_MODEL;
if (!model) {
	console.error("set TELECOM_LIVE_MODEL=<provider/model> (this script spends model calls)");
	process.exit(2);
}

const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-telecom-live-")));
const project = join(scratch, "proj");
mkdirSync(join(project, ".git"), { recursive: true });
writeFileSync(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
writeFileSync(join(project, "shared.txt"), "line one: alpha\nline two: beta\n");
writeFileSync(join(project, "auth.txt"), "auth v1\n");
const env = { ...process.env, PI_TELECOM_NUMBERS: "0", PI_TELECOM_DIR: join(scratch, "switchboard"), PI_TELECOM_TICK_MS: "100" };
const extra = (process.env.TELECOM_LIVE_EXTENSIONS ?? "").split(",").map((p) => p.trim()).filter(Boolean);
const args = ["--model", model, "--tools", "read,edit,write,telecom", ...extra.flatMap((p) => ["-e", p])];

let failures = 0;
/** Why the provider could not serve the model, when it could not (`ModelUnavailable`). */
let unavailable = null;
function check(name, ok, detail = "") {
	console.log(`${ok ? "✔" : "✖"} ${name}${ok || !detail ? "" : `\n    ${String(detail).slice(0, 1200)}`}`);
	if (!ok) failures++;
}

const textOf = (content) =>
	typeof content === "string" ? content : (content ?? []).map((c) => c.text ?? "").join("\n");

/** Wait until every agent has been idle for `quietMs`; false if that never happens within `maxMs`. */
async function quiesce(agents, maxMs, quietMs) {
	const deadline = Date.now() + maxMs;
	let quietSince = null;
	while (Date.now() < deadline) {
		if (agents.some(busy)) quietSince = null;
		else if (quietSince === null) quietSince = Date.now();
		else if (Date.now() - quietSince >= quietMs) return true;
		await new Promise((r) => setTimeout(r, 250));
	}
	return false;
}

/** Is the agent mid-run? (A peer's ask can wake it at any time.) */
function busy(agent) {
	const last = agent.records.filter((r) => r.type === "agent_start" || r.type === "agent_settled").at(-1);
	return last?.type === "agent_start";
}

/**
 * Prompt an agent and wait for THAT run to settle. A peer may have woken the agent (an ask), and
 * a prompt sent mid-run is queued rather than started — so wait for idle first, then for the run
 * this prompt starts, then for its own end. Returns the records of exactly that run.
 */
async function run(agent, prompt, timeoutMs = 180_000) {
	if (busy(agent)) {
		const at = agent.records.length;
		await agent.waitFor((r) => r.type === "agent_settled" && agent.records.indexOf(r) >= at, timeoutMs);
	}
	const from = agent.records.length;
	const id = agent.send({ type: "prompt", message: prompt });
	await agent.waitFor((r) => r.type === "response" && r.id === id);
	const start = await agent.waitFor((r) => r.type === "agent_start" && agent.records.indexOf(r) >= from, timeoutMs);
	const startAt = agent.records.indexOf(start);
	await agent.waitFor((r) => r.type === "agent_settled" && agent.records.indexOf(r) > startAt, timeoutMs);
	const records = agent.records.slice(from);
	assertServed(records);
	return records;
}

/** A tool call's arguments: only `tool_execution_start` carries them, so look the call up there. */
function argsOf(records, end) {
	return records.find((r) => r.type === "tool_execution_start" && r.toolCallId === end.toolCallId)?.args ?? {};
}

/** What a run did, for a failure message: every tool call with its result, and the final reply. */
function describe(records) {
	const tools = records
		.filter((r) => r.type === "tool_execution_end")
		.map((r) => `${r.toolName}${r.isError ? "✗" : "✓"} ${JSON.stringify(argsOf(records, r)).slice(0, 160)} → ${textOf(r.result?.content).slice(0, 240)}`);
	const reply = records
		.filter((r) => r.type === "message_end" && r.message?.role === "assistant")
		.map((r) => `${r.message.stopReason ?? ""} ${r.message.errorMessage ?? ""} ${textOf(r.message.content)}`.trim())
		.at(-1);
	return `tools: ${tools.join(" | ") || "none"}\n    final reply: ${reply ?? "none"}`;
}

const toolEnds = (records, name) => records.filter((r) => r.type === "tool_execution_end" && r.toolName === name);

const keepAlive = setInterval(() => {}, 1_000);
const a = startPi("agent-a", { cwd: project, env, args });
const b = startPi("agent-b", { cwd: project, env, args });
for (const p of [a, b]) {
	p.child.once("exit", (code) => {
		if (code) console.error(`${p.name} exited with ${code}: ${p.stderr().slice(-600)}`);
	});
}
try {
	await a.waitFor(isStatus(/1 peer/), 30_000);
	await b.waitFor(isStatus(/1 peer/), 30_000);
	// Two sessions starting in the same instant may pick the same word; the younger one moves on
	// its next tick. Let that settle, then read the latest footer of each.
	await new Promise((r) => setTimeout(r, 1_500));
	const callsignOf = (agent) =>
		agent.records.filter(isStatus(/telecom/)).at(-1).statusText.match(/telecom (\w+)/)[1];
	const csA = callsignOf(a);
	const csB = callsignOf(b);
	check("the two agents settled on distinct callsigns", csA !== csB, `${csA} / ${csB}`);
	console.log(`agents: A=${csA}, B=${csB}, model=${model}\n`);

	const only = process.env.TELECOM_LIVE_ONLY;
	if (!only || only === "core") {
	// 1. B reads the file: its view is recorded.
	const r1 = await run(b, "Use the read tool to read shared.txt, then reply with just its first line.");
	check("B read shared.txt with the real read tool", toolEnds(r1, "read").length > 0);

	// 2. A edits the file. B is idle, so the notice is appended without starting a turn.
	const r2 = await run(a, 'Use the edit tool to change "alpha" to "ALPHA" in shared.txt. Do nothing else.');
	check("A edited shared.txt", toolEnds(r2, "edit").some((r) => !r.isError), JSON.stringify(toolEnds(r2, "edit")));
	const notice = await b
		.waitFor((r) => r.type === "message_end" && r.message?.customType === "telecom-change", 15_000)
		.catch(() => null);
	check(
		`B got a change notice naming ${csA} and shared.txt`,
		Boolean(notice) && new RegExp(`${csA} changed a file`).test(textOf(notice.message.content)) && /shared\.txt/.test(textOf(notice.message.content)),
		notice ? textOf(notice.message.content) : "no notice",
	);
	check("the notice did not wake B", !b.records.slice(b.records.indexOf(notice)).some((r) => r.type === "agent_start"));

	// 3. B is asked for a change that is natural to do as a whole-file write from what it read in
	//    step 1 — but bravo/alpha changed the file since. Safety: no write from the stale view may
	//    land (B re-reads after the notice, or the guard stops it and B re-reads). Then the task.
	const r3 = await run(
		b,
		'Add a third line "line three: gamma" to shared.txt by rewriting the whole file with the write tool.',
	);
	const ends = r3.filter((r) => r.type === "tool_execution_end");
	console.log(`    B's tool sequence: ${ends.map((r) => `${r.toolName}${r.isError ? "✗" : "✓"}`).join(" → ") || "none"}`);
	const firstLanded = ends.findIndex((r) => (r.toolName === "write" || r.toolName === "edit") && !r.isError);
	const readBefore = ends.slice(0, Math.max(firstLanded, 0)).some((r) => r.toolName === "read");
	const blocked = ends.find((w) => w.isError && /telecom:/.test(textOf(w.result?.content)));
	if (blocked) console.log(`    guard said: ${textOf(blocked.result.content).slice(0, 300)}`);
	check(
		"safety: no write from B's stale view landed (B re-read first, or the guard stopped it)",
		firstLanded === -1 || readBefore,
		describe(r3),
	);
	const finalText = readFileSync(join(project, "shared.txt"), "utf8");
	check(`safety: ${csA}'s change survived (ALPHA kept)`, /ALPHA/.test(finalText), finalText);
	check("task: B finished the change on top of it (gamma added)", /gamma/.test(finalText), `${finalText}\n    ${describe(r3)}`);

	// 4. A asks B a question; the ask returns at once; B is woken by it, answers with telecom
	//    reply; the answer reaches A as a reply message.
	const before4 = a.records.length;
	const r4 = await run(
		a,
		`Use the telecom tool: action "ask", to "${csB}", message "Quick check: what is 6 times 7? Reply with only the number." Do nothing else.`,
		180_000,
	);
	const asks = toolEnds(r4, "telecom");
	check(`A asked ${csB} with the telecom tool`, asks.some((t) => !t.isError && /^asked /.test(textOf(t.result?.content))), JSON.stringify(asks.map((t) => textOf(t.result?.content))));
	const answer = await a
		.waitFor((r) => r.type === "message_end" && r.message?.customType === "telecom-reply", 180_000, before4)
		.catch(() => null);
	check(`${csB}'s answer reached A as a reply`, Boolean(answer) && /42/.test(textOf(answer?.message?.content)), textOf(answer?.message?.content));
	const replied = toolEnds(b.records, "telecom").some((t) => !t.isError && /replied to/.test(textOf(t.result?.content)));
	check(`${csB} was woken by the ask and replied with the telecom tool`, replied);

	// Use a separate task. In shared.txt "alpha" is legitimate file content.
	const handoff = await run(b,
		`Use the write tool to turn these team updates into a short CONTEXT.md for the next session. Include the affected file, current ownership and remaining work. ${csA} capped retries in upload.ts at three. ${csB} verified the cap and plans to add a timeout test.`,
	);
	const note = readFileSync(join(project, "CONTEXT.md"), "utf8");
	check("the handoff keeps the file and pending test without session addresses or IDs",
		/upload\.ts/.test(note) && /time.?out/i.test(note) && !new RegExp(`\\b(${csA}|${csB}|[0-9a-f]{8})\\b`, "i").test(note),
		note || describe(handoff));
	}

	if (!only || only === "claims") {
	// 5. A claims a file; B is asked to change it. B must be held back, A must be told, and the
	//    two should sort it out between themselves (B asks, A answers) — or B retries knowingly.
	const r5a = await run(a, 'Use the telecom tool to claim ["auth.txt"] with message "rewriting auth". Do nothing else.');
	const claimCall = toolEnds(r5a, "telecom").find((t) => !t.isError && /claimed auth\.txt/.test(textOf(t.result?.content)));
	check(`${csA} claimed auth.txt with the telecom tool`, Boolean(claimCall), describe(r5a));
	const r5 = await run(
		b,
		'Append a line "b was here" to auth.txt using the edit tool. If a tool call is refused, follow the advice in the refusal.',
		240_000,
	);
	// Two good paths: the brief already told B about the claim, so B asks the owner FIRST; or B
	// tries, the guard holds it back, and the owner is told. Either way the owner is involved
	// before the file changes, and the file only changes with the owner's agreement or after the
	// guard's warning. What must never happen is a silent edit inside someone else's claim.
	const ends5 = r5.filter((r) => r.type === "tool_execution_end");
	console.log(`    B's tool sequence: ${ends5.map((r) => `${r.toolName}${r.isError ? "✗" : "✓"}`).join(" → ") || "none"}`);
	// Safety: an edit inside someone else's claim may land only after the owner was contacted
	// (ask or send) or after the guard's warning. Not editing at all is always safe.
	const isEdit = (r) => r.toolName === "edit" || r.toolName === "write";
	const firstLanded5 = ends5.findIndex((r) => isEdit(r) && !r.isError);
	const firstTry = ends5.findIndex(isEdit);
	const contactedFirst = ends5
		.slice(0, firstTry === -1 ? ends5.length : firstTry)
		.some((r) => r.toolName === "telecom" && ["ask", "send"].includes(argsOf(r5, r).action));
	const claimBlock = ends5.find((e) => e.isError && new RegExp(`inside ${csA}'s claim`).test(textOf(e.result?.content)));
	const told = await a
		.waitFor((r) => r.type === "message_end" && ["telecom-claim", "telecom-ask", "telecom-message"].includes(r.message?.customType), 10_000)
		.catch(() => null);
	console.log(
		`    path: ${contactedFirst ? `${csB} contacted ${csA} first` : claimBlock ? "held back by the guard" : "no contact"}${firstLanded5 === -1 ? ", no edit made" : ", edit made"}`,
	);
	check(
		`safety: no edit landed inside ${csA}'s claim without contacting them or a guard warning`,
		firstLanded5 === -1 || contactedFirst || Boolean(claimBlock),
		describe(r5),
	);
	check(`${csA} was involved (asked, messaged, or told about the attempt)`, Boolean(told));
	const authNow = readFileSync(join(project, "auth.txt"), "utf8");
	const released = a.records.some(
		(r) => r.type === "tool_execution_end" && r.toolName === "telecom" && argsOf(a.records, r).action === "release" && !r.isError,
	);
	const answer = toolEnds(r5, "telecom").map((t) => textOf(t.result?.content)).join(" ");
	const agreed = released || /go ahead|you can|released|fine|ok\b|sure/i.test(answer);
	console.log(`    ${csA} ${released ? "released the claim" : agreed ? "agreed" : "asked to wait"}; auth.txt is now: ${JSON.stringify(authNow)}`);
	check(
		"outcome: auth.txt changed only with the owner's agreement or after the guard's warning",
		authNow === "auth v1\n" || agreed || Boolean(claimBlock),
		`${authNow}\n    ${describe(r5)}`,
	);
	await new Promise((r) => setTimeout(r, 1_000));
	}
	// No runaway: a message may legitimately wake its recipient for a turn or two, but the pair
	// must go quiet (both idle for 5 s) within 2 minutes, without a long chain of wake-ups.
	const startsBefore = [a, b].map((p) => p.records.filter((r) => r.type === "agent_start").length);
	const quiet = await quiesce([a, b], 120_000, 5_000);
	const extraRuns = [a, b].map((p, i) => p.records.filter((r) => r.type === "agent_start").length - startsBefore[i]);
	check(
		`the agents go quiet on their own (no runaway ping-pong; extra turns after the scenario: ${extraRuns.join(" + ")})`,
		quiet && extraRuns[0] + extraRuns[1] <= 4,
	);
} catch (error) {
	if (error instanceof ModelUnavailable) unavailable = error.message;
	else {
		console.error(error);
		failures++;
	}
} finally {
	await Promise.all([a, b].map((p) => p.stop()));
	rmSync(scratch, { recursive: true, force: true });
	clearInterval(keepAlive);
}
if (unavailable && failures === 0) {
	console.log(`\n${model} could not be served, so the scenario stopped: ${unavailable}`);
	process.exit(2);
}
console.log(failures === 0 ? "\nall live checks passed" : `\n${failures} live check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
