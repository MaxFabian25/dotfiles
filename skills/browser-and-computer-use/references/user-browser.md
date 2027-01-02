# The user's own browser

Ardia is the user's own browser on the Mac and the Omarchy laptop. `ardia browse` works in it in background tabs, with the accounts that are signed in there, and raises no prompt.

This command says which browser holds which site. Run it before you open one:

```bash
bun --no-env-file --config=/dev/null ~/.claude/skills/account-sign-in/scripts/agent_profiles.mjs list
```

A site that it lacks may still be signed in, so try the user's browser and then the agents'.

## Commands

```bash
ardia browse --session NAME open URL   # prints the page's controls too
ardia browse --session NAME click @e3
ardia browse --session NAME eval 'EXPRESSION'   # one value, without the rest of an account page
ardia browse --session NAME close
```

Done when `ardia browse session list` no longer shows NAME. For anything else, `ardia browse --help` lists the commands. From another machine, run it on the Mac over SSH with `PATH=$HOME/.local/bin:$PATH`.

- **Always give a command word after `ardia`, and a number after `--port`.** `ardia` with neither, with an option first, or with an empty `--port`, opens the user's browser on their screen.
- **It drives a browser that is already open.** So it refuses `--headed`, `--profile`, `--proxy`, `--executable-path`, `doctor` and `connect`, which `agent-browser` has.
- **On the laptop it works only while the user has Ardia open.** When it says "Ardia isn't running", leave it closed and tell the user.
- **WSL has no `ardia` command.** The name starts the browser there instead.

## Rules

- **Work in tabs that your session opened.** The user's own tabs stay as they are.
- **Keep to the pace of a person.** The site takes you for the user.
- **Read many pages of one site signed out,** such as a hundred profiles, with `agent-browser`. The site could lock the account.
- **Check who is signed in.** When a site knows several accounts, pass a hint, such as `https://outlook.office.com/mail/?login_hint=ADDRESS`, and read the address on the page before you search or capture.
- **Leave "Let programs control Ardia" on.** The laptop calls it "Let the ardia command control Ardia".

## When it doesn't work

- **The site shows you signed out.** Look in [the agents' browser](agents-browser.md). Then read the page in the user's Chrome, which still holds some accounts, with [`read_page.mjs`](read-page.md). For more than reading there, see [attach.md](attach.md). If the page only asks which remembered account to use, choose the one that the task needs. When all of them are signed out, [sign in yourself in the agents' browser](agents-browser.md#sign-in-to-a-site-there), and leave the user's own as it is. Copy no cookies between browsers.
- **"Connection reset by peer" or "Too many programs are connected".** All eight connections are taken, one for each open session. Close yours, then wait for the others.
