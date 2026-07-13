# rvre — userscript suite

A small repo that holds a set of [Tampermonkey](https://www.tampermonkey.net/)
userscripts and gives them **one-click install** and **hands-off auto-update**.

Edit a script → `tools/publish.sh <name>` → everyone who installed it gets the
new version on their next update check. No copy-paste, no re-sending links.

## Install

Click the install link with Tampermonkey installed and you'll get its install
page — hit **Install**. Done.

| Script | What it does | Install |
| ------ | ------------ | ------- |
| MIA2 PPA Export + Slack | Exports MIA2 PPA tables and posts hourly SC/MHE/recap summaries to Slack | [install](https://raw.githubusercontent.com/trentnucc/rvre/main/scripts/mia2-ppa.user.js) |
| Box Mix Selector | Worked example / template (shows a version badge) | [install](https://raw.githubusercontent.com/trentnucc/rvre/main/scripts/boxmix.user.js) |

> Install links resolve against the **`main`** branch, so they go live once a
> script is merged there. On a feature branch, swap `main` for the branch name
> in the URL to test before merging.

**One-time, on the installer's machine:** current Chrome only runs userscripts
when **Developer Mode** is on. Turn it on at `chrome://extensions` (top-right
toggle). This is a Chrome requirement, not something the scripts control.

## How auto-update works

Each script's metadata block carries three lines that do all the work:

```js
// @version      0.1.0
// @updateURL    https://raw.githubusercontent.com/trentnucc/rvre/main/scripts/boxmix.user.js
// @downloadURL  https://raw.githubusercontent.com/trentnucc/rvre/main/scripts/boxmix.user.js
```

- Tampermonkey periodically fetches `@updateURL` and reads just the `@version`.
- If it's higher than what's installed, it pulls `@downloadURL` and updates.
- So **a new version only ships when `@version` goes up** — which is exactly
  what `tools/publish.sh` does for you.

GitHub's raw CDN caches for ~5 minutes, so pushes take a few minutes to
propagate. Tampermonkey checks for updates once a day by default (users can
force a check from its dashboard).

## Publish an update

```bash
tools/publish.sh boxmix          # patch bump: 0.1.0 -> 0.1.1
tools/publish.sh boxmix minor    # 0.1.1 -> 0.2.0
tools/publish.sh boxmix major    # 0.2.0 -> 1.0.0
```

It validates the script, bumps `@version`, commits, and pushes. Push runs on
whatever branch you're on; merge to `main` for the update to reach everyone.

## Add a script

```bash
tools/new-script.sh ppa-tracker "PPA Tracker" "*://example.com/*"
```

This scaffolds `scripts/ppa-tracker.user.js` with a correct metadata block —
including the `@updateURL`/`@downloadURL` pair, which is the fiddly bit to get
right by hand. Then edit the body, add a row to the table above, and publish.

## Validate

```bash
tools/validate.sh            # all scripts
tools/validate.sh scripts/boxmix.user.js
```

Checks every script has a metadata block, a semver `@version`, something to
`@match`, and `@updateURL`/`@downloadURL` that point at *its own* raw file — the
classic footgun is copying a script and leaving the old update URL, which makes
one script silently overwrite the other. CI runs this on every push and PR
(`.github/workflows/validate.yml`).

## Secrets (webhooks, tokens, API keys)

**This repo is public, so no secret may ever be committed into a script.** A Slack
webhook, API key, or token hardcoded in a `.user.js` here is exposed to the whole
internet the moment it's pushed — GitHub's code search and credential scrapers pick
them up within minutes.

The pattern instead: keep secrets in **Tampermonkey's per-machine storage** (`GM_setValue`/
`GM_getValue`) and let each install enter them once through the script's own settings
panel. `scripts/mia2-ppa.user.js` does this — its Slack webhooks live behind the
`⚙ Webhooks` button, not in the code. Copy that approach for any new script that needs
a secret.

If a secret ever does land in a commit, treat it as compromised: **rotate it at the
source** (regenerate the Slack webhook / token) — deleting the line isn't enough, git
history keeps it.

## Layout

```
rvre/
├── scripts/              # the userscripts — one <slug>.user.js each
│   ├── mia2-ppa.user.js
│   └── boxmix.user.js
├── tools/
│   ├── config.sh         # REPO + BRANCH (the single source of truth for URLs)
│   ├── new-script.sh     # scaffold a new script with correct headers
│   ├── publish.sh        # bump @version + commit + push
│   └── validate.sh       # sanity-check metadata blocks
├── .github/workflows/
│   └── validate.yml      # runs validate.sh in CI
└── README.md
```

## Configuration

Owner/repo and the branch the URLs point at live in `tools/config.sh`. If your
default branch isn't `main`, change `BRANCH` there and re-run `tools/publish.sh`
on each script so its headers match (`validate.sh` will flag any that don't).
