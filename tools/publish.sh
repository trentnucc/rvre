#!/usr/bin/env bash
#
# Ship a userscript update: validate it, bump the @version so Tampermonkey
# notices, commit, and push. Everyone who installed it gets the new version on
# their next update check. This is the "one command" for shipping.
#
# Usage:
#   tools/publish.sh <script-name> [patch|minor|major]   # default: patch
#
# Examples:
#   tools/publish.sh boxmix            # 0.1.0 -> 0.1.1
#   tools/publish.sh boxmix minor      # 0.1.1 -> 0.2.0
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./config.sh
source "${SCRIPT_DIR}/config.sh"
ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

name="${1:-}"
level="${2:-patch}"

if [[ -z "$name" ]]; then
  echo "Usage: tools/publish.sh <script-name> [patch|minor|major]" >&2
  exit 1
fi

name="${name%.user.js}"          # tolerate "boxmix.user.js"
file="${ROOT}/scripts/${name}.user.js"
if [[ ! -f "$file" ]]; then
  echo "Error: scripts/${name}.user.js not found." >&2
  exit 1
fi

# Never publish something that would break on install/update.
bash "${SCRIPT_DIR}/validate.sh" "$file"

cur="$(sed -n -E 's|^//[[:space:]]*@version[[:space:]]+([^[:space:]]+).*|\1|p' "$file" | head -n1)"
if [[ ! "$cur" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Error: @version '$cur' is not semver X.Y.Z; fix it before publishing." >&2
  exit 1
fi

IFS=. read -r MAJ MIN PAT <<< "$cur"
case "$level" in
  major) MAJ=$((MAJ + 1)); MIN=0; PAT=0 ;;
  minor) MIN=$((MIN + 1)); PAT=0 ;;
  patch) PAT=$((PAT + 1)) ;;
  *) echo "Error: level must be patch, minor, or major." >&2; exit 1 ;;
esac
new="${MAJ}.${MIN}.${PAT}"

# Rewrite only the @version line. Temp-file swap keeps this portable across
# GNU and BSD sed.
tmp="$(mktemp)"
sed -E "s|^(//[[:space:]]*@version[[:space:]]+).*|\1${new}|" "$file" > "$tmp"
mv "$tmp" "$file"

echo "Bumped ${name}: ${cur} -> ${new}"

git -C "$ROOT" add "$file"
git -C "$ROOT" commit -m "publish(${name}): v${new}"

branch="$(git -C "$ROOT" rev-parse --abbrev-ref HEAD)"
attempt=0
until git -C "$ROOT" push -u origin "$branch"; do
  attempt=$((attempt + 1))
  if [[ $attempt -ge 4 ]]; then
    echo "Error: push failed after ${attempt} attempts." >&2
    exit 1
  fi
  wait=$((2 ** attempt))
  echo "push failed, retrying in ${wait}s..." >&2
  sleep "$wait"
done

echo ""
echo "Shipped ${name} v${new}. Install / update URL:"
echo "  ${RAW_BASE}/${name}.user.js"
