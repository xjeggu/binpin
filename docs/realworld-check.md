# Real-world check results

Date: 2026-12-16

Method: shallow clones (`git clone --depth 1`) of eight public repositories into `/tmp/binpin-realworld/`. For each clone, binpin was run as:

```
node src/cli.js check <clone> --json
```

Every finding was compared with the source. In addition, all files that binpin scans (Dockerfiles, `*.sh`, files with a shell shebang, `.github/workflows/*.yml|yaml`) were grepped for `curl` and `wget` to find missed downloads.

Definitions used here:

- True positive: an unverified download of an executable/release artifact that binpin reported.
- False positive: a reported download that is verified, or that is not an executable/release binary (data or config file).
- Missed download: an unverified download of a release binary/script/archive that binpin did not report.
- Downloads that are verified (for example with `sha256sum -c` or `gpg --verify`) are correctly not reported and are not counted as misses.

## Summary

| Repository | Commit | Findings | True positives | False positives | Missed downloads |
| --- | --- | ---: | ---: | ---: | ---: |
| https://github.com/direnv/direnv | `3d0b4ae1ed83064a10ada052949596e7463a8768` | 0 | 0 | 0 | 1 |
| https://github.com/junegunn/fzf | `afbcb9450b2d2e644930ea4180ae054557fec324` | 0 | 0 | 0 | 1 |
| https://github.com/docker-library/golang | `d083a218e881288d9f17afc99c6a48b445212c92` | 0 | 0 | 0 | 1 |
| https://github.com/helm/helm | `bd719e30bce64ae2b3f8fc72d54de7274cf942a9` | 6 | 0 | 6 | 0 |
| https://github.com/gohugoio/hugo | `2e8494f12b74cc8201807a00e6273aec00972f08` | 1 | 1 | 0 | 1 |
| https://github.com/k3s-io/k3s | `ba784a6f589c3daf9d38d226fd3e96b10c4c1834` | 3 | 0 | 3 | 1 |
| https://github.com/docker-library/postgres | `5f4fd2610c1a678ef1bc7ec2962e39f32d895387` | 1 | 0 | 1 | 1 |
| https://github.com/aquasecurity/trivy | `ddea349055d66f181bbbd458585745fccf856460` | 0 | 0 | 0 | 0 |
| **Total** | | **11** | **1** | **10** | **6** |

## direnv/direnv

Findings: 0. True positives: 0. False positives: 0. Missed downloads: 1.

### Missed download

`install.sh:105`:

```sh
  curl -o "$bin_path/direnv$exe" -fL "$download_url"
  chmod a+x "$bin_path/direnv$exe"
```

This downloads the `direnv` release binary and marks it executable, with no checksum verification. Why binpin missed it: `download_url` is filled by a command substitution on lines 96-101 (`download_url=$( ... curl ... | grep browser_download_url ... )`). binpin only expands literal assignments and does not resolve command substitution, so `"$download_url"` is not recognized as a URL. The API request on line 97 (`curl "${curl_args[@]}"`) is not a binary download and does not need a finding.

`script/dist-push` uses `curl` to query the GitHub API (line 23) and to upload release assets (line 52). These are not downloads.

## junegunn/fzf

Findings: 0. True positives: 0. False positives: 0. Missed downloads: 1.

### Missed download

`install:125`, `install:129`, `install:139`, `install:143`:

```sh
      curl -fL $1 | tar $tar_opts
      curl -fLo "$temp" $1 && unzip -o "$temp"
      wget -O - $1 | tar $tar_opts
      wget -O "$temp" $1 && unzip -o "$temp"
```

The URL is built in `download()` on line 164 and passed to helper functions on line 166:

```sh
  url=https://github.com/junegunn/fzf/releases/download/v$version/${1}
  set -o pipefail
  if ! (try_curl $url || try_wget $url); then
```

