---
name: browser-and-computer-use
description: Drive browsers (`ardia`, `agent-browser`) and native apps (`cua-driver`) on any machine. Load it before the `ardia` and `cua-driver` skills. Use before telling the user you cannot reach or click something, giving click steps, or saying only they can act on a signed-in site; for web testing, HTML screenshots or image exports, Playwright scripts, paywalled news, X post text, 403 or bot walls, UI-only app values, or cleaning up installed tools.
---

# Browser and computer use

Take the first row that fits, read what it names, and start. A CLI or API that gives the answer comes before every row.

| The task needs | Use | Read |
| --- | --- | --- |
| Mail, chat, Canvas, CBS, LinkedIn, X | that account's script | its own skill |
| The work PC, or an account of the employer | what the page names | [work-pc.md](references/work-pc.md) |
| A step that only the user can do, such as a CAPTCHA or a passkey. This includes submitting a filled form unless the site's skill lets you submit it after the user's word. | a window on the Mac | [handover.md](references/handover.md) |
| Paywalled news | `read_page.mjs` | [read-page.md](references/read-page.md) |
| A program or system dialog | `cua-driver-defaults` | [computer-use.md](references/computer-use.md) |
| A Google, Claude or job-portal account, or a login: you sign in yourself | the agents' own browser | [agents-browser.md](references/agents-browser.md) |
| Another site the user is signed in to | `ardia browse` in the user's browser; signed out there: the row above | [user-browser.md](references/user-browser.md) |
| Any other page | `agent-browser`, on this computer | nothing |
| That page, after a 403 or bot check | `plain_page.mjs` | [bot-walls.md](references/bot-walls.md) |

`agent-browser`: `open URL`, `snapshot -i`, `click @e3`, `wait --text WORDS`, `close`. For a set width or a layout check, read [page-checks.md](references/page-checks.md). For downloads, launch flags or a failing command, read [pages.md](references/pages.md). Script paths start at this skill's folder.

- **Session:** name it after the task with a random suffix, pass `--session NAME` every time, and close only yours, also after a failure.
- **Reading:** on every computer, read what the request needs in a signed-in browser without asking, and say so.
- **Changing:** sending, posting, changing and new permissions need the user's request.
- **Work PC:** open the user's Chrome yourself for the sites that the request needs. Ask before another site there, an install on Windows or a new right for a program.
- **Bot check or unexpected sign-out on a signed-in site:** stop and tell the user, because the account is at stake.
- **Before "I can't":** try the next row that fits, and name what you tried.
- **Going around a rule:** quote its reason in your report, and ask one direct question.

To change this skill, read [maintenance.md](references/maintenance.md).
