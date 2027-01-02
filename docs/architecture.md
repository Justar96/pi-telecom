# How telecom fits together

The mechanisms behind telecom, by topic: what each one does, the names it goes by in the code, and
the reason where a reader could "simplify" it into a bug. `AGENTS.md` has the rules and a summary;
this is the detail to read before changing the part it describes.
[state-machines.md](state-machines.md) maps the same code as states and transitions, with the
tests for each, and [hosts.md](hosts.md) lists what telecom relies on in pi, oh-my-pi and
pi-subagents.

Keep it current: a behaviour change updates the section it touches, in the same commit.

## Team and lanes

- The **team** is every session in one repository: checkouts that share a git common directory
  (`findRepo`). Each checkout is a **lane**. `repo` is optional on the wire; a peer without it is
  grouped by `projectRoot` (`sameRepo`).
- Views, stale checks and change notices are per checkout (a peer in another worktree edits its
  own copy). Claims and overlapping edits are compared across lanes by repository-relative path,
  and are advisory there.
- A file's lane is the checkout it physically lies in (`placeOf`), not where its editor started:
  agents often start in the main checkout and edit worktrees of their own.
- A pi-subagents child publishes `role: "child"` and `parent`. Its lineal family (`lineOf`) is
  exempt from each other's claims, and briefs fold it into its parent.

## Where a claim binds

- A relative claim binds in every checkout its owner works in (`Awareness.checkoutsOf`: where it
  started, plus where its recent edits landed). One that names a worktree (`Claim.checkout`,
  optional on the wire: an absolute path into it, stored relative to it) binds there only. A
  worktree's own path claims it whole (`claimPattern`). Two claims conflict where both bind in
  one checkout.
- A claim is told apart by its pattern and its checkout (`claimKey`): the same path in two worktrees is
  two claims, each renewed, released and told of on its own. Claiming a path in one checkout takes the
  place of the claim made for all (`replacedBy`), unless that checkout's own claim exists already; a
  release gives up the claim it names exactly, else the same path claimed another way (`releasedBy`).
- A relative claim is never narrowed by a guess from recent edits: a wrong guess stops guarding
  work. The claim result and a refusal give the exact absolute-path call instead
  (`everywhereHint`, `scopeHint`).
- A path outside the repository is claimed absolute, with no checkout (`isOutsideClaim`),
  resolved as the guard resolves paths (`canonicalPattern`: `~`, symlinks). It has one copy, so it
  binds for every teammate, and overlapping outside claims conflict. One that overlaps a known
  checkout, or names a real folder with glob syntax in it (`namesGlobLiterally`), is refused. A
  peer's outside claim never binds inside a checkout unless it lies within it (an older
  telecom's absolute claim). Older peers ignore outside claims.
- On the wire a session claims at most `CLAIMS_CAP` (`claim` refuses past it, locks before
  paths), and readers keep `CLAIMS_CAP + QUEUED_CAP`: a lock handed on from a line is taken
  whatever the record holds. A record carries its locks first (`wireOrder`): telecom up to 0.9.1
  kept the first 32 claims in the order made, so a later lock was invisible and taken twice.
  A claim nobody reads binds nobody while its holder believes it does: never add a claim to a
  record without room for it.

## Identity and the task over a restart