This downloads the `fzf` release binary archive and extracts it, with no checksum verification. Why binpin missed it: the `curl`/`wget` commands only receive positional parameter `$1`, not a URL. The literal URL is in a variable passed as an argument to user-defined functions (`try_curl`, `try_wget`). binpin does not resolve positional parameters or follow user-defined function calls.

`Dockerfile:8` and `.github/workflows/linux.yml:38` download a GPG key (`wget -qO- https://apt.fury.io/nushell/gpg.key | gpg --dearmor ...`). binpin correctly does not report these: the pipe target `gpg` is not classified as a binary/archive/shell use, and the file is a key, not a binary.

## docker-library/golang

Findings: 0. True positives: 0. False positives: 0. Missed downloads: 1.

All Go tarball downloads in the Dockerfiles (for example `1.27/bookworm/Dockerfile:50`) are followed by `echo "$sha256 *go.tgz" | sha256sum -c -` and `gpg --batch --verify go.tgz.asc go.tgz`. They are correctly not reported.

### Missed download

`apply-templates.sh:11`:

```sh
	wget -qO "$jqt" 'https://github.com/docker-library/bashbrew/raw/9f6a35772ac863a0241f147c820354e4008edf38/scripts/jq-template.awk'
```

This downloads an awk script with no checksum verification (the URL is pinned to a commit SHA). It is used on line 61:

```sh
			gawk -f "$jqt" "$template"
```

Why binpin missed it: `gawk` is not a recognized shell/archive/package/install command, and the target `.jq-template.awk` is not under a bin path. binpin reports a file download only when a later command matches its usage rules or the target is a bin path. This is not a release binary; it is a build-time generator script.

The `wget` calls in `versions.sh:38` and `versions.sh:104` fetch JSON/Atom metadata and are not binary downloads.

## helm/helm

Findings: 6. True positives: 0. False positives: 6. Missed downloads: 0.

All six findings have the same shape: duplicate findings for the `curl` and `wget` branches of the binary download.

### False positives

`scripts/get:119` and `scripts/get:121`:

```sh
    curl -SsL "$DOWNLOAD_URL" -o "$HELM_TMP_FILE"
    wget -q -O "$HELM_TMP_FILE" "$DOWNLOAD_URL"
```

`scripts/get-helm-3:166` and `scripts/get-helm-3:169`:

```sh
    curl -SsL "$DOWNLOAD_URL" -o "$HELM_TMP_FILE"
    wget -q -O "$HELM_TMP_FILE" "$DOWNLOAD_URL"
```

`scripts/get-helm-4:166` and `scripts/get-helm-4:169`:

```sh
    curl -SsL "$DOWNLOAD_URL" -o "$HELM_TMP_FILE"
    wget -q -O "$HELM_TMP_FILE" "$DOWNLOAD_URL"
```

These download the Helm release tarball (the matching `.sha256` file is downloaded separately at lines 114 and 116 of `scripts/get`, and in the same `downloadFile` function of the other two scripts). They are verified by SHA256 before installation:

- `scripts/get:129-131`:

```sh
  local sum=$(openssl sha1 -sha256 ${HELM_TMP_FILE} | awk '{print $2}')
  local expected_sum=$(cat ${HELM_SUM_FILE})
  if [ "$sum" != "$expected_sum" ]; then
```

- `scripts/get-helm-3` and `scripts/get-helm-4`: `VERIFY_CHECKSUM` defaults to `true` on line 23, and `verifyChecksum` compares the same way on lines 199-201. `verifyFile` is called before `installFile` on line 346. Optional signature checking uses `gpg --verify` on lines 239 and 245.

Why binpin reported them: binpin does not recognize the `openssl sha1 -sha256` + string comparison verification pattern. In addition, the verification commands sit inside `local var=$(...)` assignments, which binpin skips as assignments, so the later `gpg --verify` calls are not seen either.

## gohugoio/hugo

