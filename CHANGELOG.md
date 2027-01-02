# Changelog

All notable changes to `@justar_96/pi-telecom`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.13.0] - 2027-01-02

Run `/reload` in every open session after updating.

### Added

- **Numeric addresses:** with `PI_TELECOM_NUMBERS=1` a new session gets a two-digit number instead of a
  word, and so does each subagent. Numbers and words work side by side in one team.
- **Let a teammate go first:** `claim` with `behind: "golf"` moves this agent right after golf in a lock's
  line. Agents settled whose turn was next by message, and could only step back by leaving the line.
  An agent moves only itself, and only back.
- **Say what a process is:** `waitingFor: ["pid:48211 develop CI"]`. The words show on the board and in the
  notice when it exits.
- `npm run audit` counts waits that named a process which had already finished.

### Changed

- **A wait for a process that has finished is no longer refused.** The refusal lost the call's new task and
  its other waits. They are kept, and the result says which process is not running. A `pid:` without
  a number is refused with the form to use.
- Agents are asked to keep session addresses and ids out of commits, pull requests, code, docs and context
  files, and to describe work by task or path. A team brief gives each peer one address; the board still
  shows names and ids.

### Fixed

- An agent that lost its callsign to another session in the middle of a run is told at once. It went on
  using the old one, which another agent answers to.

## [0.12.0] - 2026-12-27

Run `/reload` in every open session after updating: an older one does not know shared and passed-on locks,
and could take one out of turn.

### Added

- **Files changed with a shell command count as edits.** Agents make most of their edits with `sed -i` or
  a script in a command, and telecom saw none of them: claims expired under agents at work in them, and
  no teammate was told. The files a command mentions are now compared before and after it. A changed one
  renews its claim, shows on the board, gives change notices and is known to the edit guard. A command is
  never held back; one that changed a file inside a teammate's claim gets a note, and the owner is told.
- **Wait for a process without polling:** `status` with `waitingFor: ["pid:48211"]`. The agent ends its
  run and is woken when its build, or a `gh run watch`, exits. Meanwhile its claims stay, and teammates
  waiting for it are not told it has finished.
- **Pass a lock on:** `release` with `to` gives it to one teammate in line, whoever stands before it.
- **Share a lock:** `claim` with `slots: 2` lets two agents hold it at once, when both say so.
- `npm run audit` takes `--since` and `--until`, reads oh-my-pi's sessions too, and counts lock waits,
  shell edits, and claims that expired although a command wrote inside them.

### Changed

- Paths are read as pi's tools read them since 1.11: a leading `@` belongs to the name, as in
  `@types/node.d.ts`. It was dropped, so such a file was confused with `types/node.d.ts`.
- Folded blocks name the key that expands them.
- A claim is kept for up to 12 hours after it was last claimed, not after it was first claimed: an agent
  that kept one lock across many jobs lost it in the middle of one.
- Live tests run on Claude Sonnet 5.6 and GPT-6.2 Sol only.

### Fixed

- **Messages lost.** What a crashed session had not read was deleted; it is delivered when the session is
  resumed. A session opened in a second terminal took messages meant for the first. A message that
  arrived during a manual `/compact` never woke the agent.
- **Locks handed on too early.** After the machine slept, a lock went to the next in line although its
  job was still running.
- An agent waiting for a teammate is woken when a very short run of it ends. One that began and ended
  between two looks at the team, a second apart, was missed, and the wait went on.
- Reading part of a file a peer changed no longer clears the way for overwriting all of it.
- Two edits to a claimed file in one message: the second went through as if the agent had insisted.
- A relative claim still guards the worktree its owner was editing after a `/reload`.
- After going back with `/tree`, an agent is briefed again, and must read what a peer changed again.
- Agents a claim held back are told when it expires, as the guide said.
- The same path claimed in two worktrees is two claims. The second was dropped without a word, and
  claiming or releasing one replaced or released the other.
- A claim made through a symlink inside the repository guards the file it leads to.
- In oh-my-pi, edits in its default format and edits of several files are checked and announced; before,
  the guard did not see them.

## [0.11.0] - 2026-12-17

### Added

- **`ask` takes `cc`.** A question to one agent can copy the teammates who should know of it. A copy
  says who answers, never wakes anyone, and the answer comes to the asker alone. Agents wrote this in
  every long session, were refused, and wrote the question out again.
- The live widget shows whom each agent waits on, and how many agents are busy.
- `docs/guide.md`: the full reference. The README is now a short introduction.

### Changed

- **A cleaner look, drawn as a tree.** What came of a call hangs from it on branches, one per
  recipient, claim or reason. On the board this agent comes first, each agent's task, waits and claims
  line up under it, and subagents hang from their parent. A team update is grouped by agent. Headers
  are bold and coloured, and what hangs from them is dimmer.
- **No filled blocks.** Messages and calls have a thin coloured edge and no background. A teammate's name
  has its colour wherever it is mentioned, message text included, and the colours are picked from those
  the theme draws apart: in some themes one agent in four looked like plain text.
- No emoji on screen: panels, the widget and the footer say `telecom` in words, and a session telecom
  names is `» alpha · <task>`. Sessions named by an older version are still renamed. The text the
  model reads keeps its marks.
- Long text folds by screen rows, not by lines: one long paragraph no longer fills the screen.
- Paths under the home folder show as `~`, and the widget shows the end of a long claim, so it no
  longer pushes the task out of its row.

### Fixed

- **Telecom loads in omp 19.7 again.** omp no longer lets an extension import pi's `pi-tui`, so telecom has
  its own text and key handling (`src/term.ts`). The `/telecom` panels also follow omp's new key bindings.
- A path claim's expiry notice says there were no *edits* inside it, which is what is measured. It said
  "no activity" to agents that had been running commands there.
- `npm run audit` no longer stops on a call whose `paths` was written as one string.
- `npm run e2e:cache` reads Google's requests. It found no messages in them and passed without
  comparing anything; a request it cannot read now fails the check.

