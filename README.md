<h1 align="center">AI Usage Dashboard</h1>

<p align="center">
  One local page for the plan limits of all your Claude and ChatGPT (Codex) accounts.<br>
  See what is used, when it resets, and which account to use next.
</p>

<p align="center">
  <img alt="MIT license" src="https://img.shields.io/badge/license-MIT-2fb677">
  <img alt="Node 18 or newer" src="https://img.shields.io/badge/node-18%2B-2fb677">
  <img alt="No dependencies" src="https://img.shields.io/badge/dependencies-none-2fb677">
  <img alt="Runs on your computer only" src="https://img.shields.io/badge/runs-locally-2fb677">
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/dark.png">
    <img alt="The dashboard: a summary of which accounts have room, then one card per account with a ring for each limit" src="docs/light.png" width="900">
  </picture>
</p>

<p align="center"><sub>Demo data. Run <code>node server.mjs --demo</code> to see this yourself.</sub></p>

## Why

If you juggle more than one AI subscription, you end up opening each app to find out which one
still has room. This puts every account on one page and answers three questions:

- Which account can I use right now?
- When does the maxed-out one come back?
- How much of the week is left across all of them?

It runs only on your computer. Nothing to install besides Node, no dependencies, no account
with anyone. Your sign-ins go to the service they belong to and nowhere else.

> [!NOTE]
> Unofficial. Not affiliated with Anthropic or OpenAI. Plan limits are read from the same
> private endpoints those companies' own apps use, so either can change or stop working
> without notice.

## Quick start

Needs [Node.js](https://nodejs.org) 18 or newer.

```sh
git clone https://github.com/Meowssi/TrackAIUsage.git
cd TrackAIUsage
node server.mjs
```

Then open http://localhost:7878. On Windows you can double-click `start.cmd` instead.

| Want | Run |
| --- | --- |
| A look around with fake accounts | `node server.mjs --demo` |
| Another port | `PORT=8000 node server.mjs` |

### Hand it to an AI agent

Paste this into Claude Code, Codex or any coding agent:

```text
Clone https://github.com/Meowssi/TrackAIUsage, check that Node 18 or newer is installed, start it with "node server.mjs", open http://localhost:7878 and tell me what each card means. Never read, print or upload anything inside the accounts/ folder.
```

Agents working on the code itself should read [AGENTS.md](AGENTS.md) first.

## What it supports

| Service | What you get |
| --- | --- |
| Claude (Pro, Max, Team) | 5-hour, weekly and per-model limits, reset times, plan and renewal date |
| ChatGPT / Codex | 5-hour and weekly limits, reset times, reset count, plan and renewal date |

## Accounts

**This PC** cards appear by themselves. They show whatever Claude Code and the Codex app are
signed into right now. The dashboard only reads those sign-ins. It never refreshes them, so it
cannot log those apps out. If a card says "expired", open that app once.

**Add account** adds another Claude or ChatGPT account. It needs the `claude` or `codex`
command installed. A window opens and you sign in there. That sign-in is separate, lives in
`accounts/`, and the dashboard keeps it fresh by itself. On macOS and Linux no window opens.
The page shows one command to run in a terminal instead.

An account that shows up both ways is shown once.

## Reading the page

- **Top row:** how many accounts have room, which to use next, which frees up next, weekly
  capacity left, and how many are maxed out.
- **One card per account:** a ring for each limit, where the filled part is what you have
  used. Next to it, how much room is left on the tightest limit, or when a maxed-out account
  comes back.
- **Maxed out** means 98% used or more. An asterisk means it is close but not at a full 100%.
  Hover it for the real number.
- **⋯ on a card:** add a note, rename, sign in again, remove.
- **"Numbers from 12 min ago"** on a card means the service did not answer just now, usually
  because it is limiting how often usage can be checked. The last good numbers stay up and the
  dashboard tries again in a few minutes.

## Settings

The slider icon, top right.

| Setting | What it does |
| --- | --- |
| Theme | Light, dark, or follow your system |
| Sort | Most room first, next reset first, by name, or the order you added them |
| Refresh | How often the numbers update |
| Hide emails | Masks addresses everywhere, for screenshots. `main@example.com` becomes `m•••@exa•••` |
| Notify | Desktop notification when a maxed-out account has room again |
| Resets tracker | Count resets by hand with + and −. Claude does not report a reset count, so this is the only honest way to track one. ChatGPT does report one, and that real number is always shown |

## Privacy and safety

- The server listens on `127.0.0.1` only. It refuses requests that come from other websites,
  and the page cannot be put inside a frame.
- Sign-in tokens and raw service replies are never sent to the page. It gets percentages,
  reset times, plan names and your email address.
- The page may only talk to the dashboard itself and load one typeface from Google Fonts.
  Remove the `<link>` lines at the top of `index.html` to run fully offline. It falls back to
  your system font.
- The whole thing is two readable files: `server.mjs` and `index.html`.

Where things are kept:

| Place | What | Leaves your computer? |
| --- | --- | --- |
| `accounts/` | Sign-ins for accounts you added | Only to the service they belong to. Git-ignored. Do not upload or share it |
| `data/` | Notes and reset counts | No. Git-ignored |
| Browser storage | Your settings | No |

## Where the numbers come from

| Source | Endpoint |
| --- | --- |
| Claude | `api.anthropic.com/api/oauth/usage`, the same data as `/usage` in Claude Code |
| ChatGPT | `chatgpt.com/backend-api/wham/usage`, the same data as the Codex usage panel |

## Known limits

- Windows is where this is used daily. macOS and Linux should work, since it is plain Node,
  but are less tested.
- Claude limits how often usage can be checked. With many accounts and a one-minute refresh you
  may see "Numbers from … ago" now and then. Pick a longer refresh in Settings.
- Running two copies of the dashboard at once doubles the checks. Run one.

## Contributing

Issues and pull requests are welcome. Use `node server.mjs --demo` while working on the page,
and keep it dependency-free: one server file, one page file.

## License

MIT. See [LICENSE](LICENSE).
