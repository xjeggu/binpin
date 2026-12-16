# Security policy

## Reporting a vulnerability

Report security issues privately through GitHub security advisories:
https://github.com/xjeggu/binpin/security/advisories/new

Do not open a public issue for a vulnerability. Include a description, the
affected version or commit, and steps to reproduce when possible.

## Network access

binpin is a static analyzer. `check` reads local files only and makes no
network requests.

`pin` and `verify` download files to resolve or check checksums. They send
requests only to:

- the download URLs found in the scanned files and to checksum files on the
  same host (`<url>.sha256`, `<url>.sha256sum`, `SHA256SUMS`, or the same
  directory);
- `api.github.com` for GitHub release metadata, when the URL is a GitHub
  release download URL. `GITHUB_TOKEN` is sent to `api.github.com` only, when
  it is set.

`pin` and `verify` do not send scanned file contents, credentials, or
telemetry anywhere.

## Checksum fallback

When no checksum file is available, `pin` computes the sha256 hash from the
downloaded file (trust on first use) and prints a warning. Review such pins
before committing them.

## Supported versions

Security fixes go to the latest release.
