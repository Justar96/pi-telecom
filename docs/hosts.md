# Host facts telecom relies on

What telecom's code assumes about the hosts it runs in. Each fact was checked against the version
named in its heading; re-check it when that host changes. `AGENTS.md` keeps the few that are easy
to trip over.

## pi (1.12; the devDependency tracks 1.12.0)

- `pi.sendMessage(msg)` with no options **steers** the message in while the agent is streaming,
  and appends it without a turn while idle. With `{ triggerTurn: true }` it steers while streaming
  and starts a run while idle. `deliverAs: "nextTurn"` waits for the next user prompt.
- **A steer ends no run.** After a reply without tool calls the agent loop drains the steering
  queue, and a steer that arrived while the model wrote that reply (or just after it) makes it
  take one more turn. With `{ triggerTurn: false }`, `sendCustomMessage` holds the message while
  the agent streams (`_pendingCustomMessages`) and appends it at every `turn_end` and when the
  run ends: the next model call of a run that goes on reads it, and a run that is ending ends.
  Pending messages never make `agent_before_settle` continue on their own. Telecom's `passive`
  mode uses it; checked in 1.12.0, and by `e2e-rpc.mjs`.
- A `before_agent_start` `message` lands **after** the user prompt of that run, so it is safe for
  the cache.
- `session_shutdown.reason` is `quit`, `reload`, `new`, `resume` or `fork`. On `reload`, telecom
  keeps its presence record and inbox and parks state with `transport.writeHandoff()`; the new
  runtime takes it if it has the same pid and the handoff is less than 5 minutes old.
- Rebuild session state from `ctx.sessionManager.getBranch()`, not `getEntries()`: abandoned
  branches aren't history.
- Call UI only through `ui()`, which returns `null` unless `ctx.hasUI`. Use `ctx.ui.theme` for
  colours and rebuild themed strings on every refresh; never store them.
- File tools take a path as given since 1.11: a leading `@` belongs to the name
  (`@types/node.d.ts`). `canonicalPath` strips one only before an absolute path or `~`.
- A `read` shows part of a file when `offset` or `limit` is set, or when `details.truncation.truncated`
  is true (`outputLines` lines were shown).
- During a manual compaction or a `/tree` summary `ctx.isIdle()` is false though no run is active, and
  `sendMessage` appends without a turn, or with `triggerTurn` starts a run in the middle of it.
  `session_before_compact` and `session_before_tree` announce them; a cancelled `/tree` has no end
  event.
- All `tool_call` hooks of one assistant message may run before any of its results is read. Each
  `turn_start` is a new model turn.
- Tools another tool calls (`codemode` scripts) fire `tool_call` and `tool_result` as well, with
  `parentToolCallId`.
- pi-ai's `StringEnum` is typed for pi's own schema library since 1.5, not for TypeBox: `tool.ts`
  builds the same flat enum with `Type.Unsafe`.
- Renderers get `keyText(id)` in their context or options since 1.5: the key a human bound to
  `app.tools.expand`. An import of the helper reads another copy of the bindings.
- The edit tool's `details.patch` and `details.firstChangedLine` feed change-notice excerpts.
- Session ids are UUIDv7: the first 8 characters are a timestamp shared by every session started
  in the same minute. Show ids with `shortId()` (the random tail) and match them with
  `idMatches()`; never `id.slice(0, 8)`.