- **Callsigns.** Every `pi` opens a new session before its human resumes one, and that session
  takes the first free word by default. A top-level session publishes `provisional` (optional): `true` until
  something runs in it (`hasRun` at connect, then `Runtime.settleIn`) or its human names it
  (`chosen` in the `telecom-callsign` entry). A session that has run takes its preferred word back
  from provisional holders (`reclaimable`), which yield on their next refresh (`mustYield`).
  Between two records that both publish the field, the provisional one yields whatever their ages;
  a record without it is an older telecom, and that pair goes by age. A session renamed after it
  had run publishes `formerly` (only a word it held itself: a fork copies its parent's entries),
  shown on the board, in full briefs and in its join entry.
- **Numbers.** With `PI_TELECOM_NUMBERS=1`, `pickCallsign` starts at a two-digit number derived
  from the random end of the session ID and advances until it finds a free address. The number
  is the existing `callsign` string. The wire, collision checks, reload handoff and persistence
  all use it directly. A fork ignores inherited addresses in this mode. Children take their own
  numbers and still publish `parent`. Explicit and saved addresses retain priority.
- **Attribution.** A brief gives each peer one address. The board keeps human session names
  and short IDs for disambiguation. Models sometimes copied the ID into an ownership table
  even when told to omit callsigns. The static tool description reserves addresses and IDs
  for coordination and suggests project roles for ownership, even on omp runs without a brief.
  Telecom doesn't filter output. An issue number can match a session number.
- **`recent`** keeps `RECENT_CAP` edits inside the repository and `RECENT_OUTSIDE_CAP` outside,
  counted apart: `checkoutsOf` reads the former, and notes written elsewhere must not push them
  out.
- **Session names.** `Runtime.nameSession` names the pi session `» <callsign> · <task>` when a
  run ends, on the heartbeat and on `/telecom name` (never on every `status`: each change is an
  entry in the session file). A name starting with neither `AUTO_NAME_MARK` nor
  `OLD_AUTO_NAME_MARK` (`📡 `, before 0.11) is the human's and is never replaced; `publish` leaves telecom's own name out of `Presence.name`, which peers address
  a session by. Without a task (after a restart) the name keeps the task it had. Off with
  `PI_TELECOM_SESSION_NAME=off`; never for subagents.
- **The task.** `Runtime.persistTask` writes a `telecom-task` entry (`task`, `at`, `session`,
  `explicit`) when a run ends and on the heartbeat, only when the task or its provenance changed:
  each write is an entry in the session file. `connect` restores the session's own entry
  (`rememberedTask`; a fork inherits its parent's and starts without a task) unless a reload
  handoff carries one, with its `taskAt`, and does not log it again.
- **A task set on purpose is replaced by no prompt** (`taskExplicit`: `status`, a team task;
  `turns.ts`, `taskFromPrompt`). It is the agent's account of its work and a prompt is a guess at
  it: every prompt that replaced one in real sessions was the human talking to a lead. The agent
  sets it again when its work changes, and `staleTaskHint` points to it on a later path claim. A
  task taken from a prompt is replaced by the next prompt, unless that is one word, a short
  question, or a short go-ahead (`CARRY_ON`).

## The wire

- **Shared directory** (`transport.ts`): `presence/<session>.json`, `inbox/<session>/<seq>-<id>.json`
  and `log/<session>.jsonl`. Each presence and log file is written only by its owner; every write
  goes to a temporary name and is renamed. Older sessions ignore files they do not know.
- **Liveness** is the process table, not heartbeats (`readStartTicks`; `jobRuns` for a claim's
  process, where a zombie counts as exited). An unreadable `/proc/<pid>/stat` (for a
  reason other than the process being gone) falls back to signalling the pid: reading it as death
  made every sweeper unlink a live record. A child record that fell `CHILD_SILENT_MS` behind
  another record of its own process is gone (children share their host's pid; `hostBeats`); a
  suspended process falls behind as a whole, so its children stay.
- **Pauses.** A machine that slept makes every timestamp old at once. `tick` notices a late tick
  (`PAUSE_MS`) and shifts this session's claims by the time lost before it writes its record
  (`afterPause`); for `WAKE_SETTLE_MS` a waiter counts an expired claim as held until its holder has
  written a record since (`Runtime.awakeSince`, `holdsOf`). Either half alone hands the lock of a
  job that slept too to the next in line, whichever session wakes first.
- **Unread inboxes outlive a crash** (`UNREAD_INBOX_KEEP_MS`): the sweep removes a dead record, never
  the inbox with it, since its senders were told the message was sent.
- **One session, two processes.** `connect` backs off before it writes anything when a live record of
  its own id belongs to another pid; `refreshTeam` settles two that started at the same moment.
- **Departures are debounced** (`settleDepartures`): a live record can be missing for a moment.
  A session that leaves on purpose writes `presence/<session>.left` first (`markLeft`), so its
  departure counts at once though its process lives on (`/telecom off`, `/new`, a finished
  subagent). `connect` removes the mark; the sweep removes marks older than a minute.
- **Envelope kinds:** `message`, `broadcast`, `ask`, `answer`, `event`. Draining checks the
  recipient; answers and withdrawals are matched to the session involved in the ask. Optional
  fields, each ignored by older peers:

  | on | field | meaning |
  |---|---|---|
  | `ask` | `async: true` | the asker is not waiting (every ask this version sends); without it, an older peer's blocking ask |
  | `message` | `triggerTurn: true` | an explicit `/telecom run` task from a human |
  | `message` | `defer: true` | sent with `interrupt: false` |
  | `message`, `answer` | `unblocks: true` | ends the recipient's declared wait on the sender |
  | `message` | `group` | the callsigns of every recipient of a `send` to several (`to` and `cc`) |
  | `message` | `cc` | those of them sent it as a copy, to know rather than act |
  | `message` | `fyi: true` | this copy is a `cc` (of a `send`, or of an `ask`, which its text then says): delivered `passive`, never deferred, and it ends no wait |

- **Event topics:** `file.changed`; `claim.contested` (`lane: true` when the edit was in another
  checkout and nothing was held back); `claim.released` (also sent to peers queued for a released
  lock; each recipient gets only the patterns it was held back by or stands in line for, and a
  receiver ignores locks it is not in line for, since older senders name every pattern);
  `ask.withdrawn`. `claim.released` carries `expired: true` when a path claim lapsed.

## The loop

`tick()` in `lifecycle.ts` runs every 500 ms, `unref`'d, and never throws (a throw from a timer
would crash the host). In order:

1. Leave if pi disposed the runtime.
2. Drain the inbox, then take locks released in it (`waiting.afterDrain`: the latest release per
   lock, by send time, names who freed it). Then deliver what was held for a summary
   (`releaseHeld`) and look at the processes this agent waits for (`checkJobs`).
3. Write our record again if its last write failed.
4. Publish the step if a tool call has run longer than `STEP_PUBLISH_AFTER_MS`.
5. Every 2nd tick, refresh the team: repair our own record, detect the same session open twice,
   resolve callsign collisions, notice joins and leaves. A record missing from one refresh is
   departing and still present; it is gone once missing a second time, its process is dead, or it
   left on purpose. The result is `rt.present`, which briefs (`presentNow`), the footer, the
   widget and lock lines go by; `rt.peers` is the last raw read. A busy, already-briefed model is
   told of joins and leaves as a passive brief update. Then `waiting.refresh`: settle lock races
   against this refresh's read only, hand freed locks on, and wake declared waits against the
   debounced team.
6. Flush pending change notices; write our log file if something was logged; expire asks;
   re-send wake-ups no model turn answered (`checkWakes`).
7. Heartbeat every 15 s (`PI_TELECOM_HEARTBEAT_MS`, on its own clock): release claims whose
   process exited (`releaseExited`), keep claims with something behind them (`holdClaims`), expire
   claims, re-read the branch, sweep dead records, and at most every 10 min the log files of
   sessions gone longer than `LOG_RETENTION_MS`.

The footer is set only when its text changes: every `setStatus` redraws the TUI.

## Delivery to the model

`inject` modes:

| mode | used for | when busy | when idle |
|---|---|---|---|
| `wake` | direct messages, answers to this agent's asks, a lock handed to a waiter, news of a teammate it declared it waits for (its run ended, it left, it stalled), a wait cycle whose members all stalled, the exit of a process a claim is tied to (one notice per heartbeat) | steered in | starts a turn (wake-limited) |
| `wake-always` | asks and explicit human team tasks | steered in | starts a turn |
| `passive` | `cc` copies of a `send` or an `ask`, notices, broadcasts, claim news, a lock released when its grace after an exit ran out, mid-run team updates, an ask that expired or whose peer left, an answer to no ask this agent knows | read by the run's next model call; a run that is ending ends (`PASSIVE_DELIVERY`; steered in on omp) | appended, no turn |
| `later` | broadcasts about paths away from this agent's work | held for the next run | held for the next run |
| deferred | a direct message sent with `interrupt: false` | held to the end of the run (`agent_before_settle` entries, `continue: true`), or `wake` at `agent_settled` | delivered as `wake` |

- `later` messages ride with the next run's brief (`takeLater`); ones held longer than
  `LATER_FRESH_MS` are cut to a line. On leaving they go to pi's queue (`deliverAs: "nextTurn"`).
- A `wake` or `wake-always` that starts a run is owed a model reply (`message_end` from the
  assistant). Unanswered, `checkWakes` re-sends it with `triggerTurn` at `WAKE_RETRY_BEATS`,
  publishes `unreadSince`, then tells the human once.
- **While pi summarizes between runs** (a manual `/compact`, a `/tree` summary) it is not idle, yet no
  run will read a message: sent then, a `wake` was appended without a turn and `checkWakes` never knew
  of it. `inject` holds everything from `session_before_compact`/`session_before_tree` until
  `ctx.isIdle()` (`noteSummarizing`, `releaseHeld`). pi has no event for a cancelled `/tree`, so the
  end is read from `isIdle`, not from an event. omp reports idle there and waits by itself.
- **Human commands.** `/telecom run <prompt>` targets this session and its repository team.
  `/telecom off` stops the loop, releases claims and withdraws open asks; `/telecom on`
  reconnects. `telecom-enabled` entries persist the override on the active session branch. Tools
  and hooks stay registered, with their static definitions, while disconnected.
- **Addressing by path** (`ownerOf`): `send`/`ask` with `paths` and no `to` go to the one agent
  claiming them (this checkout first, then other lanes), else the latest to change a file there.
  Several claimants, or none, is a refusal with the exact calls.

## Asks

- **Asks never block.** `askAction` delivers the ask (`async: true`), tracks it in the ledger and
  returns. The answer arrives as a `reply` message (`wake`), named by the ask's text. When the ask
  expires (`timeoutSec`, default `PI_TELECOM_ASK_TIMEOUT_MS`) or its peer leaves, the asker gets a
  `passive` notice, and a later answer still names the ask.
- An ask goes to one agent. Several in `to` are refused with the call for each and the `send` that
  reaches them all: after that refusal agents mostly asked one of them, or sent to all, which
  leaves fewer agents owing an answer than an ask to each.
- Over a `/reload`, open asks are parked with their deadlines (`asyncOpen`/`restoreAsync`) and
  ended ones with them (`lateCandidates`).
- The session always publishes `waitingOn: []`, so a peer on telecom 0.8 or older knows its
  blocking ask closes no cycle here; such a peer's ask comes without `async` and reads "they are
  blocked until you reply".
- An ask to a parent stuck in a foreground subagent run is refused (`blockedOnMe`): it reads
  nothing until the asking run ends.
- Blocking asks, with their wait-for graph, cycle interrupts and messages held for the answer,
  were removed: two in a thousand messages used them in a day of a nine-agent team.

## Locks

- A claim pattern starting with `@` is a lock (`glob.ts`, `isResource`): it matches no path,
  overlaps only the same name (without case), and binds across lanes. Older peers read `@cargo`
  as the path `<checkout>/@cargo`, which matches no real file.
- **The line.** Claiming a held lock joins its line (`queued`: `{ pattern, since }`, a past time;
  a forged `0` or future `since` is dropped). With `queue: false` it is refused, and then several
  locks are all or none (one already held is still renewed). With a line, a claim that takes some
  locks and waits for the rest says so once per context, with the release call. A lock the
  claimant holds live is never in conflict, whoever is in line.
- **Handing on.** When a lock frees (release, departure, expiry), the first responsive waiter
  claims it; simultaneous claims keep the earlier `since`, then the lower id. Holder and first in
  line are read from the debounced team (a departing holder still holds, a departing waiter keeps
  its place), but a race is judged only against records actually read: a departing record shows
  the claims it had before it released and left, and must never take the lock back.
- **Passing on** (`release` with `to`). The release publishes `handing: [{ pattern, to, at }]` in the
  same write that drops the claim, so no refresh sees the lock free without it. `nextInLine` puts that
  session first while it stands in line and responds, for `HANDING_MS`. Only a session in line can be
  named: one that did not ask would hold a lock it does not know of.
- **Stepping back** (`claim` with `behind`, `stepBehind`). The agent sets its own `queued` entry's `since`
  to just after the named waiter's, before the lock is checked (or the first in line for a free lock would take
  it). Places are only ever times, so older telecoms follow the new order, and a place only gets later:
  nobody gets ahead this way, and nobody moves another session.
- **Slots** (`Claim.slots`, `QueueEntry.slots`). The smallest number among the holders and the
  claimant counts (`fitsBeside`), absent being one, so nobody shares a lock with an agent that did not
  agree to. `lostRaces` admits claims in order while they fit. The line stays strictly first come,
  first served. A holder that renews a lock others share cannot take its slots back.
- **Losing a race.** The loser re-queues at its old place (its queue `since`). If it already
  believed it held the lock (a wake-up or its claim's result said so), it is told, passively.
- **Lifetime.** Claiming again renews a live lock and keeps its `since`; after expiry it is a new
  claim. Edits never renew a lock. `holdClaims` keeps from lapsing, up to `LOCK_BUSY_MAX_MS` after
  the claim: a busy holder's locks (a lock guards a job, and the job outlasts the TTL); any claim
  made with `pid` (`Claim.pid`/`pidStart`) while that process runs; and every claim of an agent
  whose declared wait is on a teammate at work (`atWork`: waiting makes no edits to renew them) or on
  a process of its own. The bound counts from `renewedAt`, the last time it was claimed; `since`
  stays, as it decides races. A busy agent's path claims are not held: edits renew them, those made
  with a shell command included.
- **A process exits** (`releaseExited`): its claims are released, except that a busy holder's
  lock is untied and kept for `Runtime.exitGraceMs`, so the next job's claim keeps it
  (`Runtime.exitGrace`, ended by any claim or release of it).
- Releasing a lock no longer held is a no-op that says so, like a release with nothing held.

## Declared waits

- `status` with `waitingFor` declares a wait (`blockedOn`, with `blockedSince` for the board's
  "Waiting on you"). It is separate from `waitingOn` (older telecoms' blocking asks). A `status`
  without `waitingFor` keeps it; `[]` clears it.
- **It ends** on a message or answer with `unblocks`, a lock handed over by the awaited holder
  (taking a lock ends the taker's wait on whoever held it), or the teammate leaving. Never by a
  guess: ending a wait because the waiter "got to work" after a message ended real waits.
- **It wakes** when the teammate finishes a run (seen busy, then idle, or idle since a later time than
  before: a run can fall between two refreshes) or leaves (not on a new task: progress reports
  woke waiters for nothing), and once per stall when the teammate has `unreadSince` or stays idle
  `STALE_WAIT_BEATS`. A finished run that messaged the waiter (`lastHeard` after `busyFrom`) wakes
  nothing more. While a job the teammate started still runs (`Claim.pid`, `hasLiveJob`), its run's
  end and its idleness are neither: the work goes on, as `atWork` counts it for claims.
- The first message from the awaited teammate that leaves the wait in place carries
  `stillWaitingNote`, once per declared wait (again after a new declaration or a compaction).
- **A process** (`waitingFor: ["pid:48211 develop CI"]`, published as `jobs`, the words as `note`): one that no
  longer runs is left out and named in the result, and the rest of the call stands (refusing it lost the
  new task of calls made seconds after a short job ended). `checkJobs` looks at it on every
  tick, and its exit is a `wake`, told in one notice with the claims that process kept
  (`releaseExited`). While it runs, the agent counts as at work for whoever waits on it.
- **Cycles.** `declare` names a closed cycle once per cycle (`cyclesTold`). A cycle is told again
  only when every member has been idle `CYCLE_STALL_MS`, once per stall, as a `wake`: working
  agents resolve one by themselves.

## What a record shows, and the guard

- **Live state.** A record carries `stateSince` (when it last went idle ↔ busy) and, while busy,
  `step` (`{ tool, since }`: the oldest tool call still running, published once it has run
  `STEP_PUBLISH_AFTER_MS`, cleared at its end). Both are optional and display-only: the board and widget show
  `busy · bash 14m` and `idle 12m`, and `stateHint` names a step older than `LONG_STEP_MS`.
  Briefs show the bare state: times are never brief news. `unreadSince` and `asksOwed` are
  optional too (`unread 20m`, `owes 3 asks`; `stateHint` says the session may be stuck, or to
  expect a wait).
- **Which files a call names** (`targets.ts`). pi's tools say it in `path`. omp's `edit` takes a text in
  one of several grammars and may change several files: one held back holds the call back, and each is
  announced from the result's per-file details. The `path` omp guesses from such a text is ignored (it
  takes a TOML table for a file).
- **Shell commands are observed, never held back.** `tool_call` notes a stamp (inode, size, mtime) of
  the files the command mentions and of this agent's literal claims; `tool_result` compares them.
  A changed file is recorded as an edit, unless a peer reported changing it since the command
  started. No git process, no parsing of what a command does, and nothing at all without a teammate.
  A claim that covers the file gives a note after the fact.
- **A partial read** of a file a peer changed unseen leaves the view `tainted` (`taintedBy:
  "partial"`): its bytes are current, so an `edit` is fine, and a whole-file `write` waits until the
  ranges read (`Pages`) cover the file. `/tree` taints every view a peer change lies under
  (`markRewound`), since which reads stay in the context is not told.
- **A claim's block and its retry** are told apart by the model's turn (`turn_start`, `nextTurn`): two
  edits in one message were both written before the first refusal could be read.
- **The guard's one-time parts** (a lane note, telling a lane claim's owner) are proposed by the
  verdict and committed in `tool_result` only when the call succeeded, so a blocked or failed
  call does not use them up. A claim that blocks is told at once. An advisory match (another
  lane, an unresponsive owner) never hides a binding claim later in the scan. A lane claim's note
  is told as often as its owner is (`laneClaim`: once per file and `CONTEST_WINDOW_MS`), and
  carries the owner's own change to its copy when there is one, so `checkLanes` does not say it
  again in the same call (`said`).

## The team log

Each session logs what teammates need later (`log.ts`): joins and leaves (not for subagents; a
reload is neither; a provisional session joins when it settles in), task changes, broadcasts,
claims, releases and expiries. A lock claim is logged once its races settle; a renewal is not
logged; a lock handed on is logged by its taker (`took @cargo after alpha released it`), a lost
race by its loser. Direct messages, asks
and answers are private and never logged. `telecom({ action: "log" })` and `/telecom log` show the
newest `LOG_SHOWN` entries in this repository, oldest first. A full brief ends with `LOG_HINT` when
another session has logged. The file is rewritten whole on the tick, bounded to `LOG_CAP`; a
departed session's entries are read for `LOG_RETENTION_MS`.

## Briefs and the board

- **Full, then changes.** A full brief goes out once, and again only when `fullAt` is 0 (a
  compaction, a callsign change): everything told since is still in the context, so a timed
  repeat only spends tokens. `BriefState` stores what the model was TOLD, so held-back news is
  reported once the unit is near again; `holders` (current, per claim) decides which claims a departure frees.
- **Many agents.** Up to `DESCRIBE_ALL_UP_TO` other units (a top-level agent with its subagents
  folded in), a brief describes everyone. Beyond that it describes only units that touch this
  agent's focus (`Focus`: `awareness.focusPaths()` and the sessions it messaged with in the last
  `CONTACT_NEAR_MS`); the rest share a roster line. Updates hold back a far unit's task, lane and
  new claims, but always report joins, departures, callsign changes and releases of told claims.
- **Caps.** A brief shows at most `BRIEF_CLAIMS_SHOWN` claims and `BRIEF_TASK_SHOWN` characters
  of a task, pointing to the board, which shows both whole. A teammate's claims in one folder
  name it once (`compactPatterns`: `a/b/{x.ts,y.ts}`, itself a pattern for those files); an
  agent's own block shows its claims as made, since `release` takes those.
- **Locks are not update news.** Taking and releasing a lock is never told (whoever needs one
  learns its holder by claiming it); a teammate queuing for a lock this agent holds is.
- **Moves.** An update made only of moves (a near unit's new task or lane, where `workplace` is
  the checkout of its newest in-repository edit) waits up to `TASK_ONLY_HOLD_MS` for other news,
  and a unit that moves back meanwhile is no news. A unit's lanes are a set (`laneTexts`: every
  checkout of its recent in-repository edits), and only a checkout not told before is a move:
  agents edit notes in one checkout and code in another by turns.