## [0.10.1] - 2026-12-15

### Fixed

- **News no longer makes a run take another turn.** A `cc` copy, broadcast, notice or team
  update that reached a busy agent was steered into its run. One that arrived while the model
  wrote its last reply made pi run one more turn to read it, re-reading the agent's whole context,
  usually to make no tool call. Such news is now context: the run's next model call reads it, and
  a run that is ending ends. A message to act on still steers in. omp is unchanged.

### Added

- `npm run audit` counts news that reached an agent between runs and the turns that followed it
  that nothing else asked for, with what those turns did and the prompt tokens they read.
- Live scripts stop with exit 2 when a provider refuses for a usage limit, as for a quota.

## [0.10.0] - 2026-12-11

### Added

- `send` takes `cc`: teammates who only need to know. A copy never wakes its reader or ends a wait.
- `npm run audit` reports what runs started by a message did, and how often `send` uses `cc`.

### Changed

- The reply hint and tool guidelines point FYIs and replies to several teammates at `cc`;
  `interrupt: false` is for a request that can wait.

## [0.9.4] - 2026-12-05

### Changed

- **The transcript draws a `telecom` result from the facts the call returned, not from the wording
  of its text.** The rows a human sees were cut out of the English written for the model, so a
  change of wording there could silently break the view. Each action's result now carries those
  facts (`details`), and the text is never parsed. Folded rows are shorter in a few places: a
  claim held back by a teammate, a teammate that waits for this agent and a wait cycle show the
  fact, and the call that resolves it is in the expanded result; each kind of path a claim left
  out has a row of its own; a reply that went as a message says so in one row. Expanded, a result
  shows its rows and then the whole text the model read. Results saved by an older version show
  their text as it is.
- A script that calls `telecom` (pi's code mode, omp's eval) gets these facts in the result:
  whom a message reached and how, what a claim took, renewed, queued for or left out and why, whom
  a release told, and what a `status` did to the task and the waits. The text the model reads
  directly is unchanged.

## [0.9.3] - 2026-12-01

### Changed

- **A task set with `status` is replaced by no prompt.** It gave way to a prompt of 10 words or
  more once it was 30 minutes old. In real sessions every such replacement, from half an hour to
  half a day after the status was set, was a human talking to a lead ("what is the progress?", a
  pasted report), and that became the lead's task in every teammate's brief, the board, the log
  and the session's name; short replies then replaced it freely. A status (and a `/telecom run`
  task) now stays until the agent sets it again. A task taken from a prompt is replaced as before,
  and a path claim made later still points to a task that may be stale.
- A teammate's claims in one folder name it once on the board and in briefs
  (`apps/admin/src/components/{a.ts,b.ts,c.ts}`). An agent claiming file by file repeated each
  folder's path for every file. What is shown is a pattern for exactly those files. An agent's
  own block shows its claims as it made them, which is what `release` takes.
- A claim for several locks that takes some and waits in line for the rest says so once per
  context, with the call that frees what it took. A job that needs them together otherwise holds
  locks it cannot use yet, and whoever needs only those waits behind an idle holder.

### Fixed

- **A worktree can be claimed whole by its path.** `claim` with the absolute path of another
  worktree of the repository was refused as a claim outside the repository that overlaps a
  checkout. It is now that worktree (`. (in <worktree>)`), as a path inside it always was.
- An agent waiting for a teammate is no longer woken, or told the teammate has stalled, while a
  job that teammate claimed with `pid` still runs. The end of the run that started the job is not
  the end of the work; the run that follows the job's exit wakes the waiter.
- Releasing a `@lock` this agent no longer holds (lapsed, released on process exit, or already
  released) is now a harmless no-op (`you do not hold @… — nothing to release`), instead of a
  refusal listing unrelated path claims. Path releases that match nothing still fail.

## [0.9.2] - 2026-12-01

### Changed

- **`queue: false` takes several locks together or not at all.** A claim for a lane and its
  runtime that found one of them held took the other and was told so; each time, the agent
  released it seconds later and claimed again. Now the free lock is left free, and the refusal
  names it and gives the call that takes it and waits for the rest. A lock the agent already
  holds is still renewed, paths in the same call are still claimed, and with a line to stand in
  (the default) nothing changes.
