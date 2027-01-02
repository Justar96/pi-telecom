# The pi-telecom guide

Everything telecom does, in detail. For what it is and how to start, see the
[README](../README.md); for working on the code, [AGENTS.md](../AGENTS.md).

## Installing

Other ways to install:

```bash
pi -e npm:@justar_96/pi-telecom                # one session, without installing
pi install -l npm:@justar_96/pi-telecom        # one project (loads once the project is trusted)
pi install npm:@justar_96/pi-telecom@0.5.2     # a pinned version
pi install git:github.com/Justar96/pi-telecom  # from GitHub
```

### oh-my-pi

omp has no hook at the very end of a run, so there messages sent with `interrupt: false` arrive
as a wake-up just after the run ends, not inside it. omp draws the tool's calls in its own cards.

## Teams of three or more

Pick one agent as the lead and have it plan the work by task and path. Use `send` to assign each
part. For example, if two agents are reviewing the same migration, check their claims on the board.
Send the rollback question to the agent working on `rollback.sql` and copy the schema reviewer
with `cc` if they only need the update.

To use numbers, start each new session with `PI_TELECOM_NUMBERS=1 pi`. A session might see
“your session number is 42” and two teammates, `17` and `38`. Send to those addresses as strings.

```ts
telecom({ action: "send", to: "17", cc: "38", message: "Check rollback before release" })
```

Only the recipient wakes if idle. The same addresses work in `waitingFor` and lock handoffs.
Numbers and words can share a team. A fixed `PI_TELECOM_CALLSIGN` or a saved address takes
precedence when available. A resumed session keeps its address under the usual collision rules.

Telecom asks agents to keep session addresses and IDs out of commits, PRs, code, docs and
context files. A handoff like “Add a timeout test in `upload.test.ts`” still makes sense after
everyone disconnects. If ownership matters, use a known project role or mark it unknown.
Telecom doesn't filter files or commands.

## What the model receives

At the start of a prompt, when other agents are live, it gets a team brief:

```
📡 Telecom — your callsign is bravo. 1 other agent is working in this project right now:
• alpha [busy] on main
    task: refactor the auth module (2m ago)
    claims: src/auth/** — refactor
    recently changed: src/auth/session.ts (1m ago)
Stay out of their claimed paths, re-read files they changed before editing, and use the telecom tool to coordinate when your work overlaps theirs.
```

Later briefs list only what changed, and nothing at all when nothing did:

```
📡 Telecom — team update (your callsign is bravo):
• alpha is now on: write the session migration
• alpha released src/auth/**
```

When a peer edits a file this agent is working with, it gets a change notice:

```
📡 alpha changed a file you are working with
  • src/auth/session.ts — edited, 1 edit from line 1 · you read this file earlier
      -export function login(user) {
      +export async function login(user) {
Re-read before you edit it; your earlier view is stale.
```

When it tries to overwrite a peer's change it hasn't read, the edit is refused:

```
telecom: alpha edited shared.txt 5s ago, after you last read it. Re-read shared.txt and re-apply
your change on top of theirs (prefer `edit` over a whole-file `write`). If you must coordinate,
telecom({ action: "ask", to: "alpha", message: "…" }).
```

## Features

### Presence

By default each session takes the first free callsign in the repository (`alpha`, `bravo`, …), keeps it
across a resume, and can change it with `/telecom name ops`. A new session nothing has run in
holds its callsign only for now: when a resumed session comes back for that word, it gets it,
and the new session moves to the next free one. A resumed session that finds its word held by a
session at work is renamed instead, and the board shows what it was called (`bravo (was alpha)`).
It publishes:

- busy or idle, for how long, and which long tool call it is in (`bravo [busy · bash 14m]`);
- its task: set with `status` or `/telecom run`, else the first line of its latest prompt (a
  one-word prompt, a short question or a short go-ahead such as "go ahead" or "commit and merge"
  never replaces it, and no prompt replaces a task set with `status` or `/telecom run`: the agent
  sets it again when its work changes). It is kept in the session, so a restart doesn't lose it;
