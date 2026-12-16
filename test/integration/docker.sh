#!/usr/bin/env bash
# Opt-in integration test. Requires Docker and network access.
# Not run by "npm test". Run directly: bash test/integration/docker.sh
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
tmp="$(mktemp -d)"
cleanup() {
  docker rmi -f binpin-integration-ok binpin-integration-bad >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT

cat > "$tmp/Dockerfile" <<'DOCKER'
FROM alpine:3.20
ADD https://github.com/rhysd/actionlint/releases/download/v1.7.7/actionlint_1.7.7_linux_amd64.tar.gz /tmp/actionlint.tar.gz
RUN tar -xzf /tmp/actionlint.tar.gz -C /usr/local/bin actionlint && actionlint --version
DOCKER

node "$root/src/cli.js" pin --write "$tmp/Dockerfile"

if ! grep -Eq 'ADD --checksum=sha256:[0-9a-f]{64} ' "$tmp/Dockerfile"; then
  echo "pin did not insert a sha256 checksum" >&2
  cat "$tmp/Dockerfile" >&2
  exit 1
fi

DOCKER_BUILDKIT=1 docker build --no-cache -t binpin-integration-ok "$tmp"

hash="$(grep -Eo 'sha256:[0-9a-f]{64}' "$tmp/Dockerfile" | head -n1 | cut -d: -f2)"
first="${hash:0:1}"
if [ "$first" = "0" ]; then
  replacement="1"
else
  replacement="0"
fi
corrupted="${replacement}${hash:1}"
sed -i "s/${hash}/${corrupted}/" "$tmp/Dockerfile"

if DOCKER_BUILDKIT=1 docker build --no-cache -t binpin-integration-bad "$tmp"; then
  echo "docker build succeeded with a corrupted checksum" >&2
  exit 1
fi

echo "integration test passed: valid pin builds, corrupted hash fails"