- An edit inside a claim made in another worktree is noted once per file (every 10 minutes at
  most, as often as the claim's owner is told), not on every edit. When the owner has also changed
  its copy of the file, the one note says so, instead of two notes naming one teammate, one file
  and the same call.
- A claim that overlaps several of a teammate's claims in another worktree names them in one
  clause (`"e2e/**" overlaps 4 of charlie's claims in worktree …: "a", "b", …`), not one clause
  each with its note and the worktree's path.

### Fixed

- **A lock taken by an agent holding many claims is seen by its teammates.** A record's claims
  were read up to the first 32, in the order they were made, and nothing limited how many a
  session could make: an agent holding 33 path claims took two locks no teammate saw, and one of
  them was claimed again from under it, so two gates ran on one machine at once. A session now
  holds at most 128 claims; one past that is refused, with the advice to release what is finished
  or to claim a folder in place of its files. A record carries its locks first, so teammates
  still on an older telecom see them too (they still miss path claims past the 32nd).
- **A released lock is told only to those in line for it.** A lane and its runtime released in
  one call told an agent in line for the lane "alpha released @runtime — You can work there now",
  about a lock it never asked for and did not hold; so did a release read just after the agent
  had taken the lock. Each teammate now hears only of what it waited for, and a lock it is not in
  line for is no news.

## [0.9.1] - 2026-11-28

### Changed

- **A shorter board.** Claims bound to one worktree name it once (`claims: in feature-x: a, b`)
  instead of `(in feature-x)` after every path; a file changed in another worktree is named by
  its folder; the agent's own block leaves out what it changed itself; and the lock list is headed
  `Locks:` without re-explaining the line. On a live three-agent board this cut a quarter of the text.
- A `send` to several says "Each sees who else got it" once per context, not on every send.
- The transcript shows a `reply` without its ask handle until expanded; the result names the peer.

### Fixed

- **A claim tied to a process wakes its idle holder when the process exits.** The notice was
  passive, so an idle holder slept on with its job finished until a teammate happened to message
  it; in one six-agent team that left finished jobs unreported for over an hour in a day. The
  exit notice now starts a turn, within the wake limit; a busy holder still gets it inside its
  run. Processes ending together are one notice and one wake-up. A lock kept for a next job that
  never came is released with a notice that wakes nobody: the exit already said so.
- A lock or path claimed again without a `pid` keeps the process it was tied to only while that
  process runs. After an exit it was kept anyway, so the result said "renewed for another
  120 min" and the next heartbeat released it for the old exit two minutes later.
  A renewal tied to a running process now says so (per path, when only some are), and a claim
  whose process had already exited says that, since no notice will follow.
- `ask` naming several agents (`to: "alpha, bravo"`) is refused with the call for each, and the
  `send` for one message they all read, instead of "no live agent answers to \"alpha, bravo\". In
  this project: alpha, bravo". Names are resolved as `send` resolves them: duplicates, the caller
  and a stray comma fall away, so one agent left is simply asked; `send` takes `"bravo,"` too.
- `reply` with the handle of the agent's own ask goes to that ask's peer as a message, instead
  of being refused as an unknown inbound ask (or, with `to`, sent as an answer the peer was not
  woken for). It works after a `/reload`, and a peer that left is named, not its session id.
- The wake-limit note says "wake-ups", not "peer wake-ups": a finished job, a lock handed on
  and news of an awaited teammate count toward the limit too.

## [0.9.0] - 2026-11-20

### Changed

- **An ask never blocks.** `ask` returns at once, and the answer arrives as a message that wakes
  the asker, named by the question; with none within `timeoutSec` (now 1800 s by default, at most
  3600 s, `PI_TELECOM_ASK_TIMEOUT_MS`) or when the peer leaves, the asker is told without a turn,
  and a later answer still arrives. The `wait` parameter is gone. Over a day of a nine-agent team
  two asks in a thousand messages waited for their answer; the wait needed a wait-for graph,
  cycle interrupts, messages held back for the answer, and refusals for cycles through
  subagents, all of which are removed. Sessions publish `waitingOn: []`, so telecom 0.8 and older
  know their blocking asks close no cycle here; their asks still arrive, shown as blocking.
- **A declared wait ends only when told:** a message or answer with `unblocks`, a lock handed over,
  the teammate leaving, or `waitingFor: []`. It no longer ends because the waiter got to work
  after hearing from the teammate, which ended real waits and sent "Your wait … ended" notices.

- Telecom's own notices explain a mechanism once per context (again after a compaction), not
  every time. A peer's message ends with how to reply only the first time; a lock handed on says
  only how to release it after the first; news of a teammate an agent waits for (with the call that ends the wait), and a lock kept after
  its process exited are a line or two after the first; a message to several says how to answer
  all of them once on its own.
  In a day of a nine-agent team, the reply hint alone was 904 repeats.

- Live tests and docs use Claude Sonnet 5.5, GPT-6.1 Terra and Gemini 4 Neon
  (`scripts/lab-models.mjs`); the README screenshot was captured again with the first two.
- `e2e:live`, `e2e:cache` and `e2e:matrix` stop with exit 2 when the provider cannot serve a
  model (quota, credentials, overload) instead of failing every check after it, and the matrix
  names explicitly given models by their lab.

### Added

- Paths outside the repository can be claimed by their full path or `~/…`, resolved through
  symlinks as the edit guard resolves paths. Teams keep plans, notes and scripts beside the
  repository, and such claims were refused. A path there has one copy, so the claim binds for
  every teammate and overlapping claims there conflict. A claim overlapping a checkout of the
  repository, or through a folder whose name holds glob syntax, is refused; `send`/`ask` with an
  outside path reach its claimant or whoever changed it last.

### Fixed

- One process's exit releases all the claims tied to it together, in one notice. Each claim
  asked on its own whether the process still ran, so a process dying between two checks had one
  claim released at once and the rest a heartbeat later.

## [0.8.0] - 2026-11-12

### Added

- Telecom names the pi session after its callsign and task (`📡 alpha · fix the upload test`), so
  `/resume`, the terminal title and pi's notifications say which agent a session is and what it
  last worked on. pi shows a session's first message otherwise. The name follows the task (when a
  run ends, and on the heartbeat), keeps the last task over a restart, and is never put over a
  name the human gave; peers are not shown it as the session's name. `PI_TELECOM_SESSION_NAME=off`
  turns it off.

- The transcript draws what agents write to each other as Markdown, the way pi draws an
  assistant's text: `**bold**` is bold, `code` takes the code colour, and bullets, numbered
  lists, headings, quotes, links and code blocks are styled. This covers a peer's message, ask,
  answer and broadcast, this agent's own `send`/`ask`/`reply`/`broadcast` call, and the answer
  in an `ask` result. Claim patterns (`src/**`) are never read as emphasis, and telecom's own
  notices are shown as written. Display only: the model reads the text as sent.

### Fixed

- Callsigns survive a restart of the whole team. Every `pi` starts in a new session, which took
  the first free callsign before its human resumed the session they came for; the resumed
  sessions found their words held by each other's empty windows, took the next free ones, and
  the team was renamed, so a message to "delta" from memory reached another agent. A new session
  nothing has run in now holds its word only for now (`provisional` in its record, optional on the
  wire) and gives it to a resumed session that remembers it. A session its human named
  (`/telecom name`) keeps that word. Sessions on an older telecom are judged by age, as before.
- A relative claim keeps binding in the worktree its owner edits after the owner writes notes
  outside the repository. A record published its 12 newest edits wherever they were, and where a
  claim binds is read from the ones inside the repository: a dozen notes pushed those out. Edits
  outside the repository now have 8 slots of their own.