- Disposing a session invalidates its extension API: every later `pi.*` call throws ("ctx is
  stale"). `tick()` probes `pi.getSessionName()` and leaves the switchboard when it throws.
- RPC mode (`pi --mode rpc`) runs extension commands with no model call. The e2e scripts drive it
  and read `extension_ui_request` records (`notify`, `setStatus`).
- The docs ship with pi: `<pi install>/node_modules/@earendil-works/pi-coding-agent/docs/`
  (`extensions.md`, `packages.md`, `tui.md`) and `examples/extensions/README.md`. The exact types
  are in `dist/core/extensions/types.d.ts`.

## oh-my-pi (omp 19.8)

omp loads pi extensions through a legacy shim (`@earendil-works/*` imports map to omp's
packages). `hostOf` tells it apart by API methods pi lacks (`registerTranscriptPresenter`,
`registerFileWriteFallback`). Every difference is gated on it; pi's paths stay as they are.

- No `agent_before_settle`, `agent_settled`, `model_select` or `session_info_changed`. omp's
  `agent_end` fires from its settled path, after `session_stop` continuations, so `turns.ts`
  settles there on omp only. On pi, `agent_end` is not the end: a retry or a continuation may
  follow. `session_stop` may return `{ continue: true, additionalContext }`: the owed-ask
  reminder.
- A run started by `sendMessage(..., { triggerTurn: true })` skips `before_agent_start`, so on
  omp `agent_start` sets the state busy. Such a run gets no brief.
- Extension tools default to `loadMode: "discoverable"` and approval tier `exec`; telecom sets
  `essential` and `read` on omp (`OMP_TOOL_FIELDS`).
- Tool renderers get `renderCall(args, optionsAndTheme, theme)` (a proxy: own keys are the
  options, the rest the theme) and `renderResult(result, options, theme, args)`. omp draws its own
  card around them, so `tool.ts` draws no panel there. Message renderers get
  `(message, { expanded }, theme)`, with no `outputPad`.
- `sendMessage` steers while streaming whatever `triggerTurn` says (omp 19.1), so `passive` keeps
  passing no options there.
- omp refuses to load an extension that imports `@earendil-works/pi-tui`, a type included (since 19.7): its
  own pi-tui is another library. `src/term.ts` has what telecom needs of it (widths, wrapping, keys),
  and a test keeps the import out. Any object with `render(width): string[]` is still drawn.
- Its `edit` names files in a text (`input`), in one of several grammars: `targets.ts` has them all. The
  event's `path`/`paths` are read from any line that looks like `[…]`, in every mode, so they are not
  used when there is a text. The result has `path`, `diff`, `op` and `firstChangedLine` per file
  (`perFileResults` for several), also when only some files failed.
- `read` takes the lines in the path (`src/a.ts:50-100`); `details.readTarget` has the two apart.
- `ctx.isIdle()` is true during a manual compaction, and `sendMessage` with `triggerTurn` waits for its
  end. There is no `session_compact_failed`.
- UI factories get `{ requestRender, size(), suspend }` instead of pi's `TUI` (`screenRows`), and
  `keybindings.matches` takes omp's key events, never raw input: `matchesId` takes key names
  (`pressed`). `handleInput` still gets raw input.
- `setWidget` and `setStatus` work as in pi. The package manifest is read as `omp ?? pi`.
- `omp --mode rpc` emits the records the e2e scripts read (`extension_ui_request`, `message_end`,
  `agent_start`/`agent_end`). It has no `--name`, `--no-mcp` or setup in RPC mode, and honours
  `PI_CODING_AGENT_DIR`.
- omp reserves the built-in API names `scripts/rpc-fixture.ts` uses, so `e2e-omp.mjs` drives it
  with a local provider of its own (`scripts/omp-fixture.ts`).

## pi-subagents (0.80)

- A **foreground** child is an SDK session inside the parent's own pi process (same pid), while
  the parent waits in its `subagent` tool call. Nothing in the environment marks it; its session
  header's `parentSession` is the parent's session file. It loads only the extensions its agent
  lists (`extensions`, `subagentOnlyExtensions`, `subagents.defaultSubagentOnlyExtensions`).
- A **background** child runs in a detached runner process with `PI_SUBAGENT_CHILD=1`,
  `PI_SUBAGENT_PARENT_SESSION=<root parent id>` and `PI_SUBAGENT_RUNNER_PID=<runner pid>`, and
  loads the ambient extensions. One runner can host several children, so they share a pid. Every
  process the runner starts inherits all three variables, so only a process whose pid equals
  `PI_SUBAGENT_RUNNER_PID` hosts children.
- Children get `session_start` with reason `startup`, and `session_shutdown` with reason `quit`
  raced against a timeout before `dispose()`.
- `worktree: true` runs a child in `<dirname(repo)>/worktrees/<repo>/pi-worktree-<run>-<n>`, a
  real `git worktree add`.
- A foreground child that calls `contact_supervisor` detaches its run, so the parent can answer;
  telecom's `ask` cannot, which is why an ask to a foreground parent is refused.
