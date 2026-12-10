# Events and wake-ups: how a finished job reaches the model

A turn ends, a background job is still running, and its exit code arrives while
the agent is idle. Whether that fact reaches the model — and whether it is
allowed to open a new turn — is the whole subject of this page. The mechanisms
are cheap to get wrong in the same way: the notice is delivered into a queue
that nobody drains, or the wake is latched behind a state that never expires.

The two primary references for this behaviour are [openai/codex] and
[Kilo-Org/kilocode]; where to find what in them is
[docs/external-references.en.md](external-references.en.md). The Claude Code
sources stay available but are a partial snapshot, so they are read last.

## The three answers in one paragraph

Codex separates the two directions by type: `EventMsg` is output only, and a
turn starts exclusively from a new *input* (`Op`/`TurnInput`, a mailbox item
with `trigger_turn`, or the durable queue). A finished background process is
**not** an input there — its exit is published as an event, and the model learns
about it from a state snapshot that every request carries ("exited; poll to
collect &lt;id&gt;"). A finished subagent *is* an input: the child writes into the
parent's mailbox, and one idempotent `maybe_start_turn_for_pending_work` decides
whether that mail may open a turn. Kilo pushes instead: a background task's
completion is turned into a synthetic prompt into the parent session, but only
after a drain gate (`drain.hold`) says the session is not busy compacting. This
repository's runtime (`@deepseek-ai/dsh-agent-loop`) pushes as well — a
completion calls `followup`, which splices the notice into the inbox and asks the
driver for a wake — and that wake used to be latched behind a user stop that
never expired.

## Codex: output is not input

| Idea | Where |
| --- | --- |
| Three separate enums: input, output, status | `codex-rs/protocol/src/protocol.rs` |
| One idempotent wake point | `codex-rs/core/src/tasks/mod.rs:609` (`maybe_start_turn_for_pending_work_with_sub_id`) |
| Admission rules for an automatic turn | `codex-rs/core/src/session/turn_input.rs:947` (`reserve_pending_work_turn`) |
| A user interrupt is sticky state, not a timer | `codex-rs/core/src/session/mod.rs:1747` (`mark_interrupted`), checked at `turn_input.rs:1051` (`should_wake_on_agent_messages`) |
| Exit of a background process | `codex-rs/core/src/unified_exec/async_watcher.rs:308` (`emit_exec_end_for_unified_exec`) |
| Where the model actually sees it | `codex-rs/core/src/context/world_state/command_sessions.rs:107` ("exited; poll to collect") |
| Child completion becomes parent mail | `codex-rs/core/src/agent/control/completion.rs:29` |
| Post-compaction durability by sequence number | `codex-rs/core/src/compact.rs:437`, `compact_pending_input.rs:12` |

Four properties are worth copying:

1. **One wake point, idempotent, with a reservation.** Every automatic start goes
   through the same function, which first reserves the idle slot and re-checks
   the reservation after the long context build (`tasks/mod.rs`) — otherwise an
   interrupt during prompt assembly leaves a zombie turn.
2. **Wake policy is a property of the input, not of the handler.** An item that
   may not open a turn is enqueued as durable mail instead of being dropped or
   retried by a heuristic.
3. **A user interrupt is a status** (`Interrupted`) cleared only by a real
   `TurnStarted`, not a debounce. It suppresses automatic turns, and it never
   loses the mail: the mail stays queued for the next human turn.
4. **Background processes are pull.** Nothing is lost when no wake happens,
   because the next request carries the process list. This is the part our push
   model has to compensate for.

## Kilo: push the result, but hold the drain

| Idea | Where |
| --- | --- |
| Background job service: statuses, completion deferred, promote, wait | `packages/core/src/background-job.ts:5` |
| A finished task is injected into the parent as a synthetic prompt | `packages/opencode/src/tool/task.ts:306` (`injectBackgroundResult`) |
| The notify effect: wait for the job, then inject | `packages/opencode/src/tool/task.ts:340` (`notifyBackgroundResult`) |
| Promotion of a foreground task into background keeps the notifier | `packages/opencode/src/tool/task.ts:417` (`KiloTask.start`) |
| Drain gate: hold delivery while the session drains | `packages/opencode/src/kilocode/session/drain.ts:23` (`hold`), counter at `:94` |
| Event definitions and the registry | `packages/opencode/src/bus/bus-event.ts:1` |
| Compaction as its own session operation, seeding its own continuation | `packages/opencode/src/session/compaction.ts:682` |
| Persistent wakeup scheduler: adopt on start, claim before firing | `packages/opencode/src/kilocode/wakeup/index.ts:164` |
| A fired wakeup resumes as a turn (goal turns included) | `packages/opencode/src/kilocode/wakeup/resume.ts:20` |
| Goal runner suspends on a *process* and is re-armed by its exit | `packages/opencode/src/kilocode/session/goal/runner.ts:405` |
| Abort has a scope: `session` or `tree` | `packages/opencode/src/server/routes/instance/httpapi/groups/session.ts:57` |
| "Idle" is no turn **and** an empty drain counter | `packages/opencode/src/kilocode/session/drain.ts:121` |
| A background prompt neither resumes a paused session nor preempts the human | `packages/opencode/src/kilocode/session/control.ts:16`, `packages/opencode/src/session/prompt.ts:1552` |

Kilo's `notify` is the closest analogue of our watchdog: it waits on a
completion deferred, takes a drain hold on the parent session, and then
`ops.prompt(...)` — which is exactly "splice a notice and open a turn if idle".
The drain hold is the part that answers "what about `/compact`": the delivery is
deferred while the session is compacting instead of racing the compaction cycle.

Two more shapes are worth naming, because they are the ones our model lacks:

- **Timers are persistent and are claimed before firing.** A wakeup record is
  deleted from storage *before* the model turn starts, so a slow turn cannot fire
  twice; limits (minimum delay, horizon, per-session count) live in a schema
  rather than in the loop (`wakeup/schema.ts:12`). Our schedules are in-memory and
  are silenced by the stop latch.
- **A goal waits on a process object, not on a counter** (`goal/runner.ts:405`):
  the wait is re-armed by the exit and cancelled when superseded, so "which
  background work am I waiting for" is part of the session state.

The VS Code extension contributes nothing to this: it is a thin SSE client, and
the classic Cline `Task`/`TerminalRegistry` layer does not exist at this pin.

**Both references choose silence after a user stop.** Kilo's `cancel` pauses the
session, and a background result that arrives later returns from `prompt()`
without opening a turn (`packages/opencode/src/session/prompt.ts:1552`); Codex
keeps the sticky `Interrupted` status until a real `TurnStarted` and refuses
automatic wakes meanwhile. In both, nothing is lost by that: Kilo's next human
prompt drains the queue, and Codex's next request carries the world-state
snapshot. That is the property our model does not have — see below.

## This repository: push with a latch

The runtime is DSH's `@deepseek-ai/dsh-agent-loop`. Its inbox has two lists and
one claim rule:

| Piece | Behaviour |
| --- | --- |
| `inbox.nextStep` | input for the next step boundary; `claim` takes **all** of it |
| `inbox.nextTurn` | queued turns; `claim` takes **one** entry when the step is a turn's first |
| `followup(message)` | → `nextTurn` + wake (`lib/index.js:579`) |
| `steer(message)` | → `nextStep` + wake |
| `inject(message)` | → `nextStep`, no wake — a notice is not a prompt |
| `wakeDriver()` (`:630`) | starts a driver, or latches `wakeRequested` behind a running phase |
| `kick().finally` (`:664`) | replays a latched wake when the turn ends and the inbox still has work |
| `turn()` (`:737`) | first step claims one `nextTurn` entry, later steps claim `nextStep` |

Three deliveries can strand a notice, and each has an owner:

- **`inject` on an idle agent** — nothing calls the driver. The
  `dsh-completion-wake` watchdog opens the turn (`~/.claude/dotfiles/dsh/plugins/dsh-completion-wake`).
- **A claim whose proposed step is rejected** — the batch is consumed and not put
  back; the same watchdog redelivers one copy.
- **A manual `/compact` that owns the agent** — the cycle's hold takes machine
  notices out and re-appends them without a wake; the watchdog's silent-snapshot
  rule plus the core's `wakeRequested` replay cover the two halves of it.

The queue itself has three levels, and the TUI must not confuse them:
the channel's `pending` previews (retired by a claim or a discard), the dock
(`docked`: held locally, never re-sent by itself), and the agent's inbox
(`nextStep` claimed whole at the next step boundary, `nextTurn` one entry per
turn). Which level a typed line lands on is a placement decision, and a
placement the engine silently changes — a steer re-targeted to `nextTurn`
because the phase was already aborting — reads to the user as a lost message.
That is why the channel now refuses such a steer and parks the text in the dock
with the reason, and why "is the agent busy" is read from the driver's live
phase (`SessionPhase`) rather than from the painted turn: work between turns
(`maintenance`) projects no turn at all.

And one delivery is deliberately held: **the user's own stop**. `Esc` runs
`cancel(..., { stop: true })`, the `dsh.user-stop` patch latches `userStop`
(`~/.claude/dotfiles/dsh/bin/patch-dsh-user-stop.mjs`), and while the latch is
armed nothing wakes the agent. That is the right instinct — the measured
incident was a Stop-hook verdict that woke the agent 7 ms after the abort and
cost a second `Esc`. Only a cancelled *turn* arms it: a stop aimed at
maintenance work passes `{ keepInbox: true }` and no `stop`, so the next human
message carries no "you cancelled your last turn" note about a turn that never
existed.

### What was broken

The latch never expired. It was cleared only by a human message, so after the
first `Esc` of a session every later completion — a background job, a subagent,
another session — stayed silent until the human typed. The watchdog's journal is
the evidence: 137 `skip user-stop` records against 2 wakes
(`~/.dsh/logs/completion-wake.jsonl`, 2026-12-09).

### The rule now

This is a deliberate divergence from both references, and it is worth stating
why. Codex and Kilo can afford "no wake until the human speaks" because their
next human turn carries the missed fact anyway (a world-state snapshot, a drained
queue). Our completion channel is push-only: a notice delivered with `followup`
lands in `nextTurn`, and if nothing wakes the agent the fact waits — competing
with the human's own message for the single `nextTurn` slot that `claim` will
take. Silence there is not "the fact is available later", it is "the fact is
behind whatever the human types next".

So the stop keeps the reference's intent — the cancelled turn and its teardown
never open the next turn — and gives up only the unbounded part. The latch stays
armed; a completion may **borrow exactly one wake** from it:

| Arrival | Result |
| --- | --- |
| a human message | clears the latch, wakes, carries the stop note |
| `tool-jobs` / `subagent-settled` / `agent-message` after the cancelled turn's teardown (`phase.kind === 'idle'`) | arms one borrowed wake, which the driver consumes; the latch itself stays armed, so nothing else gets through |
| the same completion racing the teardown | arms nothing, notice placed in `nextStep` so the next turn carries it instead of losing it |
| goal rounds, schedules, hook steers | still refused while the latch is armed — the borrowed wake is provenance-scoped, not a general amnesty |

Four details matter. The borrowed wake is consumed inside `wakeDriver`, so a
second sender cannot inherit it, and a human message drops any unspent arming.
The completion is placed at the **head of `nextTurn`**, not in `nextStep`: the
borrowed turn's first step claims one `nextTurn` entry anyway, so putting the
completion there leaves a goal round or a schedule that was already queued
strictly behind it instead of sweeping it into the borrowed turn. And `turn()`
refuses to drain further queued turns while the latch is armed — otherwise the
kick loop would open one turn per queued round, with nobody having spoken. A
notice that raced the teardown is the exception: it goes to `nextStep` and rides
the next turn, because a queue slot would leave it behind (`claim` takes every
`nextStep` entry and only one `nextTurn` entry).

This is codex's "interrupt is sticky state" narrowed to the window it was meant
for — the cancelled turn and its teardown — plus the push compensation codex does
not need: because there is no state snapshot for a lost notice, a completion must
be allowed to open a turn on its own.

## Invariants

1. A completion notice never dies silently: it either wakes a turn or rides one.
2. One snapshot is one turn: the watchdog never opens a second turn for a notice
   it already delivered.
3. An abort still ends the turn: nothing from the cancelled turn's own tail opens
   the next one.
4. A notice that was already waiting when the human pressed `Esc` rides the
   human's next turn instead of pre-empting it.

The proofs live in `~/.claude/dotfiles/dsh`:
`bin/__tests__/user-stop-behavior.test.mjs` (P1, P2, P2c, P2b, P5),
`bin/__tests__/inbox-wake-behavior.test.mjs`, and the watchdog's
`plugins/dsh-completion-wake/test/stop-hold.test.mjs`, which also mutates the
guard away to show it is load-bearing.

## Open questions this page does not answer

- Codex keeps unsampled agent mail across compaction by sequence number; our
  equivalent is an in-memory `watched` map plus a journal. A restart in the
  middle of the window loses the wake, not the notice (the notice is in the
  inbox), but the wake has to come from the human turn.
- Kilo's drain hold covers compaction explicitly; our maintenance replay is a
  `wakeRequested` latch, which is coarser but has the same effect.
- One corner is still silent by construction: a stop followed by a manual
  `/compact` keeps the agent in `maintenance`, so a completion that arrives in
  that window is neither released nor woken (the watchdog skips on the same
  latch). It rides the next human turn, which is honest, but it is not a wake.

[openai/codex]: https://github.com/openai/codex
[Kilo-Org/kilocode]: https://github.com/Kilo-Org/kilocode
