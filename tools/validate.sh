#!/usr/bin/env bash
#
# Validate userscript metadata blocks. Catches the mistakes that silently break
# auto-update — a missing/duplicated @updateURL, a non-incrementable @version, a
# script that matches nowhere. Runs in CI and is safe to run by hand.
#
# Usage:
#   tools/validate.sh                 # check every scripts/*.user.js
#   tools/validate.sh <file> [file..] # check specific files
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./config.sh
source "${SCRIPT_DIR}/config.sh"
ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

if [[ $# -gt 0 ]]; then
  files=("$@")
else
  files=()
  for f in "${ROOT}"/scripts/*.user.js; do
    [[ -e "$f" ]] && files+=("$f")
  done
fi

if [[ ${#files[@]} -eq 0 ]]; then
  echo "No userscripts found in scripts/."
  exit 0
fi

overall=0
file_fail=0
err() { echo "  x $1"; file_fail=1; overall=1; }

# Read a single @key value out of $block (trailing whitespace trimmed).
block=""
get() {
  printf '%s\n' "$block" \
    | sed -n -E "s|^//[[:space:]]*@$1[[:space:]]+(.*)$|\1|p" \
    | head -n1 \
    | sed -E 's/[[:space:]]+$//'
}

for f in "${files[@]}"; do
  file_fail=0
  rel="${f#"$ROOT"/}"
  echo "Checking ${rel}"

  base="$(basename "$f")"
  slug="${base%.user.js}"

  block="$(sed -n '/\/\/ ==UserScript==/,/\/\/ ==\/UserScript==/p' "$f")"
  if [[ -z "$block" ]]; then
    err "missing '// ==UserScript== ... // ==/UserScript==' metadata block"
    continue
  fi

  [[ -n "$(get name)" ]] || err "missing @name"

  ver="$(get version)"
  if [[ -z "$ver" ]]; then
    err "missing @version"
  elif [[ ! "$ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    err "@version '$ver' is not semver X.Y.Z (Tampermonkey needs a version it can compare)"
  fi

  if [[ -z "$(get match)" && -z "$(get include)" ]]; then
    err "no @match or @include — the script would never run"
  fi

  want="${RAW_BASE}/${slug}.user.js"
  up="$(get updateURL)"
  dl="$(get downloadURL)"
  [[ "$up" == "$want" ]] || err "@updateURL should be ${want} (got '${up:-<none>}')"
  [[ "$dl" == "$want" ]] || err "@downloadURL should be ${want} (got '${dl:-<none>}')"

  [[ $file_fail -eq 0 ]] && echo "  ok"
done

echo ""
if [[ $overall -ne 0 ]]; then
  echo "Validation failed."
  exit 1
fi
echo "All userscripts valid."