Findings: 1. True positives: 1. False positives: 0. Missed downloads: 1.

### True positive

`Dockerfile:48`:

```dockerfile
ADD https://github.com/sass/dart-sass/releases/download/${DART_SASS_VERSION}/dart-sass-${DART_SASS_VERSION}-linux-${DART_ARCH}.tar.gz .
RUN tar -xf dart-sass-${DART_SASS_VERSION}-linux-${DART_ARCH}.tar.gz
```

The remote `ADD` has no `--checksum` and the archive is extracted and used. Correct finding (`kind: archive`).

### Missed download

`.github/workflows/test.yml:115`:

```yaml
          curl -LJO "https://github.com/sass/dart-sass/releases/download/${env:SASS_VERSION}/dart-sass-${env:SASS_VERSION}-windows-x64.zip";
          Expand-Archive -Path "dart-sass-${env:SASS_VERSION}-windows-x64.zip" -DestinationPath .;
```

This Windows PowerShell step downloads the dart-sass archive without a checksum check. `DART_SASS_SHA_WINDOWS` is defined in the workflow `env` block (line 12) but is never used in this step. The Linux and macOS steps (lines 98 and 107) are verified with `sha256sum -c` and `shasum -a 256 -c` on the following lines and are correctly not reported.

Why binpin missed it: the `run` block is parsed as shell. The URL uses PowerShell syntax `${env:SASS_VERSION}`, which binpin does not expand, and `Expand-Archive` is not in binpin's archive command list, so the later use is not recognized and the pending download is dropped.

Out of scope note: `snap/snapcraft.yaml:145` also downloads dart-sass with `curl` (from the GitHub API `latest` release). binpin does not scan snapcraft YAML.

## k3s-io/k3s

Findings: 3. True positives: 0. False positives: 3. Missed downloads: 1.

### False positives

`.github/workflows/trivy-scan.yml:59`:

```yaml
          curl -fsSO https://github.com/rancher/vexhub/raw/refs/heads/main/reports/rancher.openvex.json.gz
          gzip -d rancher.openvex.json.gz
```

`scripts/image_scan.sh:36`:

```sh
curl -fsSL -o "${VEX_REPORT}.gz" https://github.com/rancher/vexhub/raw/refs/heads/main/reports/rancher.openvex.json.gz
gzip -d "${VEX_REPORT}.gz"
```

Both findings are the same download: a Rancher VEX JSON report that is decompressed for Trivy. It is data, not a release binary or executable. binpin classifies it as `archive` because `gzip -d` is in its archive command set. It is reported twice because the repository has the command in both a workflow and a script.

`tests/e2e/scripts/setup_rootless.sh:10`:

```sh
github_url="https://raw.githubusercontent.com/k3s-io/k3s/main/k3s-rootless.service"
curl -LJO "$github_url"
```

The download is a systemd service unit text file (later moved by `mv` on line 17), not a binary. binpin classifies it as `binary` because `mv` with the downloaded filename matches its binary usage rule.

### Missed download

`scripts/download:51`:

```sh
  curl -sfL ${CHARTS_URL}/${CHART_NAME}/${CHART_FILE} -o ${CHARTS_DIR}/${CHART_FILE}
```

`CHARTS_URL` is set to `https://k3s.io/k3s-charts/assets` on line 8 and `CHARTS_DIR` to `build/static/charts` on line 9. This downloads Helm chart archives in a loop with no checksum verification. Why binpin missed it: binpin recognizes the expanded URL, but the output file (`build/static/charts/${CHART_FILE}`) is never used later in the script and is not under `/usr/bin` or `/usr/local/bin`, so the pending download is dropped. These are chart archives, not a binary.

