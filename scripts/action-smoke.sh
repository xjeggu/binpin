#!/usr/bin/env bash
# Smoke test for action.yml: runs the composite action shell step locally.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

cat > "$tmp/Dockerfile" <<'DOCKERFILE'
FROM alpine:3.20
RUN curl -fsSL -o /usr/local/bin/tool https://example.com/tool && chmod +x /usr/local/bin/tool
DOCKERFILE

# Extract the run script from action.yml and strip the YAML block indentation.
awk '
  BEGIN { capture = 0; indent = -1 }
  /# binpin-action-start/ { capture = 1; next }
  /# binpin-action-end/ { capture = 0 }
  capture {
    if (indent < 0) {
      match($0, /^[ ]*/)
      indent = RLENGTH
    }
    print substr($0, indent + 1)
  }
' "$repo_root/action.yml" > "$tmp/run.sh"

summary_file="$tmp/summary.md"
sarif_file="$tmp/report.sarif"
output_file="$tmp/output.txt"
: > "$summary_file"

set +e
(
  cd "$tmp"
  GITHUB_ACTION_PATH="$repo_root" \
  GITHUB_STEP_SUMMARY="$summary_file" \
  BINPIN_PATHS="Dockerfile" \
  BINPIN_IGNORE="" \
  BINPIN_MODE="check" \
  BINPIN_SARIF_FILE="$sarif_file" \
  bash "$tmp/run.sh"
) > "$output_file" 2>&1
status=$?
set -e

echo "exit code: $status"
echo "--- step output ---"
cat "$output_file"
echo "--- summary ---"
cat "$summary_file"

fail=0
if [ "$status" -ne 1 ]; then
  echo "FAIL: expected exit code 1, got $status"
  fail=1
fi
if ! grep -Fq '::error file=Dockerfile,line=2::binary: https://example.com/tool' "$output_file"; then
  echo "FAIL: missing error annotation for Dockerfile line 2"
  fail=1
fi
if ! grep -Fq '| File | Line | Kind | URL |' "$summary_file"; then
  echo "FAIL: missing summary table header"
  fail=1
fi
if ! grep -Fq '| `Dockerfile` | 2 | binary | `https://example.com/tool` |' "$summary_file"; then
  echo "FAIL: missing summary table row"
  fail=1
fi
if ! node -e '
  const fs = require("node:fs");
  const sarif = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const run = sarif.runs && sarif.runs[0];
  if (sarif.version !== "2.1.0") process.exit(1);
  if (!run || run.tool.driver.name !== "binpin") process.exit(1);
  if (!Array.isArray(run.results) || run.results.length !== 1) process.exit(1);
  const uri = run.results[0].locations[0].physicalLocation.artifactLocation.uri;
  if (uri !== "Dockerfile") process.exit(1);
' "$sarif_file"; then
  echo "FAIL: SARIF file is missing or invalid"
  fail=1
fi

# Second run: pin-dry-run with the file ignored shows the mode branch and summary.
pin_summary="$tmp/pin-summary.md"
pin_output="$tmp/pin-output.txt"
: > "$pin_summary"

set +e
(
  cd "$tmp"
  GITHUB_ACTION_PATH="$repo_root" \
  GITHUB_STEP_SUMMARY="$pin_summary" \
  BINPIN_PATHS="." \
  BINPIN_IGNORE="Dockerfile" \
        BINPIN_MODE="pin-dry-run" \
      BINPIN_SARIF_FILE="" \
      bash "$tmp/run.sh"
) > "$pin_output" 2>&1
pin_status=$?
set -e

echo "--- pin-dry-run (ignored file) ---"
echo "exit code: $pin_status"
cat "$pin_summary"

if [ "$pin_status" -ne 0 ]; then
  echo "FAIL: expected exit code 0 for pin-dry-run, got $pin_status"
  fail=1
fi
if ! grep -Fq 'No changes.' "$pin_summary"; then
  echo "FAIL: missing 'No changes.' in pin-dry-run summary"
  fail=1
fi

if [ "$fail" -ne 0 ]; then
  exit 1
fi
echo "smoke test passed"
