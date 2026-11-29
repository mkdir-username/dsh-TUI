/**
 * Background-operation naming. A registry id names a log record, not a task:
 * every user-facing surface asks this module for a title derived from the
 * operation's own label — the shell command, a delegation description or a
 * workflow name. Pure and deterministic, so a job reads the same on the first
 * frame, after `--resume`, and in a replayed transcript.
 *
 * Titles are command-derived data, not dictionary copy: the command is
 * English machine text and a title summarizes it. No user input is compiled
 * into a regular expression, so a hostile command cannot cause ReDoS.
 */

/** Upper bound on a generated title. Callers may truncate further by width. */
export const OPERATION_TITLE_MAX = 72

/** The identity a title is derived from (a structural subset of JobRow). */
export interface OperationIdentity {
  readonly kind: string
  readonly label: string
}

const SHELL_KINDS = new Set(['bash', 'sh', 'zsh', 'dash', 'pwsh', 'powershell', 'winbash', 'shell'])
const REGISTRY_ID = /^(?:[a-z][a-z0-9_-]*-)?[0-9a-f]{8,}$|^[a-z][a-z0-9_-]*-\d+$/i
const HEX_HASH = /^[0-9a-f]{16,}$/i
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DURATION = /^\d+(?:\.\d+)?[smhd]?$/
const ARCHIVE = /\.(?:tar|tgz|tar\.gz|gz|xz|bz2|zip)$/i

const singleLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

const basename = (path: string): string => {
  const trimmed = path.replace(/[?#].*$/, '').replace(/\/+$/, '')
  const at = trimmed.lastIndexOf('/')
  return at === -1 ? trimmed : trimmed.slice(at + 1)
}

const isIdLike = (text: string): boolean => HEX_HASH.test(text) || UUID.test(text)

function truncate(text: string): string {
  const flat = singleLine(text)
  const chars = [...flat]
  return chars.length <= OPERATION_TITLE_MAX ? flat : `${chars.slice(0, OPERATION_TITLE_MAX - 1).join('')}…`
}

/** The short, human form of a path-like operand; a hash or UUID is never a name. */
function target(value: string | undefined, fallback: string): string {
  if (value === undefined || value === '') return fallback
  const name = basename(value)
  return name === '' || isIdLike(name) ? fallback : name
}

/** A stable, user-facing badge for the fixed panel cell (kept narrow). */
export function operationKindLabel(kind: string): string {
  const normalized = kind.trim().toLowerCase()
  if (normalized === 'powershell') return 'pwsh'
  if (normalized === 'pty-send') return 'pty'
  return normalized === '' ? 'task' : normalized
}

export function describeOperation(operation: OperationIdentity): string {
  const kind = operation.kind.trim().toLowerCase()
  // A terminal input carries text, and that text may be a secret: never render it.
  if (kind === 'pty-send' || kind === 'pty') return 'Send terminal input'
  const label = singleLine(operation.label)
  // The id guard runs before the shell path too: a label that IS the registry
  // id (a resumed/legacy record) must never become `Run bash-8614…`.
  if (label !== '' && !REGISTRY_ID.test(label)) {
    return SHELL_KINDS.has(kind) ? describeShellCommand(operation.label) : truncate(label)
  }
  switch (kind) {
    case 'bash':
    case 'sh':
    case 'zsh':
    case 'dash':
    case 'winbash':
    case 'shell':
      return 'Run a shell command'
    case 'pwsh':
    case 'powershell':
      return 'Run a PowerShell command'
    case 'subagent':
    case 'task':
      return 'Delegate a task'
    case 'workflow':
      return 'Run a workflow'
    default:
      return kind === '' ? 'Run a background operation' : `Run a ${kind} operation`
  }
}

export function describeShellCommand(command: string): string {
  const text = singleLine(command)
  if (text === '') return 'Run a shell command'
  // A heredoc body is script text, not shell syntax: describe the launcher only,
  // so a `;` or `|` inside the document cannot become a fake step. Otherwise one
  // script line is one step — a `cd` line must not swallow the line after it.
  const segments = command.includes('<<')
    ? [text]
    : splitSegments(command).map(segment => singleLine(segment)).filter(segment => segment !== '')
  const steps = segments
    .map(wordsOf)
    .map(stripWrappers)
    .map(withoutRedirections)
    .filter(step => step.length > 0)
  const described: string[] = []
  for (const step of steps) {
    const program = basename(step[0] ?? '')
    if (program === 'cd') continue
    if ((program === 'echo' || program === 'printf') && steps.length > 1 && isSeparator(step.slice(1))) continue
    const quantifier = headOrTailQuantifier(step)
    if (quantifier !== undefined && described.length > 0) {
      described[described.length - 1] = `${described[described.length - 1]} (${quantifier})`
      continue
    }
    described.push(describeStep(step, 0))
  }
  if (described.length === 0) {
    return steps.some(step => basename(step[0] ?? '') === 'cd') ? 'Change directory' : 'Run a shell command'
  }
  return truncate(described.join(' → '))
}

/** Split on top-level `;`, `&&`, `||`, `|` and newlines, honoring quotes and escapes. */
function splitSegments(text: string): string[] {
  const segments: string[] = []
  let current = ''
  let quote: string | undefined
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!
    if (quote !== undefined) {
      current += char
      if (char === quote) quote = undefined
      continue
    }
    if (char === '\\') {
      current += char + (text[index + 1] ?? '')
      index += 1
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current += char
      continue
    }
    if (char === ';' || char === '\n') {
      segments.push(current)
      current = ''
      continue
    }
    if (char === '|') {
      segments.push(current)
      current = ''
      if (text[index + 1] === '|' || text[index + 1] === '&') index += 1
      continue
    }
    if (char === '&' && text[index + 1] === '&') {
      segments.push(current)
      current = ''
      index += 1
      continue
    }
    current += char
  }
  segments.push(current)
  return segments
}

/** One segment to words: quote-aware, quotes stripped, escapes kept as the escaped char. */
function wordsOf(segment: string): string[] {
  const words: string[] = []
  let current = ''
  let quote: string | undefined
  let started = false
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index]!
    if (quote !== undefined) {
      if (char === quote) {
        quote = undefined
        continue
      }
      current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      started = true
      continue
    }
    if (char === '\\') {
      current += segment[index + 1] ?? ''
      started = true
      index += 1
      continue
    }
    if (/\s/.test(char)) {
      if (started) words.push(current)
      current = ''
      started = false
      continue
    }
    current += char
    started = true
  }
  if (started) words.push(current)
  return words
}

