/**
 * Read-only title cache over the TUI session index.
 *
 * The TUI already folds every session title into `~/.dsh-tui/session-index.json`
 * and stamps each record with the log's physical identity. A global listing can
 * reuse those records instead of decoding 2600+ logs through DSH, and only the
 * records whose stamp moved are folded again. The index is owned by the TUI:
 * this module never writes it.
 */
import { createReadStream, readFileSync, readdirSync, statSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { createZstdDecompress } from 'node:zlib'
import { join } from 'node:path'

export const INDEX_VERSION = 4
const DATA_DIR = '.dsh-tui'
const INDEX_NAME = 'session-index.json'
const SESSIONS_DIR = join('.dsh', 'sessions')
const LOG_NAME = /^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$/u
const TITLE_EVENT = '"type":"session/title"'

/** The stamp the TUI persists as `artifactStamp`; equality means the title still describes this file. */
function stampOf(stats) {
  return `${stats.dev}:${stats.ino}:${stats.birthtimeNs}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`
}

/** Title evidence from one index record, or undefined when the stamp cannot certify it. */
function readDerived(entry) {
  const derived = entry?.derived
  if (derived === null || typeof derived !== 'object') return undefined
  if (derived.titleComplete !== true) return undefined
  if (typeof derived.artifactStamp !== 'string') return undefined
  // A fallback record with a certified fold means the log carries no title event: the listing
  // reports null for it, and folding it again would only re-read megabytes.
  if (derived.titleSource === 'fallback') return { title: null, artifactStamp: derived.artifactStamp }
  if (typeof derived.title !== 'string' || derived.title === '') return undefined
  return { title: derived.title, artifactStamp: derived.artifactStamp }
}

/** Session id -> usable title evidence; empty for a missing, old or damaged index. */
export function readTitleIndex(home = process.env.HOME) {
  const entries = new Map()
  let document
  try {
    document = JSON.parse(readFileSync(join(home, DATA_DIR, INDEX_NAME), 'utf8'))
  } catch {
    return entries
  }
  if (document?.version !== INDEX_VERSION || typeof document.entries !== 'object' || document.entries === null) return entries
  for (const [id, entry] of Object.entries(document.entries)) {
    const derived = readDerived(entry)
    if (derived !== undefined) entries.set(id, derived)
  }
  return entries
}

/** Session id -> newest persisted log, from the store layout `<project>/<id>/session.vN…`. */
export function sessionLogs(home = process.env.HOME) {
  const logs = new Map()
  let projects
  try {
    projects = readdirSync(join(home, SESSIONS_DIR), { withFileTypes: true })
  } catch {
    return logs
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    let sessions
    try {
      sessions = readdirSync(join(home, SESSIONS_DIR, project.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue
      const directory = join(home, SESSIONS_DIR, project.name, session.name)
      let files
      try {
        files = readdirSync(directory)
      } catch {
        continue
      }
      let newest
      for (const name of files) {
        const match = LOG_NAME.exec(name)
        if (match === null) continue
        const version = match[1] === undefined ? 0 : Number(match[1])
        if (newest === undefined || version > newest.version) newest = { version, path: join(directory, name) }
      }
      if (newest !== undefined) logs.set(session.name, newest.path)
    }
  }
  return logs
}

/** Titles whose index stamp still matches the log bytes; everything else must be folded by DSH. */
export function freshTitles({ home = process.env.HOME, ids = [] } = {}) {
  const titles = new Map()
  if (ids.length === 0) return titles
  const index = readTitleIndex(home)
  if (index.size === 0) return titles
  const logs = sessionLogs(home)
  for (const id of ids) {
    const entry = index.get(id)
    const path = logs.get(id)
    if (entry === undefined || path === undefined) continue
    let stats
    try {
      stats = statSync(path, { bigint: true })
    } catch {
      continue
    }
    if (stampOf(stats) === entry.artifactStamp) titles.set(id, entry.title)
  }
  return titles
}

/** Latest `session/title` event text in one persisted log, or undefined when it carries none. */
export async function scanTitle(path) {
  let latest
  let source
  try {
    source = createReadStream(path)
    const input = path.endsWith('.zstd') ? source.pipe(createZstdDecompress()) : source
    const lines = createInterface({ input, crlfDelay: Infinity })
    for await (const line of lines) {
      if (!line.includes(TITLE_EVENT)) continue
      try {
        const event = JSON.parse(line)
        const title = event.data?.title
        if (typeof title === 'string' && title !== '') latest = title
      } catch {
        // A torn trailing line is normal for a live log; those sessions are folded through DSH.
      }
    }
  } catch {
    return undefined
  } finally {
    source?.destroy()
  }
  return latest
}

/** Persisted-log titles for the requested ids, scanned with bounded concurrency. */
export async function scanTitles({ home = process.env.HOME, ids = [], concurrency = 6 } = {}) {
  const titles = new Map()
  if (ids.length === 0) return titles
  const logs = sessionLogs(home)
  const queue = ids.filter(id => logs.has(id))
  let cursor = 0
  const workers = []
  for (let worker = 0; worker < Math.min(concurrency, queue.length); worker++) {
    workers.push((async () => {
      while (cursor < queue.length) {
        const id = queue[cursor++]
        const title = await scanTitle(logs.get(id))
        if (title !== undefined) titles.set(id, title)
      }
    })())
  }
  await Promise.all(workers)
  return titles
}
