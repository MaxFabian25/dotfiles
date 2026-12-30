# Ardia

Ardia is a Chromium browser that the user is putting in Chrome's place. On the Mac and the Omarchy laptop it is the user's own browser, which this page is about up to its last two sections. Its `ardia` command works in background tabs of the open browser, with the accounts that are signed in there. Ardia lets it in without a prompt.

Its makers' own skill, `ardia`, is installed on both and teaches the commands. This page adds the user's rules. Where the two differ, follow this page.

## When to use it

On the Mac, use Ardia first, also to read ordinary web pages. It opens most of the pages that refuse `agent-browser`. Use `agent-browser` there for these:

- **Many pages from a site where the user has an account**, such as a hundred profiles. Read them signed out, because the site could lock the account.
- **Tests of a website that need a clean browser.** The user's cookies and extensions would change the result.
- **More sessions than Ardia has room for.** It takes eight connections at a time, and each open session holds one.

On the Omarchy laptop, use the `ardia` command only for a page or an account in the user's own browser. It works there only while the user has Ardia open, and otherwise says "Ardia isn't running". Then leave it closed and read the page in Chrome, as below. For everything else there, ordinary pages included, use `agent-browser`.

## Which browser holds the account

An account moves when the user signs in to it in Ardia. Look there first. When the site shows you signed out, read it in Chrome, as [attach.md](attach.md) and [read-page.md](read-page.md) say, and leave the sign-in to the user. Copy no cookies from Chrome.

## Use it

1. Load the `ardia` skill once per session. From another machine, `ardia skills get` prints it, with `--full` for the reference.
2. Name one session per task, with a random suffix, and pass it every time: `ardia browse --session NAME open URL`. Without a name, each new shell and each `ssh` call starts a helper of its own.
3. Work in tabs that your session opened. The user's own tabs stay as they are.
4. End with `ardia browse --session NAME close`, also when the task fails. Done when `ardia browse session list` no longer shows NAME.

From another machine, run it on the Mac over SSH with `PATH=$HOME/.local/bin:$PATH`.

## What to watch

- **"Connection reset by peer" or "Too many programs are connected".** All eight connections are taken. List the sessions, close yours, and use `agent-browser` or wait for the others.
- **The site takes you for the user.** Ardia hides that a program is at work. Keep to the pace of a person on a signed-in account. At a bot check or an unexpected sign-out there, stop and tell the user, because the account is at stake. When a page that needs no sign-in shows a bot check, go on as [bot-walls.md](bot-walls.md) says.
- **The same approvals hold as in Chrome.** Reading what the request needs is covered. Sending, posting and changing need the user's request.
- **No setting to switch off.** The remote debugging steps in [attach.md](attach.md) are for Chrome. Leave "Let programs control Ardia" on, which the laptop's messages call "Let the ardia command control Ardia".
- **Mac programs go through `cua-driver-defaults`.** The makers' skill recommends `ardia computer`, which would install an older copy of the same driver beside ours.

## The agents' Ardia on the Mac

"Ardia for agents" is a second Ardia on the Mac, with a profile that all agents share and an orange robot as its icon. Use it for an account that agents have there, such as X, or for a sign-in that a later task needs. `account-sign-in` says how under "The Mac's shared browser". The `ardia` command reaches it with `ardia --port PORT browse …`, where PORT is that browser's `--remote-debugging-port`.

- **Sign-ins that Google Chrome saved don't come along.** On the Mac, Ardia 0.2.53 couldn't read the cookies of a Chrome 159 profile on 26 December 2026, and removed them. Open a Chrome profile in Ardia only as a copy.
- **A window for each agent.** A click took 5 seconds in a tab hidden behind another in its window, and in Chrome 4 of 4 such clicks got lost.

## Ardia on Omarchy and WSL

There Ardia is also the agents' browser, in windows and profiles apart from the user's own. `agent-browser`, `plain_page.mjs` and the account skills start it through `~/.local/bin/ardia-agent`, and you use them as with Chrome. WSL has no `ardia` command.

- **Headless is a real window.** It opens on a hidden display, so its user agent is an ordinary one. Leave out `--user-agent`.
- **The hidden display shows 5 pictures a second,** because Ardia draws in software there. Measure animations or frame rates in headless Chrome: pass `--executable-path /opt/google/chrome/chrome` and leave out `--headed`.
- **The first page takes longer,** up to 10 seconds, while Ardia waits for its ad blocker.
- **`--force-renderer-accessibility` with no session bus** is how `cua-driver` can read a page. The launcher takes care of it. Started another way, Ardia shows `cua-driver` no elements ("ambiguous AT-SPI application selection").
- **When a site or tool fails only in Ardia,** use Chrome for that task with `--executable-path` and a profile of its own, and tell the user.
