---
name: release
description: Publish a version of this fork, or answer how a push differs from a release. Use for release and publication requests; writing release notes is the release-notes skill, and committing a change is the ordinary push lane.
---

Run the door, then the lane it names. `docs/releasing.en.md` is the authority;
this skill does not restate its rules.

1. `pnpm release --check` prints the three lanes, the one this invocation drives,
   and the commands it would run. It changes nothing.
2. Package release, on an explicit request: set `version`, write
   `.github/release-notes/<tag>.md` when the change needs a hand-written summary,
   then `pnpm release --go`. The tag push starts `publish.yml`, which publishes to
   npm and creates the GitHub Release; confirm both afterwards.
3. Managed runtime release, on an explicit request: the candidate, the acceptance
   run, `proof` and `go` are in the runtime lane of that page. Publish the package
   first.
4. Refused? The refusal names its fix. A tag whose version is on npm means the
   release happened — a new patch version follows, never a moved tag; a tag
   without a published version resumes with `pnpm release --resume`.
5. Report the tag, the npm version, and the Release URL. Notes belong to
   `release-notes`; a plain commit belongs to the push lane and needs no release.