- A restart keeps the task. Only a `/reload` carried it over, so a resumed session whose runs
  teammates' messages started (no prompt, no `status`) stood on the board with no task, whatever
  it held. The task is written to the session when a run ends and on the heartbeat (only when it
  changed), and a resumed session starts with it, its age, and whether it was set on purpose. A
  fork starts without one.
- A status set in the last 30 minutes is not replaced by a prompt. A task set on purpose gave way
  to any prompt of 10 words or more, so a lead's status carrying the order of work for the team
  became its human's next long follow-up, typos included, in every teammate's brief. Past 30
  minutes a long prompt replaces it, as before.
- A holder can claim its lock again while others are in line for it. It was told the lock was
  free and the first waiter's, and refused, so a lock could not be renewed for a next job once
  anyone queued.

### Changed

- Claiming a held `@lock` waits in line for it. It was refused with the call to queue, and
  nearly every refusal was followed by that same claim with `queue: true`; agents that skipped it
  negotiated handbacks by message and collided. The result says the lock is not held yet and
  that the agent is woken when it is. `queue: false` refuses instead, as before.
- A busy holder keeps a lock for 2 minutes after the process it was claimed for exits (or the
  claim TTL, if shorter), and is told so at once: claiming it again for the next job keeps it,
  so a build, a test run and the next build no longer hand the lock to the line between each.
  Without that claim it is released when the time is up. An idle holder's lock goes to the first
  in line at once, as before, and path claims are released at the exit.
- `status` and `claim` results are shorter. A `status` result no longer repeats the task (only
  what peers see of one past 400 characters), and how a claim, a lock, a line and a wait work is
  explained the first time it comes up in a context and again after a compaction, where every
  result repeated it. Who waits on the agent is still said on every `status`; the call to end
  that wait once per wait.

- A resumed session that is renamed all the same (a session at work holds its word) says what it
  was called: the board, the widget and briefs show `bravo (was alpha)`, its own brief and a
  notice to its human say so, and the log reads `bravo joined (was alpha)`.
- A session joins the team log with its first run (or when its human names it), and one that
  never did logs no departure. A window opened and closed before a resume no longer fills the log
  with joins and leaves.

## [0.7.0] - 2026-11-10

### Added