const WRAPPERS = new Set(['sudo', 'env', 'nohup', 'nice', 'time', 'command', 'stdbuf', 'timeout'])
const WRAPPER_ARGS = new Set(['-u', '-g', '-p', '-C', '-h', '-r', '-t', '-U', '-n'])

/** Drop `sudo -u root`, `env FOO=1`, `nohup`, `nice -n 5`, `time`, `timeout 30` prefixes. */
function stripWrappers(words: readonly string[]): string[] {
  let list = [...words]
  let guard = 0
  while (list.length > 0 && guard < 4) {
    const program = basename(list[0] ?? '')
    if (!WRAPPERS.has(program)) break
    guard += 1
    list = list.slice(1)
    while (list.length > 0) {
      const next = list[0]!
      if (next.startsWith('-')) {
        const flag = next
        list = list.slice(1)
        if (WRAPPER_ARGS.has(flag) && list.length > 0) list = list.slice(1)
        continue
      }
      if (program === 'timeout' && DURATION.test(next)) {
        list = list.slice(1)
        continue
      }
      if (program === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(next)) {
        list = list.slice(1)
        continue
      }
      break
    }
  }
  return list
}

/** `ls > out`, `cmd 2>&1`: redirections are syntax, not arguments. */
function withoutRedirections(words: readonly string[]): string[] {
  const kept: string[] = []
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!
    if (/^\d*>>?$/.test(word) || /^\d*>&\d+$/.test(word)) {
      if (/^\d*>>?$/.test(word)) index += 1
      continue
    }
    kept.push(word)
  }
  return kept
}

/** A pipeline tail `head -N` / `tail -N` with no file operand folds into the previous step. */
function headOrTailQuantifier(words: readonly string[]): string | undefined {
  const program = basename(words[0] ?? '')
  if (program !== 'head' && program !== 'tail') return undefined
  const args = words.slice(1)
  let count: string | undefined
  let file = false
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (/^-\d+$/.test(arg)) {
      count = arg.slice(1)
      continue
    }
    if (arg === '-n') {
      count = args[index + 1]
      index += 1
      continue
    }
    if (arg.startsWith('-')) continue
    file = true
  }
  if (file) return undefined
  return `${program === 'head' ? 'first' : 'last'} ${count ?? '10'}`
}

