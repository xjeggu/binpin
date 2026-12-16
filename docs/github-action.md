# GitHub Action

binpin is a composite GitHub Action. It scans the checked-out repository for unverified downloads, writes a markdown summary to the job summary and adds inline error annotations.

## Usage

```yaml
name: binpin
on: [push, pull_request]
jobs:
  binpin:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: xjeggu/binpin@v0.1.0
```

`actions/checkout` is required because binpin scans the workflow workspace. The action checks the Node.js version: if `node` is missing or older than 20, it runs `actions/setup-node@v4` with Node 20. Otherwise it uses the existing Node.js.

### Inputs

| Input | Default | Description |
| --- | --- | --- |
| `paths` | `.` | Paths to scan, one per line. |
| `ignore` | (empty) | Glob patterns to ignore, one per line. Globs match paths relative to the workspace root. |
| `mode` | `check` | `check` reports findings and fails the step when findings exist. `pin-dry-run` prints the rewrite diff and writes it to the summary without changing files. |
| `sarif-file` | (empty) | Optional path. In `check` mode the action also writes SARIF 2.1.0 results to this file for GitHub code scanning. |

### Example with inputs

```yaml
name: binpin
on:
  pull_request:
jobs:
  binpin:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: xjeggu/binpin@v0.1.0
        with:
          paths: |
            Dockerfile
            scripts
          ignore: |
            vendor/**
            test/fixtures/**
```

To preview the changes `binpin pin` would make:

```yaml
      - uses: xjeggu/binpin@v0.1.0
        with:
          mode: pin-dry-run
```

The `pin-dry-run` mode fetches hashes from release checksum files or from the downloads. It needs network access.

### SARIF upload

Set `sarif-file` in `check` mode, then upload the file with `github/codeql-action/upload-sarif@v3`. The upload step needs `security-events: write` permission and `if: always()` so it runs after the failing check step.

```yaml
name: binpin
on: [push, pull_request]
permissions:
  contents: read
  security-events: write
jobs:
  binpin:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: xjeggu/binpin@v0.1.0
        with:
          sarif-file: binpin.sarif
      - uses: github/codeql-action/upload-sarif@v3
        if: always()
        with:
          sarif_file: binpin.sarif
```

The SARIF file uses tool driver `binpin`, the version from `package.json`, information URI `https://github.com/xjeggu/binpin`, relative file URIs and start lines. Rules: `unverified-binary`, `unverified-archive`, `unverified-package`, `stale-pin` (level `warning`) and `pipe-to-shell` (level `error`).

## Summary

In `check` mode the action appends a markdown table to `$GITHUB_STEP_SUMMARY`. The table has one row per finding. Example rendered summary:

```markdown
## binpin

Found 1 unverified download.

| File | Line | Kind | URL |
| --- | ---: | --- | --- |
| `Dockerfile` | 48 | archive | `https://github.com/sass/dart-sass/releases/download/1.79.3/dart-sass-1.79.3-linux-x64.tar.gz` |
```

When there are no findings, the summary says `No unverified downloads found.`

In `pin-dry-run` mode the summary contains the unified diff in a fenced code block, or `No changes.` when there is nothing to rewrite.

## Annotations

For each finding the action emits a workflow error command on stdout:

```
::error file=Dockerfile,line=48::archive: https://github.com/sass/dart-sass/releases/download/1.79.3/dart-sass-1.79.3-linux-x64.tar.gz
```

GitHub shows each line inline on the changed file in a pull request and in the workflow log. The step exits with code 1 when `check` finds at least one download. Usage errors exit with code 2.

## Notes

- Inputs are passed to the shell through environment variables, not interpolated into shell code.
- The action has no runtime dependencies and uses the Node.js standard library only.
- Findings and summary rows use paths relative to the workspace root, so annotation links match pull request files.
- A finding of kind `pipe-to-shell` is reported by `check` but is not rewritten by `pin`.