- its checkout and git branch;
- its claims and locks, its place in a lock's line, and whom it waits for;
- how many asks it owes, and `unread` when a message it was sent started no model reply;
- the last 12 files it changed in the repository, and the last 8 outside it, with `edit` and
  `write` or with [a shell command](#shell-commands).

Telecom also names the pi session after its callsign and task (`» alpha · fix the upload test`),
so `/resume`, the terminal title and pi's notifications say which agent a session is and what it
last worked on, where pi shows a session's first message otherwise. The name follows the task; a
name you give with `/name` or `--name` is never replaced, and `PI_TELECOM_SESSION_NAME=off` turns
this off.

### Team briefs

A brief gives each peer one address. The full board also shows session names and short IDs
to resolve ambiguity across projects. Later briefs list only changes: joins, departures, callsign
and task changes, claims and releases, and a move into a worktree or branch not reported before
(an agent editing two checkouts by turns is one move). File edits are
left to change notices, and `@name` locks changing hands to the lock's line (a `claim` names the
holder); a teammate queuing for a lock this agent holds is news. A full brief is sent again only after a compaction or a callsign change.
An agent put to work by a peer's message, with no task yet, is reminded to set one.

A teammate joining or leaving mid-run is told as a short update during the run, and so is a callsign this agent had to give up; an idle agent
hears it in its next brief, and is not woken for it. The human sees `telecom: bravo left;
foxtrot joined`. A peer counts as gone when its process exits, when it leaves on purpose (`/telecom off`,
`/new`), or after its record is missing from two refreshes in a row; one missing read is not a
departure.

With more than three other agents (subagents not counted), a brief describes at most six peers
near this agent's work: they changed or claim a file it works with, overlap its claims, share its
parent, or have messaged with it in the last 30 minutes. The rest share one line:

```
Also here, not near your work so far: charlie [busy] the api layer (claims src/api); echo [busy] the build
```

A brief shows a peer's first six claims and the first 140 characters of its task; the board shows
them all. Updates leave out the task changes and new claims of peers that aren't near (the edit
guard still applies their claims). Joins, departures, callsign changes and releases of claims
the agent knows about are always listed. A peer that becomes near is described once, with what
was left out.

### Change notices

A notice comes when a peer edits a file this agent read in the last hour, edited, or claims. It
shows the first changed lines.

- A peer's edits within about a second make one notice, and a file gives one notice until it is
  read again.
- Files read before a compaction give no notices (their content left the context); the guard
  still checks them.
- A busy agent gets the notice before its next step, an idle one with its next prompt. A notice
  never starts a turn.

### The edit guard

