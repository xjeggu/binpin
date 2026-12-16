# Changelog

## v0.1.0 (unreleased)

- `check` command: finds unverified `curl`/`wget`/remote `ADD` downloads in Dockerfiles, shell scripts and GitHub Actions workflows.
- `pin` command: adds sha256 verification to reported downloads. It reads the hash from the release checksum file, from a sibling checksum file next to the download, or computes it from the downloaded file as a fallback. `--dry-run` prints a diff and `--write` rewrites files in place.
- JSON output: `--json` prints findings (and pin results) as a JSON array.
- Ignore controls: `--ignore <glob>` skips matching files, and `# binpin: ignore` above a line suppresses that finding.
- CI: GitHub Actions workflow runs the test suite on Node 20 and 22 and runs an integration test that pins a real GitHub release.
