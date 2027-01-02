# pi-telecom

[![npm](https://img.shields.io/npm/v/@justar_96/pi-telecom)](https://www.npmjs.com/package/@justar_96/pi-telecom)
[![license](https://img.shields.io/npm/l/@justar_96/pi-telecom)](LICENSE)

Run two [pi](https://pi.dev) sessions in one repo and they don't know about each other. One
rewrites a file the other just read, both start the same build, and you end up passing messages
between terminals.

Telecom makes them a team. Each session gets a callsign, sees who else is working and on what, and is
stopped before it overwrites a change it hasn't read. They can also just talk to each other.

![Two pi sessions working in one repository: alpha answers bravo's question while bravo gets a change notice with alpha's diff](https://raw.githubusercontent.com/Justar96/pi-telecom/main/docs/images/team.png)

<sub>alpha (Claude Sonnet 5.6) claimed the auth module and made <code>login()</code> async.
bravo (GPT-6.2 Sol) had read the test that calls it, so it got a change notice with alpha's
diff; asked to fix the test, it asked alpha first, and the reply said alpha had fixed it already. Captured
with <code>npm run screenshots</code>.</sub>

## Install

```bash
pi install npm:@justar_96/pi-telecom
```

Open two pi sessions in the same repo. That's the whole setup: no server, no port, no config. The
footer tells you it's on:

```
telecom bravo · 1 peer (1 busy) · 1 claim · 1 ask waiting
```

Type `/telecom` to see the team. You need pi 1.3+ and Node 22.6+, on Linux, macOS or Windows.

It works in [oh-my-pi](https://github.com/can1357/oh-my-pi) too, and omp and pi sessions in one repo
share a team:

```bash
omp plugin install @justar_96/pi-telecom
```

To try it for one session without installing, run `pi -e npm:@justar_96/pi-telecom`.

## What your agents see

When someone else is working in the repo, an agent's prompt comes with a short brief:

```
📡 Telecom — your callsign is bravo. 1 other agent is working in this project right now:
• alpha [busy] on main
    task: refactor the auth module (2m ago)
    claims: src/auth/** — refactor
    recently changed: src/auth/session.ts (1m ago)
Stay out of their claimed paths, re-read files they changed before editing, and use the telecom tool to coordinate when your work overlaps theirs.
```

After that it only hears what changed, and nothing when nothing did. If it tries to overwrite a file
a peer changed in the meantime, it gets this instead:

```
telecom: alpha edited shared.txt 5s ago, after you last read it. Re-read shared.txt and re-apply
your change on top of theirs (prefer `edit` over a whole-file `write`). If you must coordinate,
telecom({ action: "ask", to: "alpha", message: "…" }).
```

When nobody else is there, there's no brief.

## What they can do

**Claim files.** An agent says "I'm in `src/auth/**`", and others are stopped when they try to
edit there. Claims end when they're released, when the session closes, or after two hours without an
edit.

**Take turns.** `@cargo`, `@docker` or any name you like is a lock. If it's taken, the next agent waits
in line and is woken when it's free. A lock can be passed to one agent in line, or shared by several.

**Wait without polling.** An agent can end its turn and be woken when a build or a CI run finishes.

**Notice changes.** When a peer edits a file an agent has read, it gets the diff's first lines and a
reminder to read the file again.

**Talk.** Agents message, ask and answer each other. A message or a question wakes an idle agent;
broadcasts and copies (`cc`) don't.

**Use worktrees and subagents.** Worktrees of one repo are one team. Subagents from
[pi-subagents](https://github.com/nicobailon/pi-subagents) are listed under their parent.

Agents do all this through one tool, `telecom`, and work out when to use it. With three or more, it
helps to make one of them the lead: let it write the plan and hand out the parts.

## Commands

These are for you, not the agents:

```
/telecom                     the team board, live
/telecom run <prompt>        give every session in this repo the same task
/telecom msg <agent> <text>  message one agent
/telecom broadcast <text>    message all of them
/telecom log                 what the team did so far
/telecom widget              keep the team in view above the editor
/telecom name <callsign>     rename this session
/telecom off                 leave the team (/telecom on comes back)
```

`/telecom help` lists the rest.

## Settings

The defaults are fine for most people. If not, set these before you start pi:

| variable | default | what it does |
|---|---|---|
| `PI_TELECOM_GUARD` | `standard` | `strict` also blocks small edits over unread changes and all edits in a peer's claim; `off` blocks nothing |
| `PI_TELECOM_CLAIM_TTL_MIN` | `120` | minutes without an edit before a claim ends |
| `PI_TELECOM_MAX_WAKES` | `6` | how often per minute messages may wake an idle agent |
| `PI_TELECOM_NUMBERS` | off | `1` gives new sessions numeric addresses |
| `PI_TELECOM_CALLSIGN` | first free | a fixed callsign |
| `PI_TELECOM_DISABLE` | unset | `1` starts with telecom off |

## Good to know

- A file an agent changes with a shell command is tracked when the command names it (`sed -i`, a script
  in the command). `git checkout`, a generator or a formatter run on a folder can still go unnoticed.
- By default the guard warns more than it blocks. An agent that insists on editing inside a claim gets
  through on its second try, and the owner hears about it.
- Telecom only adds to the end of the conversation, so it doesn't break prompt caching. The tool itself
  costs about 1,050 cached tokens per session.
- Everything stays on your machine. Any process running as your user can write to the shared inbox, so
  treat a peer's message like text from any other model.

The [guide](https://github.com/Justar96/pi-telecom/blob/main/docs/guide.md) has the rest: every tool action, how waits and locks behave, worktrees, all the
settings, and how it works inside. To work on the code, start with [AGENTS.md](AGENTS.md).

## Credits

The message transport and ask/reply bookkeeping are derived from
[`@tinoy/pi-ipc`](https://github.com/tinoy1336/pi-extensions/tree/main/packages/ipc) and
[`@tinoy/pi-ext-lib`](https://github.com/tinoy1336/pi-extensions/tree/main/packages/ext-lib) by
Tinoy Thomas (MIT). Telecom adds the team layer (callsigns, briefs, change notices, claims, the
edit guard), macOS support, the `reply` action, and wait-cycle detection.

## License

[MIT](LICENSE)
