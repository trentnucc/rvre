#!/usr/bin/env bash
#
# Scaffold a new userscript with correct Tampermonkey headers, including the
# @updateURL/@downloadURL that make auto-update work. Getting those URLs right
# by hand is the easiest thing to fumble, so let this generate them.
#
# Usage:
#   tools/new-script.sh <slug> "Human Name" ["@match pattern"]
#
# Example:
#   tools/new-script.sh ppa-tracker "PPA Tracker" "*://example.com/*"
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=./config.sh
source "${SCRIPT_DIR}/config.sh"
ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

slug="${1:-}"
name="${2:-}"
match="${3:-*://*/*}"

if [[ -z "$slug" || -z "$name" ]]; then
  echo "Usage: tools/new-script.sh <slug> \"Human Name\" [@match]" >&2
  echo "Example: tools/new-script.sh ppa-tracker \"PPA Tracker\" \"*://example.com/*\"" >&2
  exit 1
fi

if [[ ! "$slug" =~ ^[a-z0-9][a-z0-9-]*$ ]]; then
  echo "Error: slug must be lowercase letters, digits and hyphens (e.g. box-mix)." >&2
  exit 1
fi

dest="${ROOT}/scripts/${slug}.user.js"
if [[ -e "$dest" ]]; then
  echo "Error: scripts/${slug}.user.js already exists." >&2
  exit 1
fi

url="${RAW_BASE}/${slug}.user.js"

# Metadata block (interpolated).
cat > "$dest" <<META
// ==UserScript==
// @name         ${name}
// @namespace    https://github.com/${REPO}
// @version      0.1.0
// @description  ${name} — TODO: describe what it does.
// @author       trentnucc
// @match        ${match}
// @grant        none
// @updateURL    ${url}
// @downloadURL  ${url}
// ==/UserScript==
META

# Body (verbatim — not interpolated).
cat >> "$dest" <<'BODY'

(function () {
  'use strict';

  // TODO: replace this with your script.
})();
BODY

echo "Created scripts/${slug}.user.js"
echo ""
echo "Next:"
echo "  1. Edit the @match line and the body in scripts/${slug}.user.js"
echo "  2. Add a row for it to the table in README.md"
echo "  3. Ship it:  tools/publish.sh ${slug}"
echo ""
echo "Install / update URL (live once merged to ${BRANCH}):"
echo "  ${url}"
