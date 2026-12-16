# binpin

binpin finds unverified downloads in Dockerfiles, shell scripts, CI pipelines
and build files, and adds checksum verification so the download is pinned to a
known hash.

Linters such as hadolint warn about `curl ... | sh` and remote `ADD`
instructions, but they do not add a verification step. binpin reports the
unverified download and, with `binpin pin`, writes a sha256 check next to it.

## Install

Requires Node.js 20 or newer. binpin is not published on npm yet. Run it from
source:

```
git clone https://github.com/xjeggu/binpin.git
cd binpin
node src/cli.js check
```

After the first npm release, you can run it with `npx binpin`.

## Usage

```
binpin check [paths...] [options]
binpin pin [paths...] [--dry-run|--write] [options]
binpin verify [paths...] [--json] [options]
```

Paths default to the current directory. `node_modules` and `.git` are skipped.

binpin scans:

- Dockerfiles: `Dockerfile`, `*.Dockerfile`, `Containerfile`
- Shell scripts: `*.sh` and files with a shell shebang (`sh`, `bash`, `zsh`,
  `dash`, `ash`, `ksh`)
- GitHub Actions workflows: `.github/workflows/*.yml` and
  `.github/workflows/*.yaml`
- GitLab CI: `.gitlab-ci.yml` and `.gitlab-ci.yaml` (`script`,
  `before_script`, `after_script`; list items and multi-line blocks)
- CircleCI: `.circleci/config.yml` and `.circleci/config.yaml` (`run:`
  strings, block scalars, `run: { command: ... }` and nested `command:`)
- Azure Pipelines: `azure-pipelines.yml` and `azure-pipelines.yaml` (`script:`
  and `bash:`)
- Makefiles: `Makefile`, `makefile`, `GNUmakefile` and `*.mk` (tab-indented
  recipe lines; `VAR = value`, `VAR := value`, `VAR ?= value` with `$(VAR)`
  and `${VAR}`)
- Taskfiles: `Taskfile.yml` and `Taskfile.yaml` (`cmds:` list items, `cmd:`
  mappings and block scalars)
- justfiles: `justfile`, `Justfile` (recipe lines, best effort; `{{var}}`
  templates and `var := "value"` variables)

`check` output has one line per finding: `file:line kind url`.

Example output from a real run on `gohugoio/hugo` at commit
`2e8494f12b74cc8201807a00e6273aec00972f08`:

```
$ node src/cli.js check
.github/workflows/test.yml:115 archive https://github.com/sass/dart-sass/releases/download/${env:SASS_VERSION}/dart-sass-${env:SASS_VERSION}-windows-x64.zip
Dockerfile:48 archive https://github.com/sass/dart-sass/releases/download/1.79.3/dart-sass-1.79.3-linux-${TARGETARCH/amd64/x64}.tar.gz
```

The command exits with code 1 because two findings were reported.

### Options

- `--format <format>` sets the output format for `check`: `text` (default),
  `json` or `sarif`.
- `--json` prints findings as a JSON array (alias for `--format json` on
  `check`). For `pin` and `verify` it prints the result array as JSON. Each
  `check` item has `file`, `line`, `url`, `rawUrl`, `kind` and `fixable`.
- `--quiet` prints no output and only sets the exit code (`check`).
- `--ignore <glob>` ignores files that match the glob. The option can be
  repeated. Globs match paths relative to the current directory; a pattern
  without `/` also matches the file name.
- `--dry-run` shows a unified diff without changing files (`pin`, default).
- `--write` rewrites files in place (`pin`).
- `# binpin: ignore` on the line directly above a finding suppresses that
  finding. This works in all scanned file types.
- `-h`, `--help` shows the help text.
- `--version` shows the version.

`binpin --help` prints the same commands and options.

### Exit codes

- `0`: no findings (`check`), all pins ok (`verify`), or `pin` completed
- `1`: findings found (`check`) or verify mismatch/error (`verify`)
- `2`: usage error (unknown command or option, missing path)

