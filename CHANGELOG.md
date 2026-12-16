# Changelog

## v0.1.0 (unreleased)

- `check` command: finds unverified `curl`/`wget`/remote `ADD` downloads in
  Dockerfiles, shell scripts and GitHub Actions workflows.
- `check` also scans GitLab CI (`.gitlab-ci.yml`), CircleCI
  (`.circleci/config.yml`), Azure Pipelines (`azure-pipelines.yml`),
  Makefiles and `*.mk`, Taskfiles (`Taskfile.yml`) and justfiles.
- `pin` command: adds sha256 verification to reported downloads. It reads the
  hash from the release checksum file, from a sibling checksum file next to the
  download, or computes it from the downloaded file as a fallback. `--dry-run`
  prints a diff and `--write` rewrites files in place.
- `verify` command: downloads already pinned files again and reports
  `ok`, `mismatch` or `error`. Supports `echo "<hash>  <file>" | sha256sum -c -`
  pins after `curl`/`wget` and `ADD --checksum=sha256:<hash>`. Uses 4 parallel
  requests with a 60 s timeout per download.
- SARIF 2.1.0 output: `check --format sarif` writes results for GitHub code
  scanning. `--json` stays as an alias for `--format json`; text is the default.
  Rules: `unverified-binary`, `unverified-archive`, `unverified-package`,
  `pipe-to-shell` and `stale-pin`.
- GitHub Action: new input `sarif-file` writes SARIF results in check mode.
- JSON output: `--json` prints findings (and pin/verify results) as a JSON array.
- Ignore controls: `--ignore <glob>` skips matching files, and
  `# binpin: ignore` above a line suppresses that finding.
- Detection precision: verification later in the same script or function
  counts (`sha256sum`/`sha512sum`/`shasum` with or without `-c`,
  `openssl dgst -sha256`, `openssl sha1 -sha256`, `gpg --verify`,
  `cosign verify-blob`, `minisign -V`) when it references the downloaded file.
  Data files (`.json`, `.json.gz`, `.service`, `.conf`, `.txt`, `.md`,
  `.yaml`, checksum and signature files, APT/YUM metadata) are ignored.
  Unresolved URL variables are reported as not fixable. Helper function call
  targets are reported best effort. `gawk -f`, `source`, `.` and `bash <file>`
  count as executing a download.
- Checksum resolution: yq release checksums with multiple hash columns and a
  `checksums_hashes_order` asset are supported (`source=release-checksums`).
- Diff header paths are relative and no longer contain a double slash for
  absolute input paths.
- Proxy hint: when a fetch fails and `HTTPS_PROXY`/`https_proxy` is set,
  binpin suggests `NODE_USE_ENV_PROXY=1` (Node 20/22 fetch ignores proxy
  environment variables without it).
- Security policy in `SECURITY.md`.
- CI: GitHub Actions workflow runs the test suite on Node 20 and 22, runs the
  action smoke test, and runs an integration test that pins a real GitHub
  release.