- oh-my-pi (`omp`) support. Telecom loads through omp's pi-extension support (`omp plugin install
  @justar_96/pi-telecom`), and omp and pi sessions form one team. On omp, telecom goes idle on
  `agent_end` and busy on `agent_start` (omp has no settle hooks, and a run a wake-up starts skips
  `before_agent_start`), reminds of owed asks through `session_stop`, and offers its tool without
  discovery. `npm run e2e:omp` checks it with real omp processes.

### Changed

- Quieter transcript. Telecom messages and tool calls have no blank rows inside their panels.
  Messages open with a one-line route (`📡 bravo → you · ask · they wait`). Folded, a message
  leaves out the lines written for the model, a team update is one line, and a call shows its
  message on the header row. A claim result shows what was claimed, with the guidance once expanded.
- A short go-ahead ("go ahead", "commit and merge", "yes B is good") no longer replaces the task
  peers see. A short new task ("fix parser bug") still does.
- The "still waiting" line comes once per declared wait, not with every message from the awaited
  teammate. Declaring the wait again, or a compaction, brings it back.
- Claims lapsing close together are told in one notice. Each is still released at its expiry; only
  the notice waits, at most a minute (or a quarter of the TTL), for the others.
- The notice that a declared wait ended is shorter. It names the task only when the task still
  says the agent waits, and no longer offers a ready-made call to wait again.
- A `send` result no longer advises `wait: false` when the recipient is in a long step: that
  advice is for blocking asks.
- `status` no longer reports a wait on this agent, or a wait cycle through it, that this agent
  already answered (`reply`) or ended (`unblocks: true`).

### Fixed

- A claim pattern starting with `!` is refused with the reason: claims have no exclusions, so it
  matched nothing. The other paths are still claimed.
- An ask with a `timeoutSec` above the cap says it was capped.

- End-of-run continuations preserve draft entries proposed by earlier extensions instead of
  replacing their messages or saved state.
- Deferred messages and owed-ask reminders create their own runnable context after a completed
  response. They are processed before final settlement rather than skipped because the previous
  context ended with an assistant message. Aborted and failed runs still do not continue.

## [0.6.0] - 2026-10-26

### Added

- `send` takes several recipients, comma-separated (`to: "alpha, bravo"`). Each gets the message
  once, sees who else got it, and is shown how to answer all of them. A name that answers to
  nobody sends nothing. The envelope field `group` is optional; older peers show a plain message.

### Changed

- `reply` with `to` answers that teammate's ask, and with none of theirs open sends the text as a
  message instead of refusing.
- Team updates no longer report `@name` locks being taken and released, nor teammates queuing for
  a lock someone else holds. Queuing for a lock this agent holds is still news.
- A declared wait that ends by itself (the waiter heard from the teammate and got to work) is told
  to the waiter, passively: who is still awaited, the task peers see, and the call to keep waiting.
- A path claim made 3 minutes or more after the task was set shows the task peers see, once per
  task, with the call to update it.
- Team updates name every checkout a teammate works in, and report a move only into a checkout
  not reported before. An agent editing notes in one checkout and code in another by turns is
  one update, not one per turn.
- A teammate's finished run no longer wakes an agent waiting for it when that run already sent the
  agent a message.
- The note that a declared wait closes a wait cycle comes once per cycle, not with every `status`.
- A leading own callsign (`bravo: …`, `bravo → echo: …`) is dropped from tasks and messages; every
  surface already names the sender.

### Fixed

- `reply` with `to` and no `askId` answered the one open ask even when it came from someone else,
  so the answer went to the wrong teammate.
- The note a claim's owner gets about an edit in another checkout named the editor's starting
  checkout and an absolute path, not the worktree the file lies in.
- A claim on a whole worktree (`/repo-b/**`) made every edit and claim in every other checkout of
  the repository "inside" it, with a merge note to both agents.

## [0.5.2] - 2026-10-25

### Added

- `send` with `interrupt: false` holds the message until the recipient's run ends, instead of
  steering it in mid-run: progress updates and FYIs stop breaking a busy agent's work. The run
  goes on with the held messages, in order, before it stops; an aborted run gets them as an idle
  agent would. An idle recipient gets it at once. The envelope field `defer` is optional; older
  peers deliver such a message as before.
- `send` and `reply` with `unblocks: true` end the recipient's declared wait on the sender at once.
  The envelope field `unblocks` is optional; older peers ignore it.
- `claim` with `pid` keeps the claims while that process runs (a background build or test run),
  and releases them, telling the owner, when it exits. A pid that isn't running makes a normal
  claim. The claim fields `pid` and `pidStart` are optional; older peers see an ordinary claim.
- The board has a "Waiting on you" section (who, for how long, on what), and a full brief names
  who waits on this agent. The record carries an optional `blockedSince`.

### Changed

- A declared wait ends by itself: once the waiter has heard from the teammate and gets to work (an
  edit, a new path claim, or a long tool call other than `telecom`). A message or answer that
  leaves the wait in place says so, with the call to end it. `status` without `waitingFor` keeps
  the wait (`[]` clears it), so restating the task no longer drops it.
- Claims don't lapse while their owner waits on a teammate who is still at work (busy, idle under
  30 minutes, or holding a process claim), up to 12 hours after the claim: waiting makes no edits
  to renew them.
- A wait cycle is told only once every agent on it has been idle for 5 minutes, and it wakes them,
  with the `unblocks: true` call that breaks it. A cycle among working agents resolves by itself.
- The task an agent sets with `status` may be up to 400 characters, and the board shows it whole.
  Briefs show the first 140 characters, and at most 6 claims per peer, each with a pointer to the
  board.
- Briefs count a teammate as near through messages only for 30 minutes after the last one.
- Recently changed files outside the repository no longer appear in briefs or on the board.
- Expiry is logged with its reason: a path claim with no edits inside it, or a lock not claimed
  again.
- The tool's guideline suggests `interrupt: false` for progress updates and FYIs; results and
  requests still go at once, since the recipient acts on them.
- README: the tips for teams of three or more are now one short note: pick a lead, have it write
  the plan, and give each teammate its part.

## [0.5.1] - 2026-10-25

### Added

- Claims can name one worktree: an absolute path into a worktree claims that copy only, shown as
  `src/** (in repo-lane)`. An agent that started in the main checkout and works in a worktree is
  given the exact call when its relative claim would hold back a teammate in another checkout, or
  when its own claim is refused because of one. The wire field `checkout` is optional; older peers
  treat such a claim as before.
- A message that started a run nobody answered (the run ended before any model reply) is sent
  again after about 1, 5 and 15 minutes, then the human is told. The record carries `unreadSince`,
  so the board shows `unread` and a `send` says the session may be stuck.
- A declared wait on a teammate that stays idle for 30 minutes, or has a message it never acted on,
  tells the waiter once, with the call to nudge it.
- The board shows how many asks an agent owes (`owes 3 asks`) and who waits on it; a `send` to an
  agent owing several says to expect a wait. The record carries an optional `asksOwed`.
- `status` tells the agent who waits on it, and says when its text was cut to one line (160
  characters).

### Changed

- A lock doesn't lapse while its holder is busy (up to 12 hours); once idle, it lapses the TTL
  after it was claimed unless claimed again.
- A teammate's new task no longer wakes agents waiting on it; finishing a run or leaving still
  does.
- A lock handed over ends the taker's declared wait on its previous holder, so the holder queueing
  behind it is no wait cycle.
- Broadcasts held for the next run are kept by telecom: ones held more than 30 minutes are cut to
  a line with a pointer to the log. Paths are compared as repository paths, so a broadcast about a
  file in one worktree reaches agents working on that file in another at once, as does one from a
  teammate messaged in the last 30 minutes.
- The worktree full-path claim is explained in full once per worktree (and again after a
  compaction); later claims carry only the call, so every claim does not repeat it.
- `e2e:cache` repeats each side 3 times (`TELECOM_CACHE_RUNS`), compares medians, and reports
  cache misses apart from the new tokens per request, the part telecom adds.
- README: tips for teams of three or more, and the claim, wait and delivery sections brought up
  to date.

### Fixed

- Claim overlap is exact for globs: `crates/program-client/**` no longer overlaps
  `crates/gateway-*/**`, and `app/lib/*.ts` no longer overlaps `app/lib/control-plane/x.ts`.
- A claim refused again after the owner narrowed its claim is no longer called a blind retry.
- An expiry notice names the claims that expired.
- `reply` with an unknown ask id says how to answer anyway.
- The heartbeat runs on its own clock: frequent record writes could postpone it indefinitely.
- A waiter that read an old release and a newer one together (a slow tick) named the old releaser
  as the one who freed the lock. Releases read in one drain are now judged together, by when each
  was sent.
- CI: the RPC check that two sessions started together get distinct callsigns waits for the
  collision to be resolved. The dev-only `undici` (through pi's packages) is overridden to a
  patched release.

## [0.5.0] - 2026-10-24

### Added

- Named locks: a claim on `@name` (`@cargo`, `@runtime`) locks a shared resource that is not a
  file. It matches no path and binds in every worktree of the repository. A refused claim names
  the holder, since when, its state, and the call to queue.
- `claim` with `queue: true` waits in line for a held lock. When the holder releases it, leaves or
  lets it expire, the first live waiter gets it and is woken. Simultaneous claims settle on the
  earlier one; the other goes back to its place at the front of the line, and is told if it was
  already told the lock was its own. A holder or a waiter whose record one read missed keeps its
  lock or its place, but never wins a race with it. Edits don't renew a lock; claiming it again
  before it expires does.
- `status` with `waitingFor` publishes whom an agent is blocked on. It is woken when one of them
  finishes a run, takes up a new task or leaves, and the wait ends when that teammate messages it.
  The board and briefs show waits, lock queues and wait cycles; each agent on a cycle is told once.
- `ask` with `wait: false` returns at once; the answer arrives later as a message that starts a
  turn. It creates no wait-for edge and never interrupts the receiver's wait. Unanswered after
  `timeoutSec` (default 30 min), the asker gets a notice that starts no turn, also when a
  `/reload` came in between.
- Team log: each session records its joins, leaves, task changes, broadcasts, claims and releases,
  and who took a lock from the line, in `log/<session>.jsonl` under the telecom root. New `telecom({ action: "log" })` (optional
  `paths` filter) and `/telecom log`. A full brief points to the log when teammates have logged.
- Live state: the board, widget and `send` results say how long a peer has been idle, or which
  long tool call it is in (`busy · bash 14m`). A message to a peer inside a long call says it
  waits for the call to end and suggests an ask with `wait: false`.
- A busy agent hears teammates join or leave mid-run as a team update that starts no turn, and its
  next brief doesn't repeat it.
- The human's notices name who joined and who left (`📡 bravo left; foxtrot joined`).

### Changed

- `release` with nothing held is a no-op instead of an error; releasing a lock you only queue for
  leaves the line.

### Fixed

- A message a peer sent before answering your ask no longer arrives after the answer. Messages
  from the peer an ask waits on are held and shown first in the ask's result; if the ask ends
  without an answer, they are delivered as usual.
- A live peer is no longer taken for dead when its `/proc/<pid>/stat` can't be read (out of file
  descriptors, a restricted `/proc`). Every session's sweep used to delete that peer's record.
- A peer whose record went missing for a moment no longer shows as leaving and rejoining, in the
  human's notices or in briefs, and no longer fails asks open to it: a departure counts after a
  second missed refresh, or at once when its process has exited or it left on purpose.
- A peer that leaves while this session is still starting up is now announced, and a lock it
  hands over names who actually freed it. A peer that renames and then leaves before the next
  team refresh is announced under its new name.

### Wire

New optional fields, ignored by older sessions: presence `stateSince`, `step`, `blockedOn` and
`queued`, and `async` on `ask` envelopes. Older sessions read `@cargo` as the path
`<checkout>/@cargo`, which matches no real file, and ignore the new `log/` directory and the
`presence/<session>.left` file a session writes when it leaves on purpose.

## [0.4.2] - 2026-10-24

### Changed

- A full team brief is no longer resent every 30 minutes: the first one and every update since
  are still in the context. It is resent only after a compaction or a callsign change.
- Team updates report a peer that moved to another worktree or branch, held for other news like a
  task change.
- An agent with no task (one put to work by a peer's message) is asked in its full brief to set
  one with `status`, so peers see more than its callsign.

### Fixed

- A presence write that fails (on Windows, a reader holding the record longer than the rename
  retries) is written again on the next tick. Before, peers saw the old record, without a new
  claim or release, until the next heartbeat 15 seconds later.
- A claim given as an absolute path into a worktree of the repository is stored as the
  repository path, so it binds in every checkout its owner works in. A path outside the
  repository is not claimed: the rest of the call is granted, and the result says how to tell
  peers instead. Before, such a claim matched nothing.
- Edits in a worktree its owner works in keep a claim alive. Before, only edits in the checkout
  where the session started did, so such a claim expired 2 hours after it was made.
- A peer's edit outside the repository no longer moves it, on the board and in briefs, back to
  the checkout it started in.
- A short question ("you tested ?") no longer replaces the task peers see; a question of 10 words
  or more still does.
- The footer is set only when its text changes. Before, every team refresh set it, and each set
  redraws the TUI.
- A claim's result in the transcript shows the paths it left out, under what it claimed: paths a
  peer holds, and paths outside the repository. Before, the panel showed only the claimed paths,
  so since 0.4.0 the human never saw that part of a claim was refused.
- The team widget names the worktree a peer works in, not the checkout it started in.
- Unanswered asks from peers are kept up to 64 at a time, and the times this agent was warned
  about a peer's claim up to 512, the oldest giving way. Before, a flood of either grew without
  bound.

## [0.4.1] - 2026-10-23

### Fixed

- A short reply to the agent ("continue", "yes B is good") no longer replaces the task peers
  see. One-word prompts never become the task, and a task set with `status` or `/telecom run`
  gives way only to a prompt of 10 words or more. Each replacement went to every teammate's
  brief as news.
- A session started in a folder before `git init` joins the repository's team once the folder
  is a checkout, so agents in worktrees created later see it as a teammate.

## [0.4.0] - 2026-10-23

### Changed

- CI checks Linux, macOS and Windows on Node 24 and 26.
- A claim with some paths held by a peer grants the free ones, names the owner in the suggested
  `ask`, and says so when an identical refused claim is retried.
- The board and briefs show a peer's worktree and branch where its recent edits landed, paths
  relative to that checkout, and a note shared by several claims once.
- A team update that would only report task changes waits up to 5 minutes for other news;
  the changes are told then, never dropped.
- A tool guideline keeps broadcasts for what every agent must act on, and the reply hint under
  peer messages is shorter.

### Fixed

- Claims, lane notes and change notices work when agents start in one checkout but edit sibling
  worktrees: checkouts are told apart by where the edited file lies. Before, such edits were
  in neither checkout and skipped.
- Windows: a presence or message write retries the rename briefly when a peer, an indexer or a
  virus scanner holds the target open (`EPERM`, `EACCES`, `EBUSY`). A single failed heartbeat no
  longer warns, and the warning no longer repeats for every temp file name.
- The scenario tests stop their sessions after each test, so sessions left over from earlier
  tests no longer slow the rest until they time out.

- Tests no longer race a slow runner: the late-answer reload test waits until the peer holds the
  ask, change-notice waits leave room for slow CI machines, and a worktree path is escaped before
  it is used in a regular expression, so Windows backslashes match literally.

## [0.3.0] - 2026-10-23

### Added

- Windows path handling for claims, drive and UNC paths, home expansion and pi's Windows shell
  path spellings. CI checks Linux, macOS and Windows on Node 22 and 24.
- `/telecom run <prompt>` starts work in every connected session in the repository, including
  the caller, subagents and sibling worktrees. Multiline prompts retain their formatting, and
  explicit human tasks bypass the automatic wake limit.
- `/telecom off` disconnects this session, releases its claims and ends its pending asks;
  `/telecom on` reconnects it. The setting survives reloads and resumes on the active session
  branch and overrides `PI_TELECOM_DISABLE`. Help remains available while disconnected.
- A cleaner terminal UI. `/telecom` opens a live board panel (Tab switches to the whole machine,
  `w` toggles the widget, Esc closes), and `/telecom help` opens a command list that runs the
  selected command. Completions describe every command and, for `/telecom msg`, every agent.
- Each agent keeps one colour across the transcript, board and widget. The `telecom` tool's calls
  and results, and peers' messages, draw as panels edged in the sender's colour, with the
  instructions meant for the model dimmed.
- The live widget lists this agent first, subagents under their parent, each agent's state, task
  and claims, and the asks waiting on this agent, and fits narrow terminals. The footer shows
  `📡 off` while telecom is disconnected.

### Fixed

- macOS and Windows use native canonical paths for existing files and checkout aliases, without
  merging distinct case or Unicode names on volumes that distinguish them. Glob characters in a
  checkout's directory name stay literal, and `..name` is correctly inside its checkout.
- Temporary file locks no longer discard messages or sweep unreadable presence records. Inbox
  cleanup failures are isolated, and atomic-write errors remain reportable even if cleanup fails.
- Windows transport roots use a per-user key, and record ids reject Windows device names and
  trailing dots.
- Test runners avoid shell globs and Windows command shims, preserve split UTF-8 pipe data,
  report early process failures, and await process shutdown before removing scratch files.
- Messages steered into a busy session no longer consume its idle wake allowance.
- A failed reply delivery keeps the ask handle available for retry. Already cancelled asks
  send no question, and disconnecting or reloading completes outstanding local waits.
- Answers and withdrawals must match the session involved in the ask. Late-answer correlation
  survives reload, and asks from departed sessions in other projects no longer leave reminders.
- An envelope in the wrong inbox is discarded before it can wake or modify that session.
- Coalesced change notices count all edits in the window and show the latest excerpt, including
  changes in sibling worktrees.
- Wait-cycle searches retain uncertainty at their depth limit and find known cycles even when
  another branch is unknown. Foreground child edges are indexed once per search.

## [0.2.0] - 2026-10-23

### Added

- **Worktrees are lanes of one team.** Agents in the main checkout and in git worktrees of the
  same repository (sharing a git common directory) now see each other, with each agent's lane on
  the board. Callsigns are unique across the repository. The edit guard still works within a
  checkout. Across lanes, an agent is told once when a peer edits a file it also changed in its own
  checkout, since the two changes meet at merge. A claim made in another worktree is advisory:
  the edit goes through with a note, the owner is told once, and overlapping claims are allowed
  with a note.
- **Subagents join as family.** pi-subagents children are recognized whether they run in the
  foreground (inside the parent's pi process, found through the session header) or in the
  background (a runner process, found through `PI_SUBAGENT_CHILD`, `PI_SUBAGENT_PARENT_SESSION`
  and `PI_SUBAGENT_RUNNER_PID`). Processes a background subagent starts, such as a test suite
  or another `pi`, are not subagents.
  - A subagent is named after its parent (`alpha-1`), listed under it, and ignores the parent's
    inherited `PI_TELECOM_CALLSIGN`.
  - It is never held back by its parent's claims and may claim part of them. Siblings still hold
    each other back.
  - Subagents don't trigger join or leave notices. Other agents' briefs fold them into their
    parent's entry, and a parent and its own subagents get no briefs about each other.
- **Briefs scale past a handful of agents.** With more than three other agents, a brief describes
  in full only the peers near this agent's work: those that changed a file it is working with,
  hold a claim over its files or overlapping its claims, share its parent, or have messaged with
  it. The rest share one roster line, and their task changes and new claims are held back from
  later briefs (the guard still stops an edit inside their claims). Joins, departures and
  releases are always reported. A peer that comes near is described when it does, and news held
  back meanwhile is reported then.
- **Wait cycles are found, not guessed.** Each agent publishes whom its open asks wait on. An
  ask to an agent that is itself waiting now interrupts that wait only when the two waits form a
  cycle, for example A waits on B, B on C, and C asks A. Before, any ask interrupted any wait, so
  with three agents a plain queue broke up and an answer that was coming was abandoned. The
  board and `send` results show who is waiting on whom.
- **Asking by path.** `send` and `ask` take `paths` instead of `to`, and reach the agent that
  claims those paths, or else the one that changed a file there last. If that's ambiguous, or
  nobody fits, the call is refused with the choices.
- **Broadcasts that don't interrupt.** A `broadcast` with `paths` reaches agents working there
  at once. The others get it when their next run starts, not in the middle of their current one.
- An ask that would close a wait cycle at an agent inside a foreground subagent run (which can't
  read anything until that run ends) is refused at once, naming the waiting ask to answer instead.
- Presence records carry optional `repo`, `parent`, `waitingOn` and `waitingSince` fields,
  broadcasts an optional `paths` list, and `claim.contested` an optional `lane` flag. Older
  sessions ignore them, group by checkout as before, and are treated as unknown in the wait
  graph, so an ask from or through one interrupts as it always did.

### Fixed

- An ask that stopped waiting (timed out or interrupted) lost its late answer's wake-up after a
  `/reload`: the answer arrived as an ordinary reply, without starting a turn.
- When two agents asked each other at once, both waits were interrupted, and each answer came
  back later as a separate message instead of as the ask's result. Now only one side stops
  waiting, answers, and the other gets that answer as its result.
- A foreground subagent that asked its parent waited out the whole ask timeout, because the
  parent was blocked waiting for that subagent. The ask is now refused at once, with what to do
  instead, and so is an ask to any foreground ancestor further up. Peers messaging a parent that
  is waiting on a subagent are told so.
- An error inside telecom's background loop could crash the process hosting the session, which
  for a subagent is the parent's pi or the runner. The loop now catches its own errors, step by
  step, so one failing step never stops the heartbeat or ask timeouts.
- A directory inside an inbox raised an error on every tick. It is now removed like any other
  unreadable entry.
- A session that pi disposed without `session_shutdown` kept heartbeating as a live peer for as
  long as its process lived. Telecom now notices and leaves the switchboard. A subagent record
  that stays silent for 5 minutes while another session in its process keeps checking in is
  dropped. A suspended process keeps all its sessions.
- When a session ended, peers held back by its claims were never told those claims were free.
  They now get the same notice as for a release.
- A peer's checkout path reached other models without validation. Records whose `cwd` or
  `projectRoot` contain control characters are now ignored.

### Changed

- Checked against pi 1.4.0, whose extension API is unchanged from 1.3; the pi devDependency is
  now 1.4.0.

## [0.1.1] - 2026-10-21

### Fixed

- The board showed the same id for agents started within the same minute (pi's session ids are
  UUIDv7, whose first characters are a timestamp). Ids now show their random tail, and `send` and
  `ask` accept that short form as well as the start of an id.
- A claim note ending in a period no longer prints as `note.. Peers …`.
- Event payloads from peers (change summaries and excerpts, claim patterns, paths, ask ids) are
  now validated, flattened to one line and capped before they reach the model, like presence
  records already were. Malformed payloads and unknown topics are ignored.
- `/telecom release` now tells the peers that were held back by the released claims, as the
  tool's `release` action already did.
- `/telecom broadcast` reports agents it could not reach.
- The `telecom` tool's `action` and `scope` parameters use `StringEnum`, as pi's examples
  require. Google's API rejects the previous union-of-literals schema.
- A telecom hook that hits an internal error no longer blocks the tool it watches. pi treats a
  throwing `tool_call` handler as a block. Every hook now catches its own errors, reports them,
  and lets the tool run.

### Added

- A real screenshot in the README, captured from two pi sessions (`npm run screenshots`).
- `npm run e2e:matrix`: the live scenario on every model in `scripts/lab-models.mjs` (Claude
  Opus 5.5 and GPT-6.1 Sol).
- In the transcript, wrapped lines in telecom messages keep their indent, and a change notice's
  diff excerpt is colored like pi's own diffs.
- Tool `annotations` (not read-only, not destructive, local only), so permission extensions
  don't ask for confirmation needlessly.
- `outputSchema` and `structuredContent` on every result, so codemode scripts get structured
  data. It isn't sent to the model, so it costs no tokens.
- Folded tool results: long results show 8 lines until expanded, and a pending `ask` shows
  "waiting for …".
- Themed footer status.
- The board lists at most 25 agents.
- `AGENTS.md` with the development guide.

### Changed

- Internal cleanup with no change to model-facing text: the static tool definition moved to
  `src/tool.ts` and change-notice text to `src/notices.ts`; each tool action is its own function;
  bounded maps share one helper; `PI_TELECOM_TICK_MS` is read in `config.ts` with the other knobs.
- UI calls are skipped in modes without a UI (`ctx.hasUI`).
- The callsign is restored from the active session branch (`getBranch()`), not from every entry.
- `@earendil-works/pi-ai` is declared as a peer dependency.
- The README is rewritten around what the agents see.

## [0.1.0] - 2026-10-21

First release.

- Callsigns and presence for every pi session in a project; team briefs, full first and then
  only what changed.
- Change notices when a peer edits a file this agent read or edited, or one inside its claim.
- An edit guard against overwriting a peer's change you haven't read, plus claims that hold
  peers back once and tell the owner.
- The `telecom` tool (`board`, `send`, `ask`, `reply`, `broadcast`, `status`, `claim`,
  `release`) and the `/telecom` command.
- Durable delivery: messages are removed from the inbox only after they're handled, and
  duplicates are handled once. `/reload` loses nothing, a session opened twice is detected, and
  presence repairs itself.
- Prompt cache unaffected: 84.4 % hit rate with and without telecom on Claude Sonnet 5.5.

[Unreleased]: https://github.com/Justar96/pi-telecom/compare/v0.11.0...HEAD
[0.11.0]: https://github.com/Justar96/pi-telecom/compare/v0.10.1...v0.11.0
[0.10.1]: https://github.com/Justar96/pi-telecom/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/Justar96/pi-telecom/compare/v0.9.4...v0.10.0
[0.9.4]: https://github.com/Justar96/pi-telecom/compare/v0.9.3...v0.9.4
[0.9.3]: https://github.com/Justar96/pi-telecom/compare/v0.9.2...v0.9.3
[0.9.2]: https://github.com/Justar96/pi-telecom/compare/v0.9.1...v0.9.2
[0.9.1]: https://github.com/Justar96/pi-telecom/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/Justar96/pi-telecom/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/Justar96/pi-telecom/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/Justar96/pi-telecom/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/Justar96/pi-telecom/compare/v0.5.2...v0.6.0
[0.5.2]: https://github.com/Justar96/pi-telecom/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/Justar96/pi-telecom/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/Justar96/pi-telecom/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/Justar96/pi-telecom/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/Justar96/pi-telecom/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/Justar96/pi-telecom/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/Justar96/pi-telecom/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/Justar96/pi-telecom/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/Justar96/pi-telecom/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/Justar96/pi-telecom/releases/tag/v0.1.0
