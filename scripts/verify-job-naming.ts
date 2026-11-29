/**
 * Background-operation naming gate: every rule of `describeOperation` and the
 * invariants no single row can state. A title summarizes the operation's own
 * command/description, so a job never reads as a registry id.
 *
 * Run: node --import tsx/esm scripts/verify-job-naming.ts
 */

import {
  OPERATION_TITLE_MAX,
  describeOperation,
  describeShellCommand,
  operationKindLabel,
} from '../src/jobOperation.js'

process.env.DSH_TUI_LANG = 'en'

let failed = 0
function check(name: string, actual: unknown, expected: unknown): void {
  const ok = actual === expected
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
  if (!ok) {
    console.log(`        expected: ${JSON.stringify(expected)}`)
    console.log(`        actual:   ${JSON.stringify(actual)}`)
    failed += 1
  }
}
function checkTrue(name: string, ok: boolean, detail = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === '' ? '' : ` (${detail})`}`)
  if (!ok) failed += 1
}

/** Every shell rule and every composition path, including the bad case. */
const SHELL: ReadonlyArray<readonly [string, string]> = [
  ['sleep 10', 'Wait 10s'],
  ['sleep 110; ls -1t /tmp/artifacts/*.md | head -3', 'Wait 110s → List newest files (first 3)'],
  ['cd /repo && git status --short', 'Check the working tree'],
  ['cd /repo && git log --oneline -5 && git status', 'Show recent commits → Check the working tree'],
  ['cd /repo', 'Change directory'],
  ['grep -rn "background job" src | head -20', 'Search for "background job" in src (first 20)'],
  ['cat a.json | jq .x', 'Read a.json → Inspect JSON'],
  ['echo "---" && ls', 'List files'],
  ['sed -n 10,20p a.ts', 'Read lines 10-20 of a.ts'],
  ['sed -i s/a/b/ a.ts', 'Edit a.ts'],
  ['find /repo -name "*.ts"', 'Find files matching *.ts in repo'],
  ['find /Users/x/.dsh -newermt "-6 hours"', 'Find recently changed files in .dsh'],
  ['head -3', 'Show the first 3 lines'],
  ['head -3 a.log', 'Read the first 3 lines of a.log'],
  ['tail -f a.log', 'Follow a.log'],
  ['wc -l a.ts', 'Count lines in a.ts'],
  ['ls -la /tmp/x', 'List x'],
  ['ls -d */', 'List directories'],
  ['git diff', 'Show changes'],
  ['git commit -m x', 'Commit changes'],
  ['git checkout main', 'Switch branches'],
  ['npm test', 'Run tests'],
  ['pnpm install --frozen-lockfile', 'Install dependencies'],
  ['npm run build', 'Build'],
  ['bun test', 'Run tests'],
  ['bun scripts/x.ts', 'Run x.ts'],
  ['npx tsc --noEmit', 'Typecheck'],
  ['node --import tsx/esm scripts/verify-jobs-panel.tsx', 'Run verify-jobs-panel.tsx'],
  ['node -e "console.log(1)"', 'Run Node script'],
  ["python3 - <<'PY'\nprint(1)\nPY", 'Run Python script'],
  ['bash -c "make"', 'Run shell command'],
  ['curl -sS https://api.example.com/x?token=abc -H "Authorization: Bearer sk-secret"', 'Fetch api.example.com'],
  ['curl -o out.zip https://example.com/a.zip', 'Download from example.com'],
  ['ssh host ls', 'Run a command on host'],
  ['mkdir -p /tmp/x', 'Create x'],
  ['rm -rf /tmp/x', 'Delete x'],
  ['cp a b', 'Copy a'],
  ['mv a b', 'Move a'],
  ['chmod +x a', 'Change permissions on a'],
  ['tar xf a.tar', 'Extract a.tar'],
  ['ps aux', 'List processes'],
  ['kill 123', 'Stop process 123'],
  ['df -h', 'Check disk space'],
  ['make all', 'Build all'],
  ['gh run watch 42', 'Watch CI run 42'],
  ['gh pr checks', 'Check PR status'],
  ['docker ps', 'List containers'],
  ['kubectl get pods', 'Show pods'],
  ['mdfind -name foo', 'Search Spotlight for "foo"'],
  ['tesseract img stdout', 'Read text from img'],
  ['ffmpeg -i a.mp4 b.mp4', 'Run ffmpeg'],
  ['./scripts/run.sh', 'Run run.sh'],
  ['echo 🚀', 'Print text'],
]
for (const [command, expected] of SHELL) check(command, describeShellCommand(command), expected)

/** Kinds that never carry a shell command. */
check('subagent keeps its description', describeOperation({ kind: 'subagent', label: 'Audit the auth flow' }), 'Audit the auth flow')
check('workflow keeps its name', describeOperation({ kind: 'workflow', label: 'nightly release' }), 'nightly release')
check('pty text is never echoed', describeOperation({ kind: 'pty-send', label: 'sk-secret' }), 'Send terminal input')
check('unknown kind with a label', describeOperation({ kind: 'my-tool', label: 'do work' }), 'do work')
check('bash without a label', describeOperation({ kind: 'bash', label: '' }), 'Run a shell command')
check('pwsh without a label', describeOperation({ kind: 'pwsh', label: '' }), 'Run a PowerShell command')
check('subagent without a label', describeOperation({ kind: 'subagent', label: '' }), 'Delegate a task')
check('workflow without a label', describeOperation({ kind: 'workflow', label: '' }), 'Run a workflow')
check('id-shaped label', describeOperation({ kind: 'bash', label: 'bash-86142abd3173412d' }), 'Run a shell command')
check('kind badge keeps powershell narrow', operationKindLabel('powershell'), 'pwsh')
check('kind badge keeps pty narrow', operationKindLabel('pty-send'), 'pty')

/** Invariants no table row can state. */
const long = `sleep 10; ${'x '.repeat(400)}`
checkTrue('long command stays bounded', describeShellCommand(long).length <= OPERATION_TITLE_MAX, String(describeShellCommand(long).length))
checkTrue('long command is one line', !/\n/.test(describeShellCommand(long)))
checkTrue(
  'no credential reaches the title',
  !/sk-|Bearer|token=/.test(describeShellCommand('curl -H "Authorization: Bearer sk-secret" https://h/x?token=abc')),
)
checkTrue('deterministic', describeShellCommand('git status') === describeShellCommand('git status'))
check('empty command', describeShellCommand('   '), 'Run a shell command')

console.log(`\n${failed === 0 ? 'OK' : 'FAILED'}: ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
