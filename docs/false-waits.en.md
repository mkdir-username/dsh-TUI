# False waits

A call that looks like work but waits under the hood. "Waiting" is not "work": the card keeps
spinning, the status line keeps the last step's tps, and the turn does not move. The class says what
a human and the agent may do about it.

`Ctrl+B` is the chord; the matcher also accepts `⌘B` as its macOS alias, but a terminal
delivers that only when the terminal itself is bound to send it (Ghostty's default keeps
Command chords), so the key to press is `Ctrl+B`.

| surface | where it shows | what actually happens | how long | class | detach |
|---|---|---|---|---|---|
| `job_output-wait` | read card "Read output from background job …" | `jobs.wait`: settlement, timeout, or a user steer | up to 10 min (`timeout_ms` clips 900000→600000) | JOB | `Ctrl+B` on the waiting card, or a steer; the result says the user ended the wait and names the next read |
| `wait_agent-wait` | generic card `Wait_agent({...})` | the core wait for the agent's next input: an agent message, a completion notice or user steering | up to 1 h (`timeout_ms` 10 s…1 h) | WAIT | `Ctrl+B` on the waiting card (core patch `patch-dsh-agent-wait-park.mjs`, the shared `dsh.job-wait-park` ticket), or any new input; the result carries `parked: true` and a note, and its call id is not a job — the note never sends the model to `job_output` |
| `bash-foreground` | terminal card `❯ command` | the foreground call waits on its process (`waitOnJob`) | as long as the command runs | PROC | `Ctrl+B` (core patch `patch-dsh-tool-park.mjs`), or a steer; a park names the command, the job and the next read |
| `delegate-wait` | delegation card (`delegate`, `delegate_fork`) | the call awaits the child's result inside the delegation plugin; the child holds a delegation slot meanwhile | up to 15 min (`delegateTimeoutMs`) | TREE | automatic (settings `dsh-tui.autoBackground`, on by default); `Ctrl+B` as the manual fallback (plugin seam `dsh.delegate-park`), also while the call is still queued for a slot; the handoff note names the task and the cause (the key or the deadline) |
| `heavy-slot` | terminal card | the slot queue waits for the machine to calm down, then the run | up to 9 min of queue | PROC+QUEUE | `Ctrl+B` after it started, or a steer; the right path is `run_in_background` |
| `workflow` | workflow card with phases | waits for every subagent of the batch; the run keeps going after the call returns | minutes | TREE | automatic (settings `dsh-tui.autoBackground`, on by default); `Ctrl+B` as the manual fallback (core patch `patch-dsh-workflow-steer.mjs`, symbol `dsh.workflow-park`); the core text already names the run, its job and the next read |
| `job_kill` | read card | `stopping` until the producer actually stops | seconds | SHORT | — |
| `ask_user_question` | question dialog | waits for a human; `pending` is not a skip | unbounded | HUMAN | answer / Esc |
| `mcp-long-call` | tool card (`gemini_ask`, `session_prompt`, deploys) | network wait bounded by the configured deadline | 60–180 s | NET | `Ctrl+B` through the generic seat (core patch `patch-dsh-any-tool-park.mjs`): the call returns an ack and keeps running as a `tool` job; otherwise the deadline |
| `slow-sync-call` | any tool card that is not a wait (`list_agents`, `web_fetch`, a wide `grep`) | the call has no producer: the tool itself runs to its end, and the turn waits for it | seconds to minutes | SYNC | `Ctrl+B` through the generic seat (core patch `patch-dsh-any-tool-park.mjs`, symbol `dsh.any-call-park`): the call answers an ack that names the tool and the job, keeps running as a `tool` job, and its result is read with `job_output`; the ack forbids re-running the call. Interactive, lifecycle and control tools are refused |

## What the model reads after a park

A parked call returns its own result in the same step, so the model learns what happened without
waiting for a notice: the operation, its kind, and the next step. Each seat owns one line.

| seat | the result says | the next step it names |
|---|---|---|
| `bash-foreground` | the user moved this shell command; the job id | `job_output("<id>")`, then `job_kill` |
| `job_output-wait` | the user moved this wait; the job is still running | read it again later with `job_output` |
| `wait_agent-wait` | the user moved this wait; no new input arrived | the agent's message arrives on its own; call `wait_agent` again later — never `job_output` |
| `delegate-wait` | the task, the child id and the cause (the user or the deadline) | the handoff arrives as a message; do not delegate again |
| `slow-sync-call`, `mcp-long-call` | the tool call, the job id, and the ban on a re-run | read with `job_output` |
| `workflow` | the workflow name and its job id | `job_output`, `job_kill` (core-owned wording, unchanged) |

Only the workflow line comes from the core as-is; the other five are the local core patches above
and the delegation plugin.

A legitimate wait: `job_output` with `wait: true` and a timeout of 120 s or less — short polling, and
the hook lets it through.

## Who ends a wait, by class

The TREE class is the one that used to hold the turn until a human found `Ctrl+B`: a delegated child
or a workflow batch keeps working while the call waits for it, and nothing in the tool moves the
turn on. Settings `dsh-tui.autoBackground` (on by default) now asks the same park seam the key
asks, by kind — `parkDelegation` / `parkWorkflow`, never a shell wait — so the turn continues and
the handoff or job id arrives afterwards. `off` leaves the manual key as the only exit.

A user steer is not a policy. The other classes stay un-parked on a timer, but a steer the user
typed is a demand for the next step boundary: once the message is accepted, the channel asks the
same seam and the holding call returns its ack. PROC, JOB, NET, SYNC and heavy-slot therefore gain
the steer as a second exit next to the key; approvals and questions keep their exits (a human is
the blocker).

The other classes have their own exits and are deliberately not auto-parked:

- PROC (`bash-foreground`): the tool promotes the call to a job when its own timeout expires
  (`promoteOnTimeout`); the key — or a steer — is the "now" accelerator.
- JOB (`job_output` wait): the model asked to wait and chose the timeout; the key or a steered
  message is the human ending that wait deliberately, which is the human's call rather than a
  policy behind the model's back.
- WAIT (`wait_agent`): the model asked for its next input and chose the window; any message, a
  completion notice or steering ends it, and the key ends it deliberately through the same
  `dsh.job-wait-park` ticket, returning `timedOut: true` with `parked: true` and a note that names
  the wait and the message still due — the turn continues.
- NET (`mcp-long-call`) and SYNC (`slow-sync-call`): bounded by the configured deadline or by the
  tool's own work; the key releases them through the generic seat, which is manual on purpose — a
  timer would move a call the model is about to need behind its back.
- HUMAN (approvals, `ask_user_question`): the human is the blocker, not the TUI.

## Patterns without an anchor

These are commands, not surfaces, so they have no code anchor to check:

- `sleep N` in the foreground instead of `run_in_background` — the wait guard rejects N ≥ 2.
- A "check again in a couple of seconds" loop — the same `sleep`; use `run_in_background` + `monitor`.
- `tail -f` without `run_in_background` — hangs until Ctrl+C; use `run_in_background` + `monitor`.

## Why this list exists

The observed incident: a session held the turn for 10 minutes on a `job_output(wait: true,
timeout_ms: 900000)` card (the harness clips the wait to 600000) while a `heavy-slot bats` run with
908 cases kept going in the background. Nothing was being generated, so the status line kept showing
the last step's speed — 425 tps next to a card that had not produced a token for eight minutes.

`scripts/verify-false-waits.ts` keeps the table honest: every surface above must have its row and a
live anchor in the code that performs the wait.