The k3s-root download on `scripts/download:27` is followed by `sha256sum -c` on line 28, so it is verified. The install scripts (`install.sh`, `package/rpm/install.sh`) download the k3s binary through a helper with positional arguments (`curl -o $1 -sfL $2`) and verify it with `sha256sum` in `verify_binary` before installing; all other `curl`/`wget` calls there are version lookups. `tests/e2e/scripts/init.sh` downloads kubectl, Go and vagrant, each followed by `sha256sum --check --status`. None of these need a finding.

## docker-library/postgres

Findings: 1. True positives: 0. False positives: 1. Missed downloads: 1.

All gosu downloads in the Dockerfiles are verified with `gpg --batch --verify gosu.asc gosu`, and the postgres source tarball is verified with `echo "$PG_SHA256 *postgresql.tar.bz2" | sha256sum -c -`. They are correctly not reported.

### False positive

`versions.sh:39`:

```sh
	curl -fsSL "$packagesBase/$suite-pgdg/$component/binary-$arch/Packages.bz2" | bunzip2
```

This fetches the APT repository `Packages.bz2` package index and decompresses it to read available PostgreSQL package versions. It is metadata, not a release binary. binpin classifies it as `archive` because `bunzip2` is in its archive command set. The URL is expanded to `http://apt.postgresql.org/pub/repos/apt/dists//$1-pgdg/$1/binary-$1/Packages.bz2` because the helper function arguments `$suite`/`$component`/`$arch` come from `local ...="$1"` assignments that binpin cannot resolve.

### Missed download

`apply-templates.sh:13`:

```sh
	wget -qO "$jqt" 'https://github.com/docker-library/bashbrew/raw/9f6a35772ac863a0241f147c820354e4008edf38/scripts/jq-template.awk'
```

Same pattern as in golang: an awk generator script pinned to a commit SHA, no checksum. It is used on line 61 (`gawk -f "$jqt" "$template"`). binpin missed it because `gawk` is not a recognized usage command and `.jq-template.awk` is not a bin path.

The remaining `curl` calls in `versions.sh` (lines 74 and 138) fetch release metadata and a `.sha256` text file; they are not binary downloads.

## aquasecurity/trivy

Findings: 0. True positives: 0. False positives: 0. Missed downloads: 0.

`contrib/install.sh` downloads the trivy tarball and its checksum file via `http_download` (lines 265, 267, 280, 282) and verifies them with `hash_sha256_verify` on line 61 before extracting and installing. The URLs are passed as function parameters (`"$source_url"`), so binpin does not see a URL literal, but the download is verified, so no finding is needed.

Out of scope note: `contrib/Trivy.gitlab-ci.yml:15` pipes `install.sh` to `sh`, which is a GitLab CI file and not scanned by binpin. Documentation files under `docs/` are also not scanned.

## Notes for maintainer

Patterns that produced false positives or misses:

1. Verification via `openssl ... -sha256` and string comparison (helm) is not recognized as verification.
2. Verification commands inside `local var=$(...)` / command substitutions are skipped by the assignment handling.
3. Downloaded files classified only by `gzip -d`/`bunzip2`/`mv` without checking whether the file is an executable (k3s, postgres).
4. URLs built by command substitution, function parameters, or user-defined helper calls are not resolved (direnv, fzf, k3s install scripts, trivy).
5. Downloads whose output file is never used by a recognized command are dropped even if unverified (k3s Helm charts, jq-template.awk).
6. `Expand-Archive` and PowerShell `${env:NAME}` syntax are not supported in workflows (hugo Windows step).

## Baseline

Output of `scripts/realworld.sh` on 2026-12-16 against the current code. The script compares the findings with `scripts/realworld-expected.json` and exits with code 1 when a finding is missed or unexpected.

