# Notes for AI agents

A local dashboard for AI plan limits. Two files do everything: `server.mjs` (Node, no
dependencies) and `index.html` (the page, no build step).

## Rules

- Never read, print, copy, commit or upload anything in `accounts/`. It holds the user's
  sign-ins. `data/` is private too. Both are git-ignored. Keep it that way.
- Never send tokens, keys or raw service replies to the page. The page gets percentages, reset
  times, plan names and the account email only.
- The "this PC" cards read the sign-ins of other apps. Read only. Never refresh or rewrite
  those, or the user's apps get logged out.
- No dependencies and no build step. Keep it to one server file and one page file.
- The server must keep listening on `127.0.0.1` only.

## Run

- Real accounts: `node server.mjs`, then http://localhost:7878
- Fake accounts, safe for testing and screenshots: `node server.mjs --demo`
- Another port: set `PORT`

Work against `--demo` unless the user asks otherwise.

## Check your work

There is no test suite. After a change:

1. `node --check server.mjs`
2. Start `PORT=7880 node server.mjs --demo` and load the page in a browser.
3. Look at it in both light and dark.

## Screenshots in the README

`docs/light.png` and `docs/dark.png` are taken from `--demo` at 1340x1280. Retake both when
the look of the page changes. Never take them from real accounts.
