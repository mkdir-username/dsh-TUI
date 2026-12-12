# Performance spike: what a long session actually costs

A session that runs for hours must stay responsive: the transcript can grow to
tens of thousands of rows while every keystroke still has to paint inside the
16 ms driver budget, and opening the session again has to feel like opening a
chat, not like loading a build. This page records where that time goes, which
numbers are load-bearing, and what the fork did about it.

## The bar this spike answers to

The original brief named one acceptance: **20–30 % sustained improvement against
the best TypeScript alternative, or removal of a reproducible long-session
degradation**, with Rust allowed only where a measurement points at it.

Where the answer is stated: [Acceptance](#acceptance) at the end. It is not met
for the per-row frame term, and it is met for the resume path.

## Method: what is judged

Three rules, each bought with a wrong conclusion earlier in the work:

- **Judge the slope, never absolute milliseconds.** A frame's constant part
  follows machine load; a per-row term does not. Both gates drive the same
  reproducer at 3000 and 12000 rows and report milliseconds per 1000 rows.
- **Sample paired and take the cheapest**, not the average: a busy runner only
  ever adds time, so the cheapest sample of each size is the least polluted one.
- **Readiness is certified, never inferred from silence.** The resume probe waits
  for the injection endpoint to name the requested session, for the first-launch
  wizard to be gone, for the prompt glyph to be painted and for `/quit` to be
  accepted. A pause in the output stream is not readiness: on an isolated HOME
  the wizard paints, goes quiet, and a byte-timing probe calls that "opened".

## Resume: a long log costs eleven seconds

Measured under a PTY against copies of two real logs in an isolated `HOME`,
five repeats each, readiness certified as above:

| Session log | first paint | session adopted | **prompt usable** |
| --- | --- | --- | --- |
| 29.2 MB | 3528 ms | 14186 ms | **15098 ms** |
| 1.6 MB | 2771 ms | 4000 ms | **4622 ms** |

The constant part of the start is real — first paint is flat at 2.8–3.5 s — but
the transcript loads *after* the first frame, and the prompt does not become
usable until that finishes: 10.5 s more for a log 18× larger.

The drift healer sat on that path. A/B on a clone of the managed release, the
only difference being the healer build:

| Build | adopted | **prompt usable** |
| --- | --- | --- |
| pre-fix healer | 14186 ms | **15098 ms** |
| fixed healer | 7026 ms | **7855 ms** |

The fix is worth more than its own CPU: the log was read several times per
resume, so every read paid the healer again.

## What one read of the log costs

Decomposed on the same 29.2 MB log (second run, warm page cache):

| Step | ms |
| --- | --- |
| `readFileSync` | 8 |
| split into zstd frames (50491) | 54 |
| decode all frames (81.3 MB of text) | 453 |
| split into 150435 lines | 116 |
| `JSON.parse` each line | 357 |
| **one full read** | **~1000** |

A resume used to decode that three times: once for the preset, once for the
model route, once for the session itself. The first two now share one read.

## Per-row frame work

`verify-frame-cost` at 3000 and 12000 rows, cheapest of three interleaved
samples per size:

| Tree | slope (ms per 1000 rows) | ratio |
| --- | --- | --- |
| before the read-projection fix | 0.789 | 1.83 |
| after it | 0.589 | 1.74 |
| after resuming the last-user-row scan | 0.511 (quiet host) / 1.056 (host load 19.5) | 1.49 |
| target | **0.25** | not judged |

The slope's noise band is wider than this fix's effect: the same tree measured
0.511 and then 1.056 while another workload held the machine at load average
19.5, and the estimator cannot cancel a load that differs between the two sizes.
The proof for such a fix is therefore the visit count, not the wall number: the
scan went from 3001 element reads per frame on an unchanged 3000-row transcript
to 2, and the slope gate remains the regression ceiling it can honestly be.

Several passes over the whole transcript ran on every frame, each one standing
in for a recomputation of the window. They were not accidents, so they are
being replaced one at a time by incremental state rather than deleted.

## Memory

`verify-memory-slope` samples the reproducer's peak RSS from outside:

| Rows | slope |
| --- | --- |
| 3000 → 12000 | 7678 KB per 1000 rows (baseline 9722, tolerance 50 %) |

The gate is noisy: three runs of the same tree gave 7678, 9722 and 12078, a
1.6× spread against a 50 % tolerance. It catches an order-of-magnitude leak, not
a regression of a few percent.

## Zone verdicts

| Zone | Verdict | Number | How it was measured |
| --- | --- | --- | --- |
| Drift healer | **fixed in TS** | 3547 → 503 ms; resume 15.1 → 7.9 s | PTY probe, A/B on a release clone |
| Log read on resume | **fixed in TS** | one read of three; ~1000 ms saved per resume | `opens` counter, read decomposition |
| Per-row frame term | **in progress in TS** | 3001 → 2 row reads per frame at one site; slope 0.789 → 0.511 quiet, 1.056 under load, target 0.25 | frame gate, element-read counter |
| Layout | **stays TS** | 245 ms of a 4737 ms synthetic open (5.2 %); yoga 0.2 % self in the hot frame | CPU profile inside the measurement window |
| linkify | **stays TS** | 0.3 % self on 12k unchanged rows | CPU profile |
| Row container | **stays TS** | rows are memoized already; the cost was visiting them, not rendering them | profile attribution 3.6 → 11.2 % |
| Compaction | **by design, not a leak** | a checkpoint appends one row and removes nothing; growth is the same session-length growth the two gates already cover | `src/channel/projection.ts`, compaction branch |
| Rust | **not started anywhere** | every measured remainder is TypeScript passes over rows; the one native-heavy step (decode + parse) is `node:zlib` and V8's `JSON.parse` | the table above |

Rust was the hypothesis this spike started from, and no zone asked for it. The
only place a language change could matter is the 1000 ms read, and that is 453 ms
of C++ zstd plus 357 ms of `JSON.parse` — a rewrite would have to replace both
native paths to win anything.

## Acceptance

- **Long-session degradation: removed, measured.** Opening the heaviest session
  in the store went from 15.1 s to 7.9 s of readiness (p50; 14.2 → 7.2 s at the
  minimum) with the healer fix alone, and the second decode of the log is gone
  on top of that. That is the brief's second branch: a reproducible
  long-session degradation, measured, fixed, and gated.
- **20–30 % against the best TS alternative: not claimed.** No rewrite was
  attempted, so there is no TS-alternative baseline to compare against; what
  exists is per-site work proven by counters (3001 → 2 row reads per frame) and a
  slope whose noise band, on a shared machine, is wider than one fix's effect.
- **The per-row frame term is not gone.** One of the passes listed in the plan
  is fixed; the rest are open, and the gate still reports `target missed`.

## What is not measured

- **Expanded history and inline re-coloring.** The reproducer holds a 120-row
  rendered window and never expands history, so neither mode is covered.
- **Growth across several compaction cycles.** The projection's behaviour is
  read from the code; no generator produces K cycles.
- **The wall-clock effect of the shared read.** The change is proven by an
  `opens` counter (2 → 1); re-measuring the wall needs the working tree's build
  copied into a release clone, because swapping the build through a symlink
  changed more than the intended file and produced incomparable numbers.
- **`verify:contract`** fails against the installed host (a replica of the host
  surface drifted); it is a separate task and fails without these changes too.

## Reproducing

```sh
node scripts/verify-frame-cost.mjs          # slope, target, regression ceiling
node scripts/verify-memory-slope.mjs        # peak RSS slope
node --import tsx/esm scripts/verify-last-user-row.ts      # frame scan cost, counted
node --import tsx/esm scripts/verify-resume-composition.ts # one read per resume
node scripts/perf-resume-pty.mjs --reps 5   # real PTY resume, readiness certified
```

`perf-resume-pty.mjs` boots the installed profile against a copy of a session log
in an isolated `HOME`; `--session <id>` picks the log, `--runtime-root <dir>`
measures an isolated or cloned release, `--tui-lib <dir>` swaps in a working
tree's build.