```
== direnv (https://github.com/direnv/direnv @ 3d0b4ae1ed83064a10ada052949596e7463a8768) ==
expected found: 0/1
missed: 1
  missed: install.sh:105 $download_url
unexpected: 0
== fzf (https://github.com/junegunn/fzf @ afbcb9450b2d2e644930ea4180ae054557fec324) ==
expected found: 0/4
missed: 4
  missed: install:125 $1
  missed: install:129 $1
  missed: install:139 $1
  missed: install:143 $1
unexpected: 0
== golang (https://github.com/docker-library/golang @ d083a218e881288d9f17afc99c6a48b445212c92) ==
expected found: 0/1
missed: 1
  missed: apply-templates.sh:11 https://github.com/docker-library/bashbrew/raw/9f6a35772ac863a0241f147c820354e4008edf38/scripts/jq-template.awk
unexpected: 0
== helm (https://github.com/helm/helm @ bd719e30bce64ae2b3f8fc72d54de7274cf942a9) ==
expected found: 0/0
missed: 0
unexpected: 6
  unexpected: scripts/get:119 https://get.helm.sh/helm-$DESIRED_VERSION-$OS-$ARCH.tar.gz (archive)
  unexpected: scripts/get:121 https://get.helm.sh/helm-$DESIRED_VERSION-$OS-$ARCH.tar.gz (archive)
  unexpected: scripts/get-helm-3:166 https://get.helm.sh/helm-$DESIRED_VERSION-$OS-$ARCH.tar.gz (archive)
  unexpected: scripts/get-helm-3:169 https://get.helm.sh/helm-$DESIRED_VERSION-$OS-$ARCH.tar.gz (archive)
  unexpected: scripts/get-helm-4:166 https://get.helm.sh/helm-$DESIRED_VERSION-$OS-$ARCH.tar.gz (archive)
  unexpected: scripts/get-helm-4:169 https://get.helm.sh/helm-$DESIRED_VERSION-$OS-$ARCH.tar.gz (archive)
== hugo (https://github.com/gohugoio/hugo @ 2e8494f12b74cc8201807a00e6273aec00972f08) ==
expected found: 1/2
missed: 1
  missed: .github/workflows/test.yml:115 https://github.com/sass/dart-sass/releases/download/${env:SASS_VERSION}/dart-sass-${env:SASS_VERSION}-windows-x64.zip
unexpected: 0
== k3s (https://github.com/k3s-io/k3s @ ba784a6f589c3daf9d38d226fd3e96b10c4c1834) ==
expected found: 0/1
missed: 1
  missed: scripts/download:51 ${CHARTS_URL}/${CHART_NAME}/${CHART_FILE}
unexpected: 3
  unexpected: .github/workflows/trivy-scan.yml:59 https://github.com/rancher/vexhub/raw/refs/heads/main/reports/rancher.openvex.json.gz (archive)
  unexpected: scripts/image_scan.sh:36 https://github.com/rancher/vexhub/raw/refs/heads/main/reports/rancher.openvex.json.gz (archive)
  unexpected: tests/e2e/scripts/setup_rootless.sh:10 https://raw.githubusercontent.com/k3s-io/k3s/main/k3s-rootless.service (binary)
== postgres (https://github.com/docker-library/postgres @ 5f4fd2610c1a678ef1bc7ec2962e39f32d895387) ==
expected found: 0/1
missed: 1
  missed: apply-templates.sh:13 https://github.com/docker-library/bashbrew/raw/9f6a35772ac863a0241f147c820354e4008edf38/scripts/jq-template.awk
unexpected: 1
  unexpected: versions.sh:39 http://apt.postgresql.org/pub/repos/apt/dists//$1-pgdg/$1/binary-$1/Packages.bz2 (archive)
== trivy (https://github.com/aquasecurity/trivy @ ddea349055d66f181bbbd458585745fccf856460) ==
expected found: 0/0
missed: 0
unexpected: 0
EXIT=1
```

The expected entries count each download call site. The four fzf call sites (lines 125, 129, 139 and 143) are one logical download, as counted in the Summary table above. Totals: 1 expected finding found, 9 expected call sites missed (6 logical missed downloads), and 10 unexpected false positives.
