# AGENTS.md — pi-telecom

A pi extension (`@justar_96/pi-telecom`) that connects pi sessions working in the same project:
callsigns, presence, team briefs, change notices, edit guard, claims/locks, `telecom` tool, and
`/telecom` command. `README.md` is for users: short, plain and for a first read; `docs/guide.md` is their full
reference, and a behaviour change is described there. This file is for working on the code.

**Read before changing code:**
- [Rules the code must keep](#rules-the-code-must-keep) (all 10, below)
- [docs/architecture.md](docs/architecture.md) — full mechanism details by topic (keep it current with behaviour changes)
- [docs/state-machines.md](docs/state-machines.md) — implicit state machines, transition owners, and regression tests
- [docs/hosts.md](docs/hosts.md) — pi, oh-my-pi (`omp`), and `pi-subagents` API facts

## Commands

```bash
npm install            # dev tooling only — zero runtime dependencies
npm run typecheck      # tsc --noEmit (strict, erasable syntax, covers src/ test/ scripts/*.ts)
npm test               # node:test over test/*.test.ts and test/*.test.mjs
npm run e2e            # real `pi --mode rpc` processes, no model calls (~1 min)
npm run check          # all three; run before every commit
npm run audit          # count telecom behaviour across real pi and omp sessions (read-only; -- --since 2026-12-17)

# one test:
node --experimental-strip-types --no-warnings --test --test-name-pattern="claims" test/team.test.ts

# with real models (spends a few short turns each):
TELECOM_LIVE_PROVIDER=<provider> npm run e2e:matrix        # live scenario on every model in scripts/lab-models.mjs
TELECOM_LIVE_MODEL=<provider/model> npm run e2e:live       # one model; TELECOM_LIVE_ONLY=core|claims
TELECOM_LIVE_MODEL=<provider/model> npm run e2e:cache      # prompt-cache proof (TELECOM_CACHE_RUNS, default 3)
TELECOM_LIVE_PROVIDER=<provider> npm run screenshots       # docs/images/team.png (needs tmux, Chrome)
TELECOM_OMP=<omp cli> npm run e2e:omp                       # real omp + pi processes, no model calls (needs omp, bun)
```

- **Exit codes:** `0` pass, `1` failure, `2` missing precondition (no model / provider refused). Never treat `2` as a pass.
- **Provider extensions:** live scripts run with `--no-extensions`. Pass a provider extension with `TELECOM_LIVE_EXTENSIONS=/path/to/provider/index.ts`.
- **Models & docs:** live tests, results, and docs name only the models in `scripts/lab-models.mjs` (Claude Sonnet 5.6, GPT-6.2 Sol): Claude and OpenAI only. Never put measured hit rates, timings, or `npm run audit` counts in `README.md` or `docs/guide.md`; put them in PRs or release notes.
- **Before a release:** run `e2e:matrix` and `e2e:cache` whenever model-facing text, tool schema, or delivery changed; `screenshots` when transcript rendering changed. Live checks judge safety/outcomes, not one path. `e2e:cache` compares medians from the second request on, separating misses from new tokens per hit.
- **Evidence first:** run `npm run audit` over all local sessions before changing behaviour rules; small manual samples have misled past changes.
- **Portability:** CI runs `npm run check` on Linux, macOS, and Windows (Node 24 & 26). Use native canonical paths (never globally lowercase or Unicode-normalize filenames); globs use `/` internally; treat filesystem read errors as transient retries, never malformed JSON; await `driver.stop()` before deleting scratch dirs.

## Layout

| file | owns |
|---|---|
| `src/index.ts` | Entry point: creates `Runtime` and registers parts below. Starts nothing (rule 4). |
| `src/runtime.ts` | Session state (`Runtime`) and shared ops: `publish`, `readPeers`/`team`/`present`, `envelope`/`deliverEach`/`sendEvent`, `inject` (`takeLater`, `holdDeferred`), `checkWakes`, `firstTime`, `setState`/`setTask`/step, `nextBrief`, log handle, `on` hook wrapper (rule 3), session entries (`telecom-callsign`, `telecom-enabled`, `telecom-task`). |
| `src/lifecycle.ts` | `connect`/`stop`, 500 ms `tick`, team refresh, heartbeat (`releaseExited`, `holdClaims`, expiry), duplicate-session backoff, reload handoff, `session_*` and `model_select` hooks. |
| `src/inbound.ts` | Inbox handling: messages, asks, answers, broadcasts, team tasks (`runTask`), peer events, change-notice queue. |
| `src/guard.ts` | `tool_call`/`tool_result` hooks: acting on `awareness` verdicts, announcing own edits, those made with a shell command included. |
| `src/targets.ts` | Which files a tool call names: omp's edit grammars, how much a `read` showed, the paths a shell command mentions. Pure. |
| `src/turns.ts` | Run boundaries: `before_agent_start` (prompt task, brief, `LOG_HINT`), active tool step, `agent_before_settle` (deferred messages + owed-ask reminder), `agent_settled`. |
| `src/actions.ts` | `telecom` tool `execute`: one handler per action (`board`, `status`, `send`, `ask`, `reply`, `broadcast`, `claim`, `release`, `log`). |
| `src/tool.ts` | Static half of `telecom`: schema, description, guidelines, per-action result `details` types, renderers drawn from them (`renderShell: "self"`), `ok`/`fail` (rule 1). |
| `src/command.ts` | `/telecom` subcommands, board panel, command list, completions. |
| `src/address.ts` | Target resolution (`resolveTarget`, `ownerOf`) and sender hints (`stateHint`). Pure. |
| `src/transport.ts` | Wire: root dir, liveness (`readStartTicks`, `jobRuns`), debounced departures, `.left` marks, presence, envelopes, `parseEvent`, `deliver`/`drain`, reload handoff, **all peer-data validation**. |
| `src/awareness.ts` | Seen views, peer edits, and guard verdicts (stale files, claims, lane overlaps). Pure decisions. |
| `src/locks.ts` | `@name` locks and declared waits: holders, slots (`fitsBeside`), who is next (`nextInLine`), `lostRaces`, wait cycles, lock lines. Pure. |
| `src/waiting.ts` | Acting on locks/waits: handoffs, race resolution, declared-wait wakes, stalls, stalled cycles. |
| `src/ledger.ts` | Open outbound asks, ended asks (for late answers), and inbound asks owed a reply. |
| `src/log.ts` | Team log (`log/<session>.jsonl`), validation (`parseLogEntry`), retention sweep, `renderLog`/`LOG_HINT`. |
| `src/board.ts` | Board and team briefs (full + deltas; focus-filtered in large teams; folder-grouped peer claims). |
| `src/notices.ts` | Change-notice text for own and peer edits. Pure. |
| `src/glob.ts` | Claim pattern matching, overlap, and `@name` resource keys. |
| `src/project.ts` | Checkout root, git repo (`findRepo`), lanes (`sameRepo`, `placeOf`, `workingCheckout`), branch, canonical paths. |
| `src/family.ts` | `pi-subagents` lineage (`detectLineage`, `lineOf`, `isForegroundChild`). |
| `src/callsign.ts` | Callsign selection and collision resolution (imports only types from `transport.ts`). |
| `src/config.ts` | `PI_TELECOM_*` env vars, read at session start (never at import). |
| `src/host.ts` | Host detection (`hostOf`: pi vs omp) and host differences (`OMP_TOOL_FIELDS`, `renderContext`). Pure. |
| `src/render.ts` | Transcript display: message renderers, colours, `Panel`, `tree`, `styleBoard`, `proseStyler`. Display only: bold coloured headers, quieter branches, agents told apart by colour in any theme (`agentPalette`), no backgrounds, no emoji on screen (`unmarked`). |
| `src/term.ts` | Text width, wrapping, cutting, key names and the host UI types: what `pi-tui` would give, which omp refuses to load (**never import `pi-tui` in `src/`**, not even a type). Pure. |
| `src/view.ts` | Human UI: footer, live widget, `/telecom` TUI panels, command table. RPC gets plain text. |
| `src/util.ts` | Small helpers (`clip`, `ago`, `fileFingerprint`, `newId`, `setBounded`, `pairKey`). |
| `test/harness.ts` | Fake `pi` driving real extension instances in one process. |
| `scripts/` | `rpc-driver.mjs`, `rpc-fixture.ts`, `omp-fixture.ts`, `cache-probe.ts`, `lab-models.mjs`, `e2e-*.mjs`, `audit-sessions.mjs`, `screenshots/`. |
| `docs/images/` | Generated by `npm run screenshots`; never edit by hand. |

**Runtime imports must stay acyclic** (ESM cycles hand out uninitialized bindings; use `import type`
when only types are needed, never `import { type A }`). `index` wires the top-level parts, which
import `runtime` and lower modules only (`lifecycle`, `command`, `actions`, `inbound` know peer
parts only as types, except `turns → lifecycle` for `adoptRepo`). Key lower edges:
`actions, command → address → board`; `actions, command → tool → render → callsign, term`; `view → term`;
`runtime → board, view, ledger, transport, log, glob`; `actions, command, turns → log → glob, project, transport, callsign`;
`actions, board, view, runtime → locks → awareness, glob`; `waiting → locks, awareness, family, render, transport`;
`address, board → awareness → glob → project`; `address, board, guard → family → transport`;
`inbound, guard → notices`; `actions, tool, turns, render → host`; `guard → targets`; `tool → transport`; `transport → config → callsign → project`.

## How it fits together (summary — full detail in [docs/architecture.md](docs/architecture.md))

- **Team, lanes, family:** sessions sharing `findRepo` form one team; each checkout is a lane. Views/stale checks/notices are per checkout; claims/edits across lanes are advisory. A file's lane is where it physically lies (`placeOf`). Subagents fold into their parent and are exempt from their lineal family's claims.
- **Claims & wire caps:** relative claims bind in every checkout the owner works in (`checkoutsOf`); absolute paths into a worktree bind there only (a worktree's own path claims it whole); outside-repo paths bind globally. Relative claims are never silently narrowed. Sessions hold at most `CLAIMS_CAP` claims, locks written first (`wireOrder`); readers keep `CLAIMS_CAP + QUEUED_CAP`.
- **Identity & tasks:** idle unused sessions publish `provisional: true` and yield their callsign to returning sessions. Session names (`» <callsign> · <task>`, `📡 …` before 0.11) never replace human-given names. Tasks persist in `telecom-task` entries; **a task set on purpose (`status`, `/telecom run`) is never replaced by a prompt** (`staleTaskHint` points to it on a later path claim).
- **Wire & loop:** owner-only atomic writes (`temp + rename`) in `presence/`, `inbox/`, `log/`. Liveness uses the process table (unreadable `/proc` falls back to signalling; departures are debounced unless `.left` is written). `tick()` runs every 500 ms (`unref`'d, never throws): check disposed → after a pause (sleep), shift own claims (`afterPause`) → drain inbox + `afterDrain` → deliver what a summary held (`releaseHeld`) → own awaited processes (`checkJobs`) → retry failed publish → publish long step → refresh team (every 2nd tick) + `waiting.refresh` → flush notices/log, expire asks, `checkWakes` → heartbeat every 15 s (`releaseExited`, `holdClaims`, expiry, branch, dead sweep).
- **Delivery (`inject`):**

  | mode | used for | busy | idle |
  |---|---|---|---|
  | `wake` | direct messages, ask answers, handed-on locks, declared-wait news, stalled wait cycles, exit of a claim's or awaited (`pid:`) process | steered | starts turn (wake-limited) |
  | `wake-always` | asks, explicit `/telecom run` human tasks | steered | starts turn |
  | `passive` | `cc` copies of a `send`, notices, broadcasts, claim/expiry news, exit-grace lapse, mid-run join/leave, expired/gone asks | next model call, never extends a run (steered on omp) | appended, no turn |
  | `later` | broadcasts away from this agent's focus | held for next run | held for next run |
  | deferred | `send` with `interrupt: false` | held to `agent_before_settle` (`continue: true`) | delivered as `wake` |

- **Copies:** `send` takes `cc` (teammates who only need to know): each copy is `passive` and carries `fyi: true`; `to` keeps waking, `interrupt` and `unblocks` apply to `to` only, a name in both stays in `to`. `ask` takes `cc` too (each copy is an ordinary `fyi` message saying who answers); `reply` refuses it.
- **Asks:** non-blocking (`async: true`), single-recipient only (several refused with per-agent calls + group `send`). Answers arrive as `wake` replies; timeouts/departures are `passive`.
- **Locks & waits:** `@name` locks bind across lanes, queue FIFO by `since` (with `queue: false` all-or-none), and are held while busy, while `pid` runs, or while waiting on a working peer (`atWork`) or an own process (`jobs`); busy agents' path claims are not held, but edits renew them, shell edits too. `release` with `to` passes a lock to one session in line (`handing`); `slots` lets agents that all say so share one. Releasing an unheld lock is a no-op. Declared waits (`waitingFor`) end only on `unblocks`, lock handoff, departure, or `[]` — never by guess — and do not wake/stall while a peer's `pid` job still runs (`hasLiveJob`).
- **Shell commands** are observed, never held back: the files a command mentions, and those this agent claims by name, are compared before and after it (`fileStamp`); nothing without a teammate.
- **Briefs, board & log:** full brief once (and after compaction/rename), then deltas; large teams focus-filter; teammate claims in one folder group as `a/b/{x.ts,y.ts}` (own block stays raw for `release`). Team log records public lifecycle events only, never private messages/asks.

## Rules the code must keep

Each rule has a test or an e2e check. Read the reason before bending one.

1. **Never break the prompt cache.** Never mutate `systemPromptOptions`, return `systemPrompt`,
   or register, re-register or re-describe tools at runtime. Tool `description`, `promptSnippet`
   and `promptGuidelines` are static strings: no callsigns, counts or anything that varies. Every
   model-facing text is appended: a `before_agent_start` `message`, `pi.sendMessage`, a
   `tool_result` edit of the *current* result, or `agent_before_settle` entries. `npm run
   e2e:cache` proves it; re-run it when touching any of these.
2. **Solo work costs nothing.** No brief without peers. The `tool_call` guard returns before
   doing any work when there is no teammate, no peer history for the path, and no tainted view.
   Extra tokens or latency for a lone agent are bugs.
3. **Hooks never throw.** Register hooks with `rt.on(...)`, never `pi.on(...)`. pi treats a
   throwing `tool_call` handler as a block, so the wrapper reports the error once and returns
   nothing: the guard **fails open**. Telecom is a teammate, not a security boundary.
4. **Start nothing at import or factory time.** pi loads extensions in invocations that never
   start a session, so the factory only registers things. Timers, processes, watchers and file
   I/O start in `session_start` (which also re-reads the config). `session_shutdown` is
   idempotent. Timers are `unref`'d.
5. **All state lives in the runtime the factory creates:** the `Runtime` object and the closures
   of the parts registered with it. pi creates a new runtime on `/reload`, and the tests run many
   sessions in one process. Only id counters may live at module level.
6. **Keep the wire backward compatible.** Sessions on one machine run different telecom versions
   during an upgrade. Add optional fields only, and have parsers ignore unknown fields. Changing
   a field's meaning requires bumping `WIRE_VERSION`; older and newer sessions then ignore each
   other's records.
7. **Peer data is untrusted model input.** Anything a peer writes (callsign, name, task, notes,
   paths, event data, log entries) passes through `parsePresence`/`parseEnvelope`/`parseEvent`
   (or `parseLogEntry`), which validate it, flatten it to one line, and cap it. A new event topic
   gets a case in `parseEvent` and a member in `TelecomEvent`; handlers never read `envelope.data`
   directly. Never put raw peer text into a model message without `clip`.
8. **Information never wakes an idle agent.** Only what an agent asked to be woken for starts a
   turn, as `wake` (which respects `PI_TELECOM_MAX_WAKES`, counting only idle wake-ups): a direct
   message, the answer to its ask, a lock handed to it from a line, news of a teammate it
   declared it waits for, a wait cycle whose members have all stalled (nobody on it moves
   otherwise), and the exit of a process it waits for or its claim is tied to (asleep, it left finished jobs
   unreported for up to an hour). Asks and explicit human tasks use `wake-always`. Everything
   else, and any new informational kind, is `passive`.
9. **Every refusal says what happened and what to do next,** with the exact `telecom({ ... })`
   call when one helps. Models follow these literally; the live tests show it. A successful
   result says what happened and what the agent cannot know. How a mechanism works is explained
   once per context (`Runtime.firstTime`, forgotten on a compaction), never on every call, and a
   result never repeats the agent's own words back to it.
10. **Tool schema conventions.** String enums are one flat `enum` (`stringEnum` in `tool.ts`): some
    providers reject unions of literals. Every result carries `structuredContent` equal to
    `details` (`outputSchema`: `{ ok, ... }`). Keep `annotations` accurate, and the description
    short: every session pays for it in tokens.

Two habits behind several of them: **never act on a guess** (a claim's scope, the end of a wait,
a task replaced by a prompt: say the exact call and let the agent decide), and **decide from what
agents did** (`npm run audit`), not from what a few transcripts suggest.

## Host traps (full list in [docs/hosts.md](docs/hosts.md))

- **pi:** a steer that lands while the model writes its last reply makes the run take another turn, so `passive` is sent with `{ triggerTurn: false }` (context appended at the turn's end); `agent_end` is not final idle (use `agent_before_settle` / `agent_settled`); rebuild session state from `getBranch()`, never `getEntries()`; UUIDv7 session ids share the first 8 chars — use `shortId()` / `idMatches()`, never `id.slice(0, 8)`; call UI only through `ui()` and never cache themed strings; a disposed session throws `"ctx is stale"`, detected by `tick()`.
- **oh-my-pi (`omp`):** gated on `hostOf(pi) === "omp"`. No settle hooks (settles on `agent_end`), `triggerTurn` skips `before_agent_start`, tool needs `OMP_TOOL_FIELDS` (`essential`/`read`), and omp draws its own tool card.
- **pi-subagents:** foreground children share the parent's pid (`parentSession` header); background children share a runner pid (check `pid === Number(PI_SUBAGENT_RUNNER_PID)` since child processes inherit the env).

## Code style

- TypeScript, `strict`, **erasable syntax only**: sources ship raw and Node strips the types, so
  no `enum`, `namespace` or constructor parameter properties. Relative imports carry `.ts`; use
  `import type` for types.
- No runtime dependencies. Host packages (`@earendil-works/pi-ai`, `pi-coding-agent`,
  `typebox`) are `peerDependencies` with `"*"`, and `devDependencies` only for typechecking; `pi-tui`
  is a dev dependency only, which `test/term.test.ts` holds `src/term.ts` against.
- Tabs, double quotes, trailing commas.
- Comments explain *why*, especially for anything a reader could "simplify" into a bug. Module
  headers say what the module owns.
- Name constants by meaning (`UNRESPONSIVE_MS`, not `TIMEOUT_2`) and keep them at the top of
  their module.

## Tests

- **Coverage.** A new behaviour needs a scenario test, and a fix needs a test that fails without
  it. Anything that depends on pi's real lifecycle (reload, RPC, session ids) also needs a check
  in `scripts/e2e-rpc.mjs`, whose `rpc-fixture.ts` provider completes turns locally and can hold
  a stream until released by a command (team tasks, busy delivery and toggle persistence need no
  external model calls).
- **Unit tests** (`test/units.test.ts`): pure modules and the transport against a scratch
  directory.
- **Scenario tests** (`test/team.test.ts` and the files beside it): real extension instances via
  `test/harness.ts`.
  - Each test calls `makeProject("p-<unique>")`, so tests can't see each other.
  - `session(dir)` starts a session and registers it for cleanup. Scenario files call
    `afterEach(stopSessions)`: every live session ticks and reads every presence record, so
    sessions kept for a whole file slow later tests until they time out.
  - `eventually()` polls asynchronous delivery; never use a fixed `sleep` as the assertion.
  - The harness sets `PI_TELECOM_TICK_MS=20` and a scratch `PI_TELECOM_DIR` *before* importing
    the extension.
  - To simulate a different live process, write a presence record with `pid: process.ppid`.
  - Every harness session shares the test's pid, so `new Session(dir, { parentSession:
    a.sessionFile() })` is a foreground subagent of `a`. `session.disposed = true` simulates pi
    disposing it.
- **View tests** (`test/view.test.ts`): what the human sees. A tagged theme
  (`<color>text</color>`) shows which colour each run got, and `asTui()` gives a harness session
  a fake TUI (`custom`, `setWidget`, `setEditorText`) so the board panel and command list can be
  driven by keys.
- **Live scripts.** `run()` waits for idle, then for its *own* run's start and end. A peer's ask
  can wake an agent at any moment, so never wait for the next `agent_settled` alone.

## Releasing

1. Update `CHANGELOG.md`, bump `version` in `package.json`, and run `npm run check`. For changes
   that reach the model, also run `e2e:live` and `e2e:cache`.
2. Commit (Conventional Commits: `feat:`, `fix:`, `docs:`, `chore:`) and push `main`.
3. Publish: `npm publish --access public --otp=<code>`. The scope is the npm user `justar_96`.
   `prepublishOnly` runs the typecheck and tests. The tarball contains only `src/`, `README.md`,
   `CHANGELOG.md`, `LICENSE` and `package.json`. Check with `npm pack --dry-run`.
4. Tag and release:
   `git tag -a vX.Y.Z -m vX.Y.Z && git push origin vX.Y.Z && gh release create vX.Y.Z`.
5. Verify in a clean config: `PI_CODING_AGENT_DIR=$(mktemp -d) pi install npm:@justar_96/pi-telecom`,
   then start two RPC sessions in one directory and check that `/telecom` lists both.