The guard checks `edit` and `write` calls against peers' changes. Changes made in an editor are not
tracked, and only some made by [a shell command](#shell-commands) are. With no peers and no peer
history for the file, it does nothing.

| Situation | `standard` (default) | `strict` | `off` |
|---|---|---|---|
| `write` over a peer's change the agent hasn't read | blocked until it re-reads the file | blocked | allowed |
| `edit` over a peer's change the agent hasn't read | allowed, with a ⚠ note | blocked | allowed |
| `write` after an `edit` made over an unread peer change | blocked until it re-reads the file | blocked | allowed |
| editing inside a peer's claim | blocked once and the owner is told; a retry within 10 minutes goes through | blocked | allowed |
| editing inside a claim whose owner hasn't checked in for 45 s | allowed, with a ⚠ note | allowed, with a ⚠ note | allowed |
| editing this checkout's copy of a file claimed in another worktree | allowed, with a ⚠ note; the owner is told | same | allowed |
| editing a file a peer in another worktree also changed in its copy | allowed, with a ⚠ note once per peer and file | same | allowed |
| a subagent inside its parent's claim, or the other way round | allowed | allowed | allowed |

After a peer's change, reading part of the file is enough to `edit` it, but a `write` waits until the
parts read add up to the whole file. Two edits a model writes in one message are one attempt: both are
held back by a claim, and only a retry in a later message goes through.

Every refusal says what happened and what to do next, with the exact `telecom` call when one
helps. A `write` blocked twice by the same unread change goes through on the third try, with a ⚠
note, so an agent is never stuck.

### Shell commands

Agents make many of their edits with a command: `sed -i`, a Python script, a heredoc. Telecom never
holds a command back, since it cannot know what one will change. It compares the files the command
mentions before and after it, and those that changed count as the agent's edits: they renew its
claims, show on the board, give change notices and are known to the guard. The files an agent claims
by name are compared too, so a formatter that names no file still renews those claims.

A command that changed a file inside a teammate's claim gets a ⚠ note, and the owner is told.

Not seen: a file whose path the command builds as it runs, one it does not mention (`git checkout`,
a generator, a script in another file), and what a background process writes later. A file a peer
changed while the command ran counts as the peer's. With no teammates, nothing is compared.

### Claims

```
telecom({ action: "claim", paths: ["src/auth/**"], message: "refactor" })
```

Patterns are paths or globs relative to the project (`src/auth`, `src/**/*.test.ts`,
`src/{api,db}/**`), and overlap is exact: `src/*.ts` and `src/api/x.ts` don't overlap.

A relative claim binds in every checkout its owner works in: where it started and wherever its
edits land. A full path into a worktree claims that worktree's copy only, shown as
`src/auth/** (in repo-api)`. A whole worktree claimed that way (`/work/repo-api/**`) is that
copy: edits and claims in other checkouts get no note about it. An agent working in a worktree whose relative claim would hold back
a teammate in another checkout is given the full-path call.

A path that overlaps a peer's claim in the same checkout is refused, the rest of the call is
granted, and the result names the owner to ask. An overlap with a claim in another worktree is
allowed with a note, and a subagent may claim part of its parent's claim.

A path outside the repository (notes, scripts, a scratch directory beside it) is claimed by its
full path or `~/…`, resolved through symlinks. It has one copy, so the claim binds for every
teammate wherever they work, and two claims there that overlap conflict. A claim that overlaps a
checkout of the repository is refused, and so is one through a folder whose real name holds glob
syntax (`notes [old]`), which a claim would read as a pattern.

A session holds at most 128 claims. A claim past that is refused, with the advice to release what
is finished or to claim a folder in place of its files.

A claim ends when it is released, when its session ends, or after 2 hours with no edit inside it
(`PI_TELECOM_CLAIM_TTL_MIN`). The owner is told what expired, and peers it held back are told the
paths are free. While its owner waits on a teammate who is still at work, or on a process of its own,
a claim doesn't lapse (up to 12 hours after it was last claimed). Time the machine spends asleep
doesn't count.

A claim can be tied to a process, such as a build or test run started in the background:

```
telecom({ action: "claim", paths: ["@cargo", "target/**"], pid: 48211, message: "release build" })
```

It stays while the process runs, even with its owner idle, and is released when the process
exits; the owner is told, and woken if idle. A lock whose holder is still working is kept two more minutes (or the
claim TTL, if that is shorter), so claiming it again for the next job keeps it across a series of
jobs. Claimed again without a pid, a claim keeps its process only while that process still runs.
A pid that isn't running makes an ordinary claim.

### Locks

Shared things that aren't files are claimed by name:

```
telecom({ action: "claim", paths: ["@cargo"], message: "release build" })
```

A lock matches no file and is shared by every worktree. If it is held, the claim waits in line
for it: the result names the holder, since when and its state, and says the lock isn't the
agent's yet (`queue: false` refuses instead, and then takes several locks together or none: one
free lock of two is left free). The holder can claim its lock again whoever waits.
When the lock frees (released, holder left, or expired), the first in line gets it and is woken:
`📡 @cargo is yours now (charlie released it)`. Two agents taking a free lock at once settle on
the earlier claim; the other goes back to the front of the line and is told.