## The tool result

- **Text for the model, facts for the rest.** Every `telecom` result carries the text the model
  reads (`content`) and the facts behind it (`details`, which `structuredContent` equals: rule 10),
  typed per action in `tool.ts` (`StatusDetails`, `SendDetails`, `AskDetails`, `ClaimDetails`,
  `ReleaseDetails`, …). Providers send only `content` to the model, on pi and on omp. On pi, a
  codemode script gets `structuredContent` in place of the text (the tool declares `outputSchema`),
  and what the script prints does reach the model. So `details` hold facts only: no guidance, no
  how-it-works, and never the agent's own words said back (rule 9). `outputSchema` stays
  `{ ok, ... }`: codemode writes it into its own tool description, which every such session pays for.
- **The transcript draws the facts.** `renderResult` builds the rows the human sees from `details`
  (`factRows`): ✓ what was done, ◌ a lock waited for, ! news (a lane overlap, a lost race, each kind
  of pattern not claimed, a teammate that waits for this agent, a wait cycle). The text written for
  the model is never parsed: expanded, it follows word for word, muted, so its wording can change
  without breaking the view. Where both say the same sentence (a lane overlap, a claim held back),
  they share one formatter (`laneOverlapText`, `overlapClause`).
- **Old results.** A session draws its saved results again, including those an older telecom wrote
  without these facts. Each action's rows need a field older results lack (`sent`, `hint`, `task`,
  `claimed`, `claims`; a reply or a broadcast had all it needs already); without it, the text is
  shown as it is, muted. Nothing is guessed from it.
- **One look.** No backgrounds. A header is bold and in `HEADER_COLOR`, and a teammate's name is in its
  own colour wherever it is mentioned (`Runtime.knownCallsigns`), out of the colours the theme at hand
  draws apart (`agentPalette`). What came of it hangs from it on branches (`tree`) and is quieter,
  a subagent's quieter still. Marks such as 📡 and ⚠ are for the model's text and are taken off
  on screen (`unmarked`): an emoji's width differs by terminal, which breaks the rails. Long text
  folds by screen rows.
- **The board and the log** are the answer the call asked for: their text is the view, styled
  (`styleBoard`, `styleLog`). The board's text is read back into agents and their details, so a
  change to its line forms in `board.ts` needs the same change there; an unknown line is kept as it is. A failure shows its text whole: a refusal says what to do next, for the human too.
