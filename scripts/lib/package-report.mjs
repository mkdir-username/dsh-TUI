/**
 * `npm pack --json` report.
 *
 * npm 10 runs `prepare` on `npm pack` even under `--ignore-scripts`, and the
 * lifecycle output lands on the same stream as the report, so the JSON may
 * start after a few log lines (2026-11-29). A log line can itself start with
 * `[` (`[notify-helper] …`), so every candidate start is tried until one
 * parses.
 */
export function parseReport(text) {
  let offset = 0
  let reports
  for (;;) {
    const at = text.slice(offset).search(/^(?:\[|\{)/m)
    if (at === -1) throw new Error('npm pack did not print a report')
    try {
      reports = JSON.parse(text.slice(offset + at))
      break
    } catch {
      offset += at + 1
    }
  }
  const report = Array.isArray(reports) ? reports[0] : Object.values(reports)[0]
  if (report === undefined || !Array.isArray(report.files)) {
    throw new Error('npm pack did not return a package file list')
  }
  return report
}