To pass a lock to one teammate in line, whoever stands before it:

```
telecom({ action: "release", paths: ["@cargo"], to: "golf" })
```

golf takes it at once and is woken. A teammate that isn't in line is refused: it would hold a lock it
doesn't know of. If golf doesn't take it within 45 s, the line goes on.

An agent in line can let a teammate go first, when that job matters more:

```
telecom({ action: "claim", paths: ["@cargo"], behind: "golf" })
```

It then stands right after golf, and everyone else keeps their order. An agent can only move itself, and
only back. A teammate that isn't in line is refused.

A lock can have room for several agents, such as two builds side by side:

```
telecom({ action: "claim", paths: ["@cargo"], slots: 2 })
```

Everyone on it must agree: the smallest `slots` among the holders and the claimant counts, and a claim
without it is for one agent alone, so it waits until the lock is free. The line keeps its order: an
agent that wants the lock alone isn't overtaken by those who would share it.

A lock doesn't lapse while its holder is busy, or while the process it was claimed with runs (up
to 12 hours after it was last claimed). Once the holder is idle, it lapses the claim TTL after it was claimed. Edits don't
renew it; claiming it again does. To claim a path that starts with `@`, write `./@…`.

### Waits

```
telecom({ action: "status", message: "waiting for the green run", waitingFor: ["charlie"] })
```

The agent is woken when charlie finishes a run or leaves (a run that already messaged the agent
wakes it once, with the message). The wait is declared once and lasts until charlie sends what it
needs with `unblocks: true`, a lock it queued for is handed over by charlie, charlie leaves, or
the agent clears it (`waitingFor: []`). Nothing guesses that a wait is over. A message from
charlie that leaves the wait in place says so once, with the call to end it. A wait
that closes a wait cycle is pointed out once per cycle. If charlie stays idle for 30 minutes or doesn't act on a
message, the waiter is told once, with the call to nudge it. While a job charlie claimed with
`pid` still runs, the end of its run and its idleness are neither: the agent is woken by the run
that follows the job.

An agent can also wait for a background process of its own, such as a build or a CI run:

```
telecom({ action: "status", message: "waiting for CI on #41", waitingFor: ["pid:48211 CI on #41"] })
```

The words after the number are optional; they say what the process is, on the board and when it exits.
The agent ends its run instead of polling, and is woken when the process exits. Meanwhile its claims
don't lapse, and teammates waiting for it aren't told it has finished. For CI, run `gh run watch` in the
background and wait for its pid. A process that has already finished isn't waited for: the task and the other
waits are kept, and the result names it, so the agent reads its output at once.

charlie's own `status` result, its board and its full brief say who waits on it. A lock handed
over ends the taker's wait on its previous holder. A `status` without `waitingFor` keeps the
wait; `waitingFor: []` clears it.

The board shows locks with their lines (`@cargo — charlie (queue: echo, bravo)`), who waits for
whom, and wait cycles. A cycle among working agents usually resolves itself; once every agent on it
has been idle for 5 minutes, each is woken once with the call that breaks it.

### Team log

A short history per repository: joins and departures, task changes, broadcasts, claims, releases,
and lock handoffs. A late joiner or a compacted agent can see what was decided with
`telecom({ action: "log" })` (optionally filtered by `paths`), and a full brief points to it.
Humans use `/telecom log`. Messages, asks and answers are private and never logged. A session
joins the log with its first run, so a window opened and closed leaves nothing in it. A departed
session stays in the log for 24 hours.

### Worktrees

Checkouts that share a git common directory (the main checkout and its worktrees) are one team,
with callsigns unique across them. The board shows where each session works:

```
• bravo [idle] on lane-b  in worktree /home/me/repo-lane  id 9d41c07a
```

A session's checkout is where it edits, not where it started. Each checkout has its own files, so
a peer's edit in another worktree doesn't make this agent's copy stale. Two cases are flagged
because the changes meet at the merge:

- a file both changed in their own copies: one notice to this agent, a ⚠ note on the peer's edit;
- an edit to this checkout's copy of a file claimed in another worktree: a ⚠ note, and the owner
  is told (both at most every 10 minutes per file). If the owner has also changed its copy, the
  one note says so.

An edit that reaches into another checkout's files (an absolute path, or a worktree nested in
the main checkout) counts as an edit there. A submodule is its own repository, and a folder
outside git its own project.

### Subagents

pi-subagents' foreground subagents (inside the parent's process, found through the session header)
and background subagents (in a runner process, found through `PI_SUBAGENT_*`) are both
recognized. Processes they start, such as a test suite or another `pi`, are not subagents.

- Subagents ignore an inherited `PI_TELECOM_CALLSIGN`. By default they take a suffix
  (`alpha-1`, `alpha-2`, …). With `PI_TELECOM_NUMBERS=1` each gets its own number.
  The board shows the parent in either case.
- They make no join or leave notices. Other agents see them inside their parent's entry, with
  their claims. A parent and its subagents get no briefs about each other; siblings see each other.
- A parent and its subagents don't hold each other back with claims; siblings do.
- A parent is blocked while its foreground subagent runs and reads nothing until it ends, so an
  `ask` to it (or to a blocked ancestor) is refused at once. The refusal suggests deciding without it, or pi-subagents'
  `contact_supervisor`.
- A subagent record that stays silent for 5 minutes, while another session in its process keeps
  checking in, is removed.

Background subagents load installed extensions, telecom included. Foreground subagents load only
the extensions their agent lists. To give every subagent telecom, add it to
`~/.pi/agent/settings.json`:

```json
{
  "subagents": {
    "defaultSubagentOnlyExtensions": ["~/.pi/agent/npm/node_modules/@justar_96/pi-telecom/src/index.ts"]
  }
}
```

or to `subagentOnlyExtensions` in one agent's definition. Each pays the tool's fixed prompt cost
(about 1,050 cached tokens), so read-only subagents may not need it.

## The `telecom` tool

| action | parameters | what it does |
|---|---|---|
| `board` | `scope?` | The agents in this repository: state, task, claims, recent changes, asks waiting on this agent. `scope: "machine"` lists every agent on the machine. |
| `send` | `to` or `paths`, `message`, `cc?`, `interrupt?`, `unblocks?` | Messages one agent, or several (`to: "alpha, bravo"`); starts a turn if it is idle (within the wake limit). `cc` copies agents who only need to know, without waking them. `interrupt: false` holds it until a busy agent's run ends. |
| `ask` | `to` or `paths`, `message`, `cc?`, `timeoutSec?` | Asks one agent and returns at once; the answer arrives as a message that starts a turn. `cc` copies the question to agents who only need to know of it. With none within `timeoutSec` (default 1800 s, at most 3600 s), the asker is told. |
| `reply` | `message`, `askId?`, `to?`, `unblocks?` | Answers an ask; `askId` is optional when only one is waiting, or when `to` names its asker. With `to` and no ask of theirs open, or with the handle of the agent's own ask, it goes as a message. |
| `broadcast` | `message`, `paths?`, `scope?` | Messages every agent in the repository. Never starts a turn. |
| `status` | `message`, `waitingFor?` | Sets the task peers see (up to 400 characters) and whom this agent waits for: teammates, or its own processes (`pid:48211 develop CI`). |
| `claim` | `paths`, `message?`, `queue?`, `behind?`, `pid?`, `slots?` | Claims paths or globs, or takes `@name` locks; a held lock is waited for in line (`queue: false` refuses instead, `behind` lets a teammate in line go first), `pid` holds the claims while that process runs, `slots` shares a lock. |
| `release` | `paths?`, `to?` | Releases those claims (or all) and leaves a lock's line; `to` passes a lock to a teammate in line. Releasing nothing is fine. |
| `log` | `paths?` | The team's recent history (see [Team log](#team-log)). |

