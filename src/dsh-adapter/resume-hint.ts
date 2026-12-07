/**
 * The one command that brings a detached session back, shared by every hint
 * the TUI prints (a giving-up restart, `/fork`'s detached copy, the exit line).
 *
 * Kept out of `plugin.ts` so a channel action can ask for the command without
 * importing the runtime module it is mounted by.
 */
import { readModelPref, type ModelPref } from '../modelPrefs.js'
import { DEFAULT_MODEL_ROUTE } from '../modelRoute.js'

/**
 * What a launcher wrapper (`ds`, a project script) exports to say how it was
 * invoked, so the resume hint can replay the whole launch instead of only the
 * composition.
 */
export const LAUNCHER_ENV = 'DSH_LAUNCHER'

/**
 * The real way back into a session after the TUI process is gone. The
 * package ships no `dsh-tui` bin — resuming means feeding the session id
 * through `DSH_TUI_RESUME_SESSION` (what cordis.patch.yml's `sessionId`
 * reads) and
 * booting the same profile; on Windows the repo's dsh-tui.cmd wrapper
 * does this via --resume + ~/.dsh-tui/resume.txt.
 *
 * The composition alone is not the launch: a wrapper that selected a route
 * (`--ollama`, the direct-DeepSeek barrier) also exported that route's address,
 * token and patches, and the route itself lives in the profile rather than in
 * the composition. Replaying `dsh --config cordis.yml` for such a session
 * started a process with no adapter for the route the session is pinned to,
 * and the first turn died as `no adapter registered for provider "ollama"`
 * (field evidence 2026-11-17). When the wrapper names itself through
 * {@link LAUNCHER_ENV} the hint replays it verbatim; otherwise it says the
 * route must be supplied, instead of promising a command that cannot serve it.
 *
 * A launcher that is the `ds` wrapper gets `-r` instead of the env handoff: the
 * wrapper resolves the argument itself and refuses loudly rather than opening a
 * cold session. The argument is the session's own name when there is one (that
 * is what `/resume` showed the user, and `ds` resolves it back to this exact
 * session) and the raw id otherwise — a long first-prompt title is not a name
 * anyone recognizes, and a `/fork` copy is made moments before it has to be
 * entered, while its name and short id are not in the session index yet. A full
 * id takes the resolver's id path and needs no cache at all.
 */
/**
 * The command that starts a release installed under `~/.dsh/runtime`.
 *
 * Such a process has no source tree: `dsh --config cordis.yml` dies there with
 * "profile is required". The launcher script that owns `runtime/current` is the
 * one entry both a checkout install and a managed one leave installed.
 */
function managedEntry(): string | undefined {
  const install = (process.env['DSH_INSTALL_DIR'] ?? '').trim().replace(/\\/g, '/')
  return /\/\.dsh\/runtime\/(?:releases\/[^/]+\/|current\/)/.test(install)
    ? 'node ~/.dsh/bin/dsh-runtime.mjs run'
    : undefined
}

export function resumeCommand(profile: string | undefined, sessionId: string, pref: ModelPref | undefined = readModelPref(), title?: string): string {
  if (process.platform === 'win32') return `dsh-tui --resume ${sessionId}`
  const launcher = (process.env[LAUNCHER_ENV] ?? '').trim()
  if (launcher !== '') {
    const name = hintSessionName(title)
    const [command = ''] = launcher.split(/\s+/, 1)
    // `ds -r`: the wrapper owns resolution (its route flags stay in front of the
    // resume flag) and refuses loudly instead of dropping into a cold session.
    // A `/fork` copy arrives without a name and takes the raw id: the session
    // index refreshes on a listing, so a name or a short id of a copy made a
    // moment ago still resolves to nothing, while a full id needs no cache.
    if (command === 'ds') return `${launcher} -r ${name === undefined ? sessionId : posixQuote(name)}`
    return `DSH_TUI_RESUME_SESSION=${sessionId} ${launcher}`
  }
  const boot = profile === undefined ? managedEntry() ?? 'dsh --config cordis.yml' : `dsh --profile ${profile}`
  // The bare composition mounts no configurable providers; naming it for a
  // session on a launcher route would be a promise this launch cannot keep.
  const caution = pref === undefined || pref.provider === DEFAULT_MODEL_ROUTE.provider
    ? ''
    : `\n(this session runs on «${pref.provider}», which the bare composition does not mount: start it with the same command you used, e.g. \`ds\`)`
  return `DSH_TUI_RESUME_SESSION=${sessionId} ${boot}${caution}`
}

/** Longest title repeated in the hint; longer ones are first-prompt excerpts. */
const MAX_HINT_NAME = 100

/** The name `/resume` showed, folded to one line fit for a command argument. */
export function hintSessionName(title: string | undefined): string | undefined {
  const name = (title ?? '').replace(/\s+/g, ' ').trim()
  return name === '' || name.length > MAX_HINT_NAME ? undefined : name
}

/** A value as one POSIX shell word, so a title with quotes stays copy-pasteable. */
export function posixQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}
