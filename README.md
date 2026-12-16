# binpin

binpin finds unverified downloads in Dockerfiles, shell scripts and GitHub Actions workflows, and adds checksum verification so the download is pinned to a known hash.

Linters such as hadolint warn about `curl ... | sh` and remote `ADD` instructions, but they do not add a verification step. binpin reports the unverified download and, with `binpin pin`, writes a sha256 check next to it.

## Install

Requires Node.js 20 or newer. binpin is not published on npm yet. Run it from source:

```
git clone https://github.com/xjeggu/binpin.git
cd binpin
node src/cli.js check
```

After the first npm release, you can run it with `npx binpin`.

## Usage

```
node src/cli.js check [paths...] [options]
```

Paths default to the current directory. `node_modules` and `.git` are skipped.

binpin scans:

- Dockerfiles: `Dockerfile`, `*.Dockerfile`, `Containerfile`
- Shell scripts: `*.sh` and files with a shell shebang (`sh`, `bash`, `zsh`, `dash`, `ash`, `ksh`)
- GitHub Actions workflows: `.github/workflows/*.yml` and `.github/workflows/*.yaml`

Output has one line per finding: `file:line kind url`.

Example output from a real run on `gohugoio/hugo` at commit `2e8494f12b74cc8201807a00e6273aec00972f08`:

```
$ node src/cli.js check
Dockerfile:48 archive https://github.com/sass/dart-sass/releases/download/1.79.3/dart-sass-1.79.3-linux-${TARGETARCH/amd64/x64}.tar.gz
```

The command exits with code 1 because one finding was reported.

### Options

- `--json` prints the findings as a JSON array. Each item has `file`, `line`, `url`, `rawUrl`, `kind` and `fixable`.
- `--quiet` prints no output and only sets the exit code.
- `--ignore <glob>` ignores files that match the glob. The option can be repeated. Globs match paths relative to the current directory; a pattern without `/` also matches the file name.
- `# binpin: ignore` on the line directly above a finding suppresses that finding. This works in Dockerfiles, shell scripts and workflow files.

### Exit codes

- `0`: no findings
- `1`: findings found
- `2`: usage error (unknown command or option, missing path)

## GitHub Actions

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

After the first npm release, the last step can be `npx binpin check`.

## binpin pin

```
node src/cli.js pin [paths...] [--dry-run|--write] [options]
```

By default `pin` runs in dry-run mode and prints a unified diff. Use `--write` to rewrite files in place. For each reported download it adds a sha256 check. It gets the hash from the release checksum file, from a sibling checksum file next to the download, or computes it from the downloaded file when the release has no checksum file (trust on first use).

## Limitations

- Static analysis only. binpin reads the files and does not run them. Downloads whose URL is built at runtime (for example from command substitution, function arguments or API responses) are not seen.
- Downloads generated at runtime are not seen.
- No signature verification yet. binpin recognizes common checksum and signature commands in the source (`sha256sum -c`, `shasum -a 256 -c`, `gpg --verify`, `cosign verify-blob`), but it does not verify signatures itself.
- Only the file types listed under Usage are scanned. Other CI or package manifests (for example GitLab CI files or `snapcraft.yaml`) are not scanned.
- Classification is heuristic. A download that is later piped through `gzip`, `bunzip2` or moved with `mv` can be reported as an archive or binary even when it is a data or config file.

## Development

Requires Node.js 20 or newer.

```
npm test
scripts/realworld.sh
```

`scripts/realworld.sh` clones eight public repositories at fixed commits into `${TMPDIR:-/tmp}/binpin-realworld`, runs `node src/cli.js check` on each clone, and compares the findings with `scripts/realworld-expected.json`. It needs `git` and network access to GitHub.

## License

MIT. See `LICENSE`.