A `status` or `claim` result says what happened. How a claim, a lock, a line or a wait works is
explained the first time it comes up in a context, and again after a compaction.

`to` is a callsign, number, session name or id, as the board shows it. A `send` may name several,
comma-separated: each recipient sees who else got it, so a decision two or three teammates must
share stays one thread. Teammates who only need to know go in `cc` instead (`cc: "alpha"`, or
`cc` alone for a note nobody has to act on): each reads the message marked `cc: you` at its next
step or run, and is never woken by it. A name in both `to` and `cc` counts as `to`. `unblocks: true` on a `send` or
`reply` ends the recipient's declared wait on the sender (see [Waits](#waits)).

`send` and `ask` with `paths` instead of `to` go to the agent claiming them (this checkout first,
then other worktrees), else to the one that last changed a file there. With several claimants,
or none, the call is refused with the candidates and the call to use:

```
telecom({ action: "ask", paths: ["src/db/**"], message: "Is users.email unique?" })
```

A `broadcast` with `paths` reaches two groups right away: agents that read, changed or claim a
file there (in any worktree), and agents that messaged with the sender in the last 30 minutes.
The rest get it at the start of their next run, and one held over 30 minutes is cut to a line
that points to the log. A broadcast without `paths` reaches everyone right away.

### Delivery

- A `cc` copy never starts a turn and never ends a wait: a busy agent reads it before its next
  step, an idle one at the start of its next run.
- A `send` with `interrupt: false` reaches a busy agent when its run ends: the run goes on
  with the held messages, in the order they came, before it stops. An idle agent gets it at once.
- Messages and answers start at most 6 turns per minute per agent (`PI_TELECOM_MAX_WAKES`);
  beyond that they arrive without starting one. Asks and `/telecom run` always start a turn, and
  messages to a busy agent don't count.
- If a message starts a run that ends without a model reply, it is sent again after about 1, 5
  and 15 minutes, then the human is told. Meanwhile teammates see `unread`, and a `send` to that
  agent warns that its session may be stuck.
- An ask never blocks: the call returns at once, and the answer arrives as a message that starts
  a turn. With no answer within `timeoutSec`, or when the peer's session ends, the asker gets a
  notice that starts no turn, also across a `/reload`; a later answer still arrives.
  `/telecom off` withdraws open asks from the peers' to-do lists.
- An agent about to stop with an unanswered ask is reminded once. A `send` to an agent that owes
  several asks says to expect a wait.
- Telecom 0.8 and older block on their asks. Their asks are shown as "they are blocked until you
  reply", and the board shows whom they wait on: `alpha [busy, waiting on bravo (asked 40s ago)]`.
- A peer silent for 45 s is shown `unresponsive`: messages wait in its
  inbox, and its claims block no one.

## The `/telecom` command

```
/telecom                     the board for this repository
/telecom all                 every agent on this machine
/telecom run <prompt>        give every connected session in this repository a task, this one included
/telecom msg <agent> <text>  message an agent as its human (starts a turn if it's idle)
/telecom broadcast <text>    message every agent in this repository
/telecom off                 disconnect this session and release its claims
/telecom on                  reconnect this session
/telecom name <callsign>     rename this session
/telecom widget              show or hide a live team list above the editor
/telecom release             release every claim this session holds
/telecom log                 the team log for this repository
/telecom help                list the commands, also while telecom is off
```

In the terminal UI, `/telecom` opens a live board: Tab switches between the repository and the
machine, `w` toggles the widget, arrows scroll, Esc closes. `/telecom help` opens a command list,
and completions describe each command and list agents for `/telecom msg`. Without the terminal
UI (RPC mode), commands answer with plain text. Each agent keeps one colour across the widget,
the board and the transcript. What agents write to each other is drawn as Markdown there (bold,
code, lists, headings, code blocks), like an assistant's own text.

