# Shared configuration for the rvre userscript suite tooling.
# Sourced by new-script.sh, publish.sh, and validate.sh.

# GitHub "owner/repo" that hosts the scripts.
REPO="trentnucc/rvre"

# Branch that install/update URLs point to. Scripts become live/installable
# once they land here (the repo's default branch). If your default branch is
# not "main", change it here and re-run tools/publish.sh on each script so the
# @updateURL/@downloadURL headers match (validate.sh enforces this).
BRANCH="main"

# Base URL for raw userscript files. Do not edit directly — derived from above.
RAW_BASE="https://raw.githubusercontent.com/${REPO}/${BRANCH}/scripts"
