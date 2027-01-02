# The agents' browser on the Mac

All agents on the Mac share one signed-in browser, "Ardia for agents", with an orange robot as its icon. A sign-in to a site there holds for all of them. It stands apart from the user's own Ardia and Chrome.

`bun --no-env-file --config=/dev/null ~/.claude/skills/account-sign-in/scripts/agent_profiles.mjs list` says which browser holds which site. A site that it lacks may still be signed in here. Some accounts live on another computer: Google, for example, also has a profile on the laptop, which `account_action.mjs` there drives.

## Commands

Run them on the Mac. From another machine, keep both pairs of quotes. MAC is its name in `work-across-tailscale-machines`:

```sh
ssh -n MAC 'zsh -lc "bun --no-env-file --config=/dev/null ~/.claude/skills/account-sign-in/scripts/agent_profiles.mjs open ACCOUNT NAME \"URL\""'
```

1. **Open your window** with `agent_profiles.mjs open ACCOUNT NAME URL`. Copy the command for your site from the list's ROUTE column. For a site without a row, ACCOUNT is `mac`. End NAME with a random suffix. Exit 75 means that someone is signing in there, so try again later. X goes through the `x-browser` skill.
2. **Work in it** with `bun --no-env-file --config=/dev/null ~/.claude/skills/browser-and-computer-use/scripts/ab_session.mjs run NAME COMMAND...`, in the same SSH form. `eval 'EXPRESSION'` reads one value without the rest of an account page.
3. **Close it** with `agent_profiles.mjs close NAME`, also when the task fails. When it names a page that came from yours and is still open, ask the user to close that page. While the user still has to act in your window, leave it open. Tell them the page's title, and that it is in "Ardia for agents", perhaps behind their other windows.

## Rules

- **Stay in the tab that `open` gave you.** `tab new` and `tab ID` can land in another agent's window or in front of the user, and clicks in a hidden page get lost. For a pop-up, read its address with `tab list` and `open` it in your own tab. When your tab is gone, run `close NAME`, then `open` again, whatever `agent-browser` suggests.
- **Touch only your own pages.** `tab list` also names those of other agents.
- **Sign out with the site's own button.** All agents share the cookies, so `cookies clear` signs every one of them out.
- **Leave the browser running,** and make no profile of your own on the Mac.
- **Keep cookies and tokens out of output,** and profile folders out of repositories.

## Sign in to a site there

**Sign in yourself** when the task needs the site and a password vault that you may already read holds its login. Use the login and the one-time code from there, as `references/sign-in-yourself.md` in `account-sign-in` says. Its table names the accounts that go another way.

**When a site refuses because a program controls the browser, as Google does:** close your window and run `agent_profiles.mjs sign-in URL`. It opens the page in the same profile without that control, in front of the user, and you sign in there.

- **It stops while any page is open there,** and names each one with its session. Wait for another agent's session. A page in no session may hold a form that the user sends themselves, so ask them to finish and close it.
- **Quit "Ardia for agents" afterwards,** because `open` stops for every agent until then.

**Leave a step to the user only when the vault lacks the login or only they can do it,** such as a CAPTCHA, a passkey or a QR code for their phone. Hand the window over as [handover.md](handover.md) says.