/** `echo ---` / `echo ===` segments are separators, not steps. */
function isSeparator(args: readonly string[]): boolean {
  if (args.length === 0) return false
  return args.every(arg => /^[-=_*~#\s|]+$/.test(arg))
}

function describeStep(words: readonly string[], depth: number): string {
  const program = basename(words[0] ?? '')
  const args = words.slice(1)
  const operands = args.filter(arg => !arg.startsWith('-'))
  const first = operands[0]
  const last = [...operands].reverse()[0]
  switch (program) {
    case 'sleep': {
      if (first === undefined) return 'Wait'
      return `Wait ${/^\d+(?:\.\d+)?$/.test(first) ? `${first}s` : first}`
    }
    case 'ls': {
      const flags = args.filter(arg => arg.startsWith('-') && !arg.startsWith('--')).join('')
      if (flags.includes('t')) return 'List newest files'
      if (flags.includes('d')) return 'List directories'
      const glob = first !== undefined && first.includes('*')
      return first === undefined || glob ? 'List files' : `List ${target(first, 'files')}`
    }
    case 'find': {
      const location = args[0] !== undefined && !args[0].startsWith('-') ? args[0] : undefined
      const nameAt = args.findIndex(arg => arg === '-name' || arg === '-iname')
      const pattern = nameAt >= 0 ? args[nameAt + 1] : undefined
      const recent = args.some(arg => arg.startsWith('-newer'))
      const what = recent ? 'recently changed files' : 'files'
      return truncate(`Find ${what}${pattern === undefined ? '' : ` matching ${pattern}`}${location === undefined ? '' : ` in ${target(location, 'the tree')}`}`)
    }
    case 'grep':
    case 'rg':
    case 'ag':
    case 'ack': {
      const pattern = shorten(first, 40)
      const where = target(operands[1], '')
      return pattern === '' ? 'Search files' : `Search for "${pattern}"${where === '' ? '' : ` in ${where}`}`
    }
    case 'sed': {
      if (args.some(arg => arg.startsWith('-i'))) return `Edit ${target(last, 'the file')}`
      const lines = first === undefined ? undefined : /^(\d+),(\d+)p$/.exec(first)
      if (lines !== null && lines !== undefined) return `Read lines ${lines[1]}-${lines[2]} of ${target(operands[1], 'the file')}`
      return `Filter ${target(last, 'the file')}`
    }
    case 'awk':
      return `Process ${target(last, 'the file')}`
    case 'cat':
    case 'bat':
    case 'less':
    case 'more':
      return `Read${first === undefined ? '' : ` ${target(first, 'the file')}`}`
    case 'head':
    case 'tail': {
      const follow = program === 'tail' && args.some(arg => arg.startsWith('-f'))
      const count = args.find(arg => /^-\d+$/.test(arg))?.slice(1)
      const file = operands.find(arg => !/^\d+$/.test(arg))
      if (follow) return `Follow ${target(file, 'the log')}`
      const what = count === undefined ? (program === 'head' ? 'the start' : 'the end') : `the ${program === 'head' ? 'first' : 'last'} ${count} lines`
      return file === undefined ? `Show ${what}` : `Read ${what} of ${target(file, 'the file')}`
    }
    case 'wc': {
      const flag = args.find(arg => /^-[lwcm]$/.test(arg))
      const what = flag === '-w' ? 'words' : flag === '-c' || flag === '-m' ? 'characters' : 'lines'
      return `Count ${what}${first === undefined ? '' : ` in ${target(first, 'the file')}`}`
    }
    case 'sort':
      return first === undefined ? 'Sort output' : `Sort ${target(first, 'the file')}`
    case 'uniq':
      return 'Remove duplicate lines'
    case 'cut':
    case 'tr':
    case 'column':
      return 'Transform text'
    case 'jq': {
      const file = operands[1]
      return `Inspect JSON${file === undefined ? '' : ` in ${target(file, 'the file')}`}`
    }
    case 'echo':
    case 'printf':
      return 'Print text'
    case 'export':
    case 'set':
    case 'unset':
      return 'Set environment variables'
    case 'git':
      return describeGit(args)
    case 'npm':
    case 'yarn':
    case 'pnpm':
    case 'bun':
      return describePackageManager(program, args)
    case 'npx':
      return depth >= 1 ? 'Run a command' : describeStep(args, depth + 1)
    case 'node': {
      if (args.includes('-e') || args.includes('--eval') || args.includes('-')) return 'Run Node script'
      if (args.includes('-v') || args.includes('--version')) return 'Check Node version'
      const script = skipFlagValues(args).find(arg => !arg.startsWith('-'))
      return script === undefined ? 'Start Node' : `Run ${target(script, 'a Node script')}`
    }
    case 'python':
    case 'python3':
    case 'py': {
      if (args.includes('-c') || args.includes('-')) return 'Run Python script'
      const script = skipFlagValues(args).find(arg => !arg.startsWith('-'))
      return script === undefined ? 'Start Python' : `Run ${target(script, 'a Python script')}`
    }
    case 'sh':
    case 'bash':
    case 'zsh':
    case 'dash':
    case 'pwsh':
    case 'powershell': {
      const powershell = program === 'pwsh' || program === 'powershell'
      if (args.some(arg => arg === '-c' || arg === '/c' || arg === '-Command' || arg === '-command')) {
        return powershell ? 'Run PowerShell script' : 'Run shell command'
      }
      if (powershell) {
        const script = skipFlagValues(args).find(arg => !arg.startsWith('-'))
        return script === undefined ? 'Run a PowerShell command' : `Run ${target(script, 'a PowerShell script')}`
      }
      const script = skipFlagValues(args).find(arg => !arg.startsWith('-'))
      return script === undefined ? 'Run shell command' : `Run ${target(script, 'a shell script')}`
    }
    case 'tsc':
      return 'Typecheck'
    case 'curl':
    case 'wget':
    case 'http': {
      const host = hostOf(args.find(arg => /:\/\//.test(arg)))
      const download = args.some(arg => arg === '-o' || arg === '-O' || arg === '--output' || arg === '--output-document')
      return download ? `Download from ${host}` : `Fetch ${host}`
    }
    case 'ssh':
      return `Run a command on ${target(first, 'the host')}`
    case 'scp':
    case 'rsync': {
      const remote = args.find(arg => /^[\w.@-]+:/.test(arg))
      return `Copy files to/from ${target(remote?.replace(/:.*$/, ''), 'the host')}`
    }
    case 'mkdir':
      return `Create ${target(last, 'a directory')}`
    case 'rm':
    case 'rmdir':
      return `Delete ${target(last, 'files')}`
    case 'mv':
      return `Move ${target(first, 'files')}`
    case 'cp':
      return `Copy ${target(first, 'files')}`
    case 'touch':
      return `Create ${target(last, 'a file')}`
    case 'chmod':
      return `Change permissions on ${target(last, 'the file')}`
    case 'chown':
      return `Change owner of ${target(last, 'the file')}`
    case 'ln':
      return `Link ${target(first, 'the file')}`
    case 'ps':
      return 'List processes'
    case 'pgrep':
    case 'pidof':
      return `Find process ${shorten(first, 24) || ''}`.trim()
    case 'kill':
    case 'pkill':
    case 'killall':
      return `Stop process ${target(last, '')}`.trim()
    case 'df':
      return 'Check disk space'
    case 'du':
      return `Measure disk usage of ${target(first, 'the tree')}`
    case 'tar':
    case 'unzip':
    case 'gunzip':
    case 'xz': {
      const archive = [...operands].reverse().find(arg => ARCHIVE.test(arg)) ?? last
      return `Extract ${target(archive, 'the archive')}`
    }
    case 'zip':
      return `Archive ${target(first, 'the archive')}`
    case 'docker': {
      const sub = first?.toLowerCase()
      if (sub === 'ps') return 'List containers'
      if (sub === 'build') return 'Build an image'
      if (sub === 'run') return 'Run a container'
      return `Docker ${sub ?? ''}`.trim()
    }
    case 'kubectl': {
      const sub = operands[0]?.toLowerCase()
      const resource = operands[1]
      if (sub === 'get') return resource === undefined ? 'Show resources' : `Show ${resource}`
      if (sub === 'apply') return 'Apply a manifest'
      if (sub === 'logs') return 'Read logs'
      return `Kubernetes ${sub ?? ''}`.trim()
    }
    case 'make':
      return first === undefined ? 'Build' : `Build ${first}`
    case 'open':
      return `Open ${target(first, 'the path')}`
    case 'osascript':
      return 'Run AppleScript'
    case 'defaults':
      return 'Change a macOS setting'
    case 'launchctl':
      return 'Manage a launch service'
    case 'brew':
      return `Homebrew ${first ?? ''}`.trim()
    case 'gh':
      return describeGh(args)
    case 'mdfind': {
      const at = args.findIndex(arg => arg === '-name')
      const query = at >= 0 ? args[at + 1] : first
      return `Search Spotlight${query === undefined ? '' : ` for "${shorten(query, 40)}"`}`
    }
    case 'tesseract':
      return `Read text from ${target(first, 'the image')}`
    case 'file':
      return `Identify ${target(first, 'a file')}`
    case 'date':
      return 'Show the time'
    case 'test':
    case '[':
      return 'Check a condition'
    case 'readlink':
    case 'realpath':
      return `Resolve ${target(first, 'the path')}`
    case 'diff':
      return 'Compare files'
    case 'base64':
    case 'shasum':
    case 'md5':
    case 'sha256sum':
      return 'Hash data'
    default:
      return `Run ${program === '' ? 'a command' : target(program, 'a command')}`
  }
}

/** `git [-C path] <sub> …` — global flags never become the subcommand. */
function describeGit(args: readonly string[]): string {
  const rest = [...args]
  while (rest.length > 0 && rest[0]!.startsWith('-')) {
    const flag = rest[0]!
    rest.shift()
    if ((flag === '-C' || flag === '-c') && rest.length > 0) rest.shift()
  }
  const sub = rest[0]?.toLowerCase()
  switch (sub) {
    case 'status': return 'Check the working tree'
    case 'log': return 'Show recent commits'
    case 'diff': return 'Show changes'
    case 'show': return 'Show a commit'
    case 'branch': return 'List branches'
    case 'checkout':
    case 'switch': return 'Switch branches'
    case 'add': return 'Stage changes'
    case 'commit': return 'Commit changes'
    case 'push': return 'Push the branch'
    case 'pull':
    case 'fetch': return 'Update from the remote'
    case 'merge': return 'Merge branches'
    case 'rebase': return 'Rebase the branch'
    case 'stash': return 'Stash changes'
    case 'worktree': return 'Manage worktrees'
    case 'blame': return 'Trace the lines'
    case 'rev-parse': return 'Resolve the revision'
    case 'grep': return 'Search the repository'
    default: return sub === undefined ? 'Run Git' : `Git ${sub}`
  }
}

/** `npm run <script>` names the script when it is one of the well-known verbs. */
function describePackageManager(program: string, args: readonly string[]): string {
  const words = skipFlagValues(args)
  const sub = words[0]?.toLowerCase()
  if (sub === 'test' || sub === 't') return 'Run tests'
  if (sub === 'install' || sub === 'i' || sub === 'ci' || sub === 'add') return sub === 'add' ? 'Add a package' : 'Install dependencies'
  if (sub === 'build') return 'Build'
  if (sub === 'lint') return 'Lint'
  if (sub === 'typecheck' || sub === 'tsc') return 'Typecheck'
  if (sub === 'dev' || sub === 'start') return 'Start the dev server'
  if (sub === 'update' || sub === 'upgrade') return 'Update packages'
  if (sub === 'run' || sub === 'run-script') {
    const script = words[1]
    if (script === undefined) return 'Run a script'
    if (script === 'build') return 'Build'
    if (script === 'test') return 'Run tests'
    if (script === 'lint') return 'Lint'
    if (script === 'typecheck') return 'Typecheck'
    if (script === 'dev' || script === 'start') return 'Start the dev server'
    return `Run ${basename(script)}`
  }
  if (sub === 'exec' || sub === 'dlx') {
    const command = words[1]
    return command === undefined ? 'Run a command' : `Run ${basename(command)}`
  }
  const script = words.find(word => !word.startsWith('-') && /\.(?:[cm]?[jt]sx?|sh)$/i.test(word))
  if (script !== undefined) return `Run ${basename(script)}`
  return sub === undefined ? `Run ${program}` : `Run ${program} ${sub}`
}

function describeGh(args: readonly string[]): string {
  const words = args.filter(arg => !arg.startsWith('-'))
  const [group, action] = words
  if (group === 'run' && action === 'watch') {
    const run = words.find(word => /^\d+$/.test(word))
    return run === undefined ? 'Watch a CI run' : `Watch CI run ${run}`
  }
  if (group === 'pr' && action === 'checks') return 'Check PR status'
  if (group === 'pr' && action === 'create') return 'Create a pull request'
  return `GitHub CLI ${action ?? group ?? ''}`.trim()
}

/** Drop `--flag value` pairs so the first remaining word is a real operand. */
function skipFlagValues(args: readonly string[]): string[] {
  const kept: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (arg.startsWith('-')) {
      // A flag directly followed by a value (no `--flag=value` form here).
      if (!arg.includes('=') && index + 1 < args.length && !args[index + 1]!.startsWith('-')) index += 1
      continue
    }
    kept.push(arg)
  }
  return kept
}

function shorten(value: string | undefined, max: number): string {
  if (value === undefined) return ''
  const chars = [...value.replace(/["']/g, '')]
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('')}…`
}

function hostOf(url: string | undefined): string {
  if (url === undefined || url === '') return 'the URL'
  const withoutScheme = url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
  const host = withoutScheme.split(/[/?#]/)[0] ?? ''
  return host === '' ? 'the URL' : host
}