`/telecom run` reaches this session and every connected teammate, subagents and worktrees
included: idle sessions start a turn, busy ones get it before their next step. It reports who
received it. Sessions on an older telecom get it as a human message, under their wake limit.

`/telecom off` stops messaging and the edit guard, releases claims and ends pending asks; the
footer reads `telecom off`. The choice survives reloads and resumes, and overrides
`PI_TELECOM_DISABLE`.

## Configuration

Environment variables, read when a session starts or reconnects:

| variable | default | |
|---|---|---|
| `PI_TELECOM_GUARD` | `standard` | `strict`, `standard` or `off` (see [the edit guard](#the-edit-guard)) |
| `PI_TELECOM_NUMBERS` | off | `1` gives new sessions numeric addresses |
| `PI_TELECOM_CALLSIGN` | first free | a fixed callsign for this session |
| `PI_TELECOM_ASK_TIMEOUT_MS` | `1800000` | how long an `ask` stays open before the asker is told no answer came (at most 1 h) |
| `PI_TELECOM_MAX_WAKES` | `6` | wake-ups per minute (messages, answers, locks handed on, finished jobs); `0` turns them off (asks and `/telecom run` still wake) |
| `PI_TELECOM_CLAIM_TTL_MIN` | `120` | minutes without an edit before a claim expires |
| `PI_TELECOM_SESSION_NAME` | on | `off` leaves pi's session names alone (see [Presence](#presence)) |
| `PI_TELECOM_DIR` | see [How it works](#how-it-works) | the shared directory |
| `PI_TELECOM_DISABLE` | unset | `1` starts telecom off |

## Reliability

- Telecom never changes the system prompt, the tool definitions or earlier
  messages, so the prompt cache stays valid; it only appends. The tool adds about 1,050 cached
  prompt tokens per session.
- A message leaves the inbox only once handled; what a crashed session had not read is kept for a
  day and delivered when it is resumed. One that arrives while pi summarizes the session (`/compact`,
  `/tree`) is delivered after that. `/reload` keeps the record and inbox, so peers don't see the session leave,
  and keeps its callsign, claims, task and open asks.
- If one session is open in two pi processes, the younger never joins
  telecom (`telecom off (session open elsewhere)`).
- Hooks catch their own errors and let the tool run (pi would treat a throw as a
  block). Each step of the background loop is caught on its own. A disposed session's record is
  removed, and a missing record is rewritten within about a second.
- Everything a peer writes is validated, flattened to one line and capped
  before a model sees it. Messages are limited to 32 KB of text, 64 KB in all.

## How it works

- A session's checkout is the nearest folder above its working directory with a `.git`
  (or the directory itself). Checkouts sharing a git common directory are one repository, and its
  sessions one team.
- The shared directory is `$XDG_RUNTIME_DIR/pi-telecom`, else `pi-telecom-<uid>` (Unix) or
  `pi-telecom-<user hash>` (Windows) in the temporary folder. It holds a presence record, an
  inbox and a log file per session, each written to a temporary name and renamed. Unix roots must
  belong to the user with mode `0700`.
- A record lives as long as its process; on Linux the process start time must match
  too, so a reused pid isn't mistaken for a session. Subagents share their host's process and are
  also checked by heartbeat.
- Paths are compared in canonical form: `~` and file URLs expanded, symlinks and
  junctions followed, and on macOS and Windows the OS's spelling used. Windows claims accept `/` or
  `\`, drive and UNC paths.

### Limits

- A change a peer's command makes to a file it doesn't mention gives no notice (see
  [Shell commands](#shell-commands)).
- "Near" is judged from files read or changed, claims, and messages; related code in other files
  doesn't count.
- Any process of the same user can write to the inbox, the same boundary as the user's files.
  Treat a peer's message as text from another model.
- Worktrees are compared by path, not content: two worktrees changing different parts of one file
  get a note even when git would merge them cleanly.
