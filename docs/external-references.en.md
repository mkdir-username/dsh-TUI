# External architecture references: Codex and Kilo

Two upstream projects are the primary references for how this repository's agent
runtime behaves. Both are open, they move daily, and they can be read end to end:

| Priority | Project | Pin | What it is good for |
| --- | --- | --- | --- |
| 1 | [openai/codex](https://github.com/openai/codex) | `62bd9916cb9a1a576ad7a69e3cd6047a4d6d92d1` | The architectural reference: small Rust surface, explicit state machines, one wake point, typed input/output separation |
| 2 | [Kilo-Org/kilocode](https://github.com/Kilo-Org/kilocode) | `26a3c1c15eb2f3d69690d1b2f157661e4799a13b` | The operational reference: TypeScript all the way down, with the messy production scenarios already fought through (background tasks, drain gates, a persistent wakeup scheduler, a goal runner, resumable subagents) |
| 3 | Claude Code sources | local snapshot, path in `LOCAL-FORK-NOTES.md` | Third. Assembled from a partial snapshot, dated, and no longer the fastest way to answer "how should this behave" |

Read Codex first for a design question, Kilo second for a TypeScript answer to a
runtime problem, and the Claude snapshot only for naming or for a mechanism that
neither of the others has. [docs/agent-navigation.en.md](agent-navigation.en.md)
routes the phrases; this page says where inside the two projects to look.

## Getting the sources

```sh
git clone --depth 1 --filter=blob:none https://github.com/openai/codex.git /tmp/refs/codex
git clone --depth 1 --filter=blob:none https://github.com/Kilo-Org/kilocode.git /tmp/refs/kilocode
```

A filtered clone can finish without a working tree; materialize it with
`git read-tree -mu HEAD` inside the clone. Codex is readable from `codex-rs/` and
`docs/` alone; kilocode needs `packages/` (`opencode` is the CLI/server,
`core` the shared services, `kilo-vscode` the extension).

## Codex: mechanism → file → lines

Line ranges belong to the pin above; permalinks point at the pin, so they keep
working as `main` moves.

| Mechanism | Path | Lines | Permalink |
| --- | --- | --- | --- |
| Input / output / status enums | `codex-rs/protocol/src/protocol.rs` | 702-704 (interrupt contract), 1650-1670 | [link](https://github.com/openai/codex/blob/62bd9916cb9a1a576ad7a69e3cd6047a4d6d92d1/codex-rs/protocol/src/protocol.rs#L702-L704) |
| The single wake point | `codex-rs/core/src/tasks/mod.rs` | 596-681 | [link](https://github.com/openai/codex/blob/62bd9916cb9a1a576ad7a69e3cd6047a4d6d92d1/codex-rs/core/src/tasks/mod.rs#L596-L681) |
| Admission for an automatic turn | `codex-rs/core/src/session/turn_input.rs` | 947-1060 | [link](https://github.com/openai/codex/blob/62bd9916cb9a1a576ad7a69e3cd6047a4d6d92d1/codex-rs/core/src/session/turn_input.rs#L947-L1060) |
| Queue levels and their fate on interrupt | `codex-rs/core/src/session/input_queue.rs` | 475-575 | [link](https://github.com/openai/codex/blob/62bd9916cb9a1a576ad7a69e3cd6047a4d6d92d1/codex-rs/core/src/session/input_queue.rs#L475-L575) |
| A user interrupt as sticky status | `codex-rs/core/src/session/mod.rs` | 1747-1753 | [link](https://github.com/openai/codex/blob/62bd9916cb9a1a576ad7a69e3cd6047a4d6d92d1/codex-rs/core/src/session/mod.rs#L1747-L1753) |
| …and where it blocks wakes | `codex-rs/core/src/session/turn_input.rs` | 1051-1060 | [link](https://github.com/openai/codex/blob/62bd9916cb9a1a576ad7a69e3cd6047a4d6d92d1/codex-rs/core/src/session/turn_input.rs#L1051-L1060) |
| Background process: ownership class | `codex-rs/core/src/unified_exec/process_manager.rs` | 595-612, 1395-1432 | [link](https://github.com/openai/codex/blob/62bd9916cb9a1a576ad7a69e3cd6047a4d6d92d1/codex-rs/core/src/unified_exec/process_manager.rs#L1395-L1432) |
| Exit published as an event only | `codex-rs/core/src/unified_exec/async_watcher.rs` | 308-360 | [link](https://github.com/openai/codex/blob/62bd9916cb9a1a576ad7a69e3cd6047a4d6d92d1/codex-rs/core/src/unified_exec/async_watcher.rs#L308-L360) |
| …and the model sees it in a state snapshot | `codex-rs/core/src/context/world_state/command_sessions.rs` | 107-124 | [link](https://github.com/openai/codex/blob/62bd9916cb9a1a576ad7a69e3cd6047a4d6d92d1/codex-rs/core/src/context/world_state/command_sessions.rs#L107-L124) |
| Subagent completion becomes parent mail | `codex-rs/core/src/agent/control/completion.rs` | 29-156 | [link](https://github.com/openai/codex/blob/62bd9916cb9a1a576ad7a69e3cd6047a4d6d92d1/codex-rs/core/src/agent/control/completion.rs#L29-L156) |
| Post-compaction durability by sequence | `codex-rs/core/src/compact.rs` | 437-447 | [link](https://github.com/openai/codex/blob/62bd9916cb9a1a576ad7a69e3cd6047a4d6d92d1/codex-rs/core/src/compact.rs#L437-L447) |
| Unsampled-mail bookkeeping | `codex-rs/core/src/compact_pending_input.rs` | 12-29 | [link](https://github.com/openai/codex/blob/62bd9916cb9a1a576ad7a69e3cd6047a4d6d92d1/codex-rs/core/src/compact_pending_input.rs#L12-L29) |

## Kilo: mechanism → file → lines

| Mechanism | Path | Lines | Permalink |
| --- | --- | --- | --- |
| Background job service: status, completion, promote, wait | `packages/core/src/background-job.ts` | 5-110 | [link](https://github.com/Kilo-Org/kilocode/blob/26a3c1c15eb2f3d69690d1b2f157661e4799a13b/packages/core/src/background-job.ts#L5-L110) |
| Promote: foreground task continues in background | `packages/core/src/background-job.ts` | 310-333 | [link](https://github.com/Kilo-Org/kilocode/blob/26a3c1c15eb2f3d69690d1b2f157661e4799a13b/packages/core/src/background-job.ts#L310-L333) |
| A finished task injected into the parent as a synthetic prompt | `packages/opencode/src/tool/task.ts` | 306-335 | [link](https://github.com/Kilo-Org/kilocode/blob/26a3c1c15eb2f3d69690d1b2f157661e4799a13b/packages/opencode/src/tool/task.ts#L306-L335) |
| The notify effect around the completion deferred | `packages/opencode/src/tool/task.ts` | 340-372 | [link](https://github.com/Kilo-Org/kilocode/blob/26a3c1c15eb2f3d69690d1b2f157661e4799a13b/packages/opencode/src/tool/task.ts#L340-L372) |
| Delivery held while the session drains | `packages/opencode/src/kilocode/session/drain.ts` | 23-60 | [link](https://github.com/Kilo-Org/kilocode/blob/26a3c1c15eb2f3d69690d1b2f157661e4799a13b/packages/opencode/src/kilocode/session/drain.ts#L23-L60) |
| Event definitions and registry | `packages/opencode/src/bus/bus-event.ts` | 1-30 | [link](https://github.com/Kilo-Org/kilocode/blob/26a3c1c15eb2f3d69690d1b2f157661e4799a13b/packages/opencode/src/bus/bus-event.ts#L1-L30) |
| Compaction as its own session operation | `packages/opencode/src/session/compaction.ts` | file | [link](https://github.com/Kilo-Org/kilocode/blob/26a3c1c15eb2f3d69690d1b2f157661e4799a13b/packages/opencode/src/session/compaction.ts) |
| Subagent resume hint | `packages/opencode/src/kilocode/task-resume.ts` | 1-6 | [link](https://github.com/Kilo-Org/kilocode/blob/26a3c1c15eb2f3d69690d1b2f157661e4799a13b/packages/opencode/src/kilocode/task-resume.ts#L1-L6) |
| Drain is a counter, not a flag | `packages/opencode/src/kilocode/session/drain.ts` | 94-151 | [link](https://github.com/Kilo-Org/kilocode/blob/26a3c1c15eb2f3d69690d1b2f157661e4799a13b/packages/opencode/src/kilocode/session/drain.ts#L94-L151) |
| Persistent wakeup scheduler: adopt, claim, fire | `packages/opencode/src/kilocode/wakeup/index.ts` | 164-200 | [link](https://github.com/Kilo-Org/kilocode/blob/26a3c1c15eb2f3d69690d1b2f157661e4799a13b/packages/opencode/src/kilocode/wakeup/index.ts#L164-L200) |
| Scheduler limits live in the schema | `packages/opencode/src/kilocode/wakeup/schema.ts` | 12-18 | [link](https://github.com/Kilo-Org/kilocode/blob/26a3c1c15eb2f3d69690d1b2f157661e4799a13b/packages/opencode/src/kilocode/wakeup/schema.ts#L12-L18) |
| A fired wakeup resumes as a turn, not a stranger prompt | `packages/opencode/src/kilocode/wakeup/resume.ts` | 20-48 | [link](https://github.com/Kilo-Org/kilocode/blob/26a3c1c15eb2f3d69690d1b2f157661e4799a13b/packages/opencode/src/kilocode/wakeup/resume.ts#L20-L48) |
| Goal runner suspends on a process and is re-armed by its exit | `packages/opencode/src/kilocode/session/goal/runner.ts` | 405-414 | [link](https://github.com/Kilo-Org/kilocode/blob/26a3c1c15eb2f3d69690d1b2f157661e4799a13b/packages/opencode/src/kilocode/session/goal/runner.ts#L405-L414) |
| Auto-compaction seeds its own continuation message | `packages/opencode/src/session/compaction.ts` | 682-690 | [link](https://github.com/Kilo-Org/kilocode/blob/26a3c1c15eb2f3d69690d1b2f157661e4799a13b/packages/opencode/src/session/compaction.ts#L682-L690) |
| Abort has a scope: session or tree | `packages/opencode/src/server/routes/instance/httpapi/groups/session.ts` | 57-65 | [link](https://github.com/Kilo-Org/kilocode/blob/26a3c1c15eb2f3d69690d1b2f157661e4799a13b/packages/opencode/src/server/routes/instance/httpapi/groups/session.ts#L57-L65) |

The `kilocode_change` comments mark where Kilo diverges from its `opencode`
upstream — they are the fastest way to find the parts the upstream fork did not
need: background tasks, drain gates, cost propagation, resumed subagents.

Two shapes are deliberately *not* copied from the classic Cline lineage: the
VS Code extension here is a thin client (VS Code API, webview, SSE to a local
server, no agent loop), and there is no `Task` / `ask`-`say` / `TerminalRegistry`
layer at all. An ask that assumes those names is asking about Roo/Cline, not
about this pin — the agent loop, the terminals and the wakeups all live in
`packages/opencode`.

## How the two are used together

- A **design question** — "who is allowed to open a turn", "what happens to queued
  input on interrupt", "when is a wake latched" — goes to Codex. It has one answer
  per question and it is written down in one place.
- A **TypeScript question** — how to model the queue, how to hold delivery during
  compaction, how to keep a subagent resumable — goes to Kilo, whose runtime has
  the same shape as ours (`Effect`, services, a session prompt that is also the
  wake path).
- A question about **this repository's own runtime** is
  [docs/events-and-wake.en.md](events-and-wake.en.md); that page also records what
  we took from each project and where we deliberately differ.

## Citing them

Quote a path with lines and the pin, never from memory: line numbers drift with
every release, and a citation without a pin is unverifiable a week later. When a
mechanism is adopted here, the adopting commit names the reference file and lines
in its message.

The dsh-TUI upstream pin is a different thing entirely and stays in
[docs/references.en.md](references.en.md).