## binpin pin

```
node src/cli.js pin [paths...] [--dry-run|--write] [options]
```

By default `pin` runs in dry-run mode and prints a unified diff. Use `--write`
to rewrite files in place. For each reported download it adds a sha256 check.
It works for downloads on a single line. `pipe-to-shell`, stale pins and
downloads with unresolved URLs are reported as not fixable.

Real example with hadolint v2.12.0:

```
$ cat Dockerfile
FROM alpine:3.20
ADD https://github.com/hadolint/hadolint/releases/download/v2.12.0/hadolint-Linux-x86_64 /usr/local/bin/hadolint
RUN chmod +x /usr/local/bin/hadolint

$ node src/cli.js pin --dry-run
--- a/Dockerfile
+++ b/Dockerfile
@@ -1,4 +1,4 @@
 FROM alpine:3.20
-ADD https://github.com/hadolint/hadolint/releases/download/v2.12.0/hadolint-Linux-x86_64 /usr/local/bin/hadolint
+ADD --checksum=sha256:56de6d5e5ec427e17b74fa48d51271c7fc0d61244bf5c90e828aab8362d55010 https://github.com/hadolint/hadolint/releases/download/v2.12.0/hadolint-Linux-x86_64 /usr/local/bin/hadolint
 RUN chmod +x /usr/local/bin/hadolint
 
Dockerfile:2 https://github.com/hadolint/hadolint/releases/download/v2.12.0/hadolint-Linux-x86_64 source=release-checksums sha256=56de6d5e5ec427e17b74fa48d51271c7fc0d61244bf5c90e828aab8362d55010
```

For shell and workflow downloads, `pin` inserts
`&& echo "<hash>  <file>" | sha256sum -c -` after the download. For URLs with
a version variable it also adds a `# binpin: sha256 pinned for VAR=value`
comment; `check` reports `stale-pin` when the variable changes.

### How hashes are found

1. **GitHub release checksum file** (`source=release-checksums`): for a
   `github.com/<owner>/<repo>/releases/download/<tag>/<asset>` URL, binpin
   reads the release asset list from `api.github.com` and uses a checksum
   asset (`checksums.txt`, `SHA256SUMS`, `*checksums*.txt`, `*sha256sums*`,
   `checksums`, `<asset>.sha256`, `<asset>.sha256sum`). Multi-column
   `checksums` files with a `checksums_hashes_order` asset (for example yq
   releases) are supported.
2. **Sibling checksum file** (`source=sibling-checksum`): for other hosts,
   binpin tries `<url>.sha256`, `<url>.sha256sum` and `SHA256SUMS` in the same
   directory.
3. **Computed from the download** (`source=computed`): if no checksum file is
   available, binpin downloads the file and hashes it. It prints a warning
   because this is trust on first use.

For multi-architecture URLs (`${TARGETARCH}`, `$(uname -m)`, ...), `pin`
resolves the amd64 and arm64 assets from release checksums and writes a
`case` statement that selects the hash.

### Proxy

Node.js 20/22 `fetch` ignores `HTTPS_PROXY`/`https_proxy` unless
`NODE_USE_ENV_PROXY=1` is set (Node >= 22.21/24). When a fetch fails and a
proxy variable is set, binpin prints a hint to re-run with
`NODE_USE_ENV_PROXY=1`.

## binpin verify

```
node src/cli.js verify [paths...] [--json] [options]
```

`verify` finds downloads that already have a pin and downloads them again to
check the hash. It supports:

- shell/workflow/CI pins of the form
  `echo "<hash>  <file>" | sha256sum -c -` after `curl`/`wget`
- `ADD --checksum=sha256:<hash> URL` in Dockerfiles

It runs up to 4 downloads in parallel with a 60 s timeout each and reports
`ok`, `mismatch` or `error`. The command exits with code 0 when all pins are
ok, otherwise with code 1.

Real example with the pinned hadolint Dockerfile from above:

```
$ node src/cli.js verify
Dockerfile:2 ok https://github.com/hadolint/hadolint/releases/download/v2.12.0/hadolint-Linux-x86_64
$ echo $?
0
```

With `--json` each item has `file`, `line`, `url`, `expected`, `actual`,
`status`, `error` and `source`.

## SARIF output

`binpin check --format sarif` prints SARIF 2.1.0 for GitHub code scanning.
The tool driver is `binpin` with the version from `package.json` and
information URI `https://github.com/xjeggu/binpin`. There is one rule per
kind:

| Rule | Level |
| --- | --- |
| `unverified-binary` | warning |
| `unverified-archive` | warning |
| `unverified-package` | warning |
| `pipe-to-shell` | error |
| `stale-pin` | warning |

Each result has a relative file URI, `startLine`, a message and the rule id.
See [docs/github-action.md](docs/github-action.md) for an upload example with
`github/codeql-action/upload-sarif@v3`.

## GitHub Actions

binpin is also a composite GitHub Action. See
[docs/github-action.md](docs/github-action.md) for inputs (`paths`, `ignore`,
`mode`, `sarif-file`), summary output, annotations and SARIF upload.

```yaml
name: binpin
on: [push, pull_request]
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - name: Get binpin
        run: git clone --depth 1 https://github.com/xjeggu/binpin.git /tmp/binpin
      - name: Check for unverified downloads
        run: node /tmp/binpin/src/cli.js check
```

## Comparison

| Tool | Scope | Reports unverified downloads | Adds checksum verification |
| --- | --- | --- | --- |
| hadolint | Dockerfiles | Yes, warns about risky patterns such as `curl \| sh` and remote `ADD` | No |
| dockerfile-doctor | Dockerfiles | Yes, warns about Dockerfile issues | No |
| poutine | CI/CD pipelines | Yes, warns about risky pipeline patterns | No |
| binpin | Dockerfiles, shell scripts, GitHub workflows, GitLab CI, CircleCI, Azure Pipelines, Makefiles, Taskfiles, justfiles | Yes | Yes, `binpin pin` adds a sha256 check |

The other tools report findings. binpin reports findings and can also write
the verification step.

## Limitations

- Static analysis only. binpin reads the files and does not run them.
  Downloads whose URL is built at runtime (for example from command
  substitution, function arguments or API responses) are reported as not
  fixable or not seen.
- No signature verification. binpin recognizes common checksum and signature
  commands in the source (`sha256sum`, `sha512sum`, `shasum`, `openssl dgst
  -sha256`, `openssl sha1 -sha256`, `gpg --verify`, `cosign verify-blob`,
  `minisign -V`), but it does not verify signatures itself.
- Classification is heuristic. A download that is later piped through
  `gzip`, `bunzip2` or moved with `mv` can be reported as an archive or
  binary unless the file name is a known data file (`.json`, `.json.gz`,
  `.service`, `.conf`, `.txt`, `.md`, `.yaml`, `.asc`, `.sig`, `.sha256`,
  `Packages*`, `Release`, `repomd.xml`).
- Only the file types listed under Usage are scanned. Other manifests (for
  example `snapcraft.yaml`) are not scanned.
- Makefile, Taskfile and justfile support is best effort and without a YAML
  dependency. Only the common command forms are detected.
- `verify` downloads the pinned files again, so it uses network bandwidth.
  Only pins with literal sha256 hashes are checked.
- Computed hashes are trust on first use. Review them before committing.

## Development

Requires Node.js 20 or newer.

```
npm test
bash scripts/action-smoke.sh
scripts/realworld.sh
```

`scripts/realworld.sh` clones eight public repositories at fixed commits into
`${TMPDIR:-/tmp}/binpin-realworld`, runs `node src/cli.js check` on each clone,
and compares the findings with `scripts/realworld-expected.json`. It needs
`git` and network access to GitHub.

## License

MIT. See `LICENSE`.
