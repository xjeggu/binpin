#!/usr/bin/env bash
# Real-world check: scan eight public repositories at fixed commits and
# compare the findings with scripts/realworld-expected.json.
#
# Usage: scripts/realworld.sh
# Environment: REALWORLD_DIR overrides the clone directory
#              (default: ${TMPDIR:-/tmp}/binpin-realworld).
# Requires: bash, git, node, network access to GitHub.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EXPECTED="$ROOT/scripts/realworld-expected.json"
WORK_DIR="${REALWORLD_DIR:-${TMPDIR:-/tmp}/binpin-realworld}"
mkdir -p "$WORK_DIR"

ACTUAL_FILE="$(mktemp)"
trap 'rm -f "$ACTUAL_FILE"' EXIT

mapfile -t REPOS < <(
  EXPECTED_JSON="$EXPECTED" node --input-type=module -e '
    import fs from "node:fs";
    const data = JSON.parse(fs.readFileSync(process.env.EXPECTED_JSON, "utf8"));
    for (const repo of data.repos) {
      console.log([repo.name, repo.url, repo.commit].join("\t"));
    }
  '
)

failed=0

for line in "${REPOS[@]}"; do
  IFS=$'\t' read -r name url commit <<< "$line"
  dir="$WORK_DIR/$name"

  if [ -d "$dir/.git" ] && [ "$(git -C "$dir" rev-parse HEAD 2>/dev/null || true)" = "$commit" ]; then
    :
  else
    echo "Fetching $url @ $commit" >&2
    rm -rf "$dir"
    mkdir -p "$dir"
    git -C "$dir" init -q
    git -C "$dir" remote add origin "$url"
    git -C "$dir" fetch --depth 1 -q origin "$commit"
    git -C "$dir" checkout -q FETCH_HEAD
  fi

  set +e
  node "$ROOT/src/cli.js" check "$dir" --json > "$ACTUAL_FILE"
  status=$?
  set -e
  if [ "$status" -gt 1 ]; then
    echo "binpin check failed for $name (exit code $status)" >&2
    exit 2
  fi

  echo "== $name ($url @ $commit) =="
  if ! EXPECTED_JSON="$EXPECTED" \
    REPO_NAME="$name" \
    REPO_DIR="$dir" \
    ACTUAL_JSON="$ACTUAL_FILE" \
    node --input-type=module -e '
      import fs from "node:fs";
      const expected = JSON.parse(fs.readFileSync(process.env.EXPECTED_JSON, "utf8"));
      const repo = expected.repos.find((r) => r.name === process.env.REPO_NAME);
      const actual = JSON.parse(fs.readFileSync(process.env.ACTUAL_JSON, "utf8"));
      const dir = process.env.REPO_DIR.replace(/\\/g, "/").replace(/\/+$/, "");
      const norm = (file) => {
        const p = file.replace(/\\/g, "/");
        const prefix = dir + "/";
        return p.startsWith(prefix) ? p.slice(prefix.length) : p;
      };
      const urlMatches = (exp, item) => {
        if (!exp.url) return true;
        return [item.url, item.rawUrl]
          .filter(Boolean)
          .some((candidate) => candidate === exp.url || candidate.includes(exp.url));
      };
      const used = new Set();
      const found = [];
      const missed = [];
      for (const exp of repo.expected) {
        const index = actual.findIndex(
          (item, i) =>
            !used.has(i) &&
            norm(item.file) === exp.file &&
            item.line === exp.line &&
            urlMatches(exp, item),
        );
        if (index >= 0) {
          used.add(index);
          found.push(exp);
        } else {
          missed.push(exp);
        }
      }
      const unexpected = actual.filter((_, i) => !used.has(i));
      console.log(`expected found: ${found.length}/${repo.expected.length}`);
      console.log(`missed: ${missed.length}`);
      for (const entry of missed) {
        console.log(`  missed: ${entry.file}:${entry.line} ${entry.url}`);
      }
      console.log(`unexpected: ${unexpected.length}`);
      for (const item of unexpected) {
        console.log(`  unexpected: ${norm(item.file)}:${item.line} ${item.url} (${item.kind})`);
      }
      process.exit(missed.length > 0 || unexpected.length > 0 ? 1 : 0);
    '; then
    failed=1
  fi
done

exit "$failed"
