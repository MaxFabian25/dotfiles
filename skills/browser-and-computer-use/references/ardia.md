# The user's Ardia on the Mac

Ardia is a Chromium browser that the user is putting in Chrome's place, on the Mac first. Its `ardia` command works in background tabs of the open browser, with the accounts that are signed in there. Ardia lets it in without a prompt.

## Which browser holds the account

An account moves when the user signs in to it in Ardia. Look there first. When the site shows you signed out, read it in Chrome, as [attach.md](attach.md) and [read-page.md](read-page.md) say, and leave the sign-in to the user. Copy no cookies from Chrome.

## Use it

1. Load the guide that ships with the command once per session: `ardia skills get`, with `--full` for the reference. Where it differs from this skill, follow this skill.
2. Name one session per task, with a random suffix, and pass it every time: `ardia browse --session NAME open URL`. Without a name, each new shell and each `ssh` call starts a helper of its own.
3. Work in tabs that your session opened. The user's own tabs stay as they are.
4. End with `ardia browse --session NAME close`, also when the task fails. Done when `ardia browse session list` no longer shows NAME.

From another machine, run it over SSH with `PATH=$HOME/.local/bin:$PATH`.

## What to watch

- **"Connection reset by peer" or "Too many programs are connected".** Ardia takes eight connections at a time, and each open session holds one. List the sessions, close yours, and wait for the others.
- **The site takes you for the user.** Ardia hides that a program is at work. Keep to the pace of a person on a signed-in account. At a bot check or an unexpected sign-out, stop and tell the user, because the account is at stake.
- **The same approvals hold as in Chrome.** Reading what the request needs is covered. Sending, posting and changing need the user's request.
- **No setting to switch off.** The remote debugging steps in [attach.md](attach.md) are for Chrome. Leave "Let programs control Ardia" on.
- **Ardia's own skill folder.** Installing the command writes a skill named `ardia` into the agents' skill folders. It was removed on purpose, because skills come from the dotfiles. This page and `ardia skills get` take its place.
