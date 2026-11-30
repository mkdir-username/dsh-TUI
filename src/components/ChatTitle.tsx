import { useTerminalTitle } from '../ink/hooks/use-terminal-title.js'

/**
 * The terminal tab title, as a leaf.
 *
 * A null leaf on purpose: the title changes on its own state transitions (see
 * `useTerminalTitleText`), and keeping the write here means no transcript owner
 * re-renders for it.
 */
export function ChatTitle({ title }: { title: string }): null {
  useTerminalTitle(title)
  return null
}
