---
name: powerpoint-com-wsl
description: Render, measure, export, and inspect `.pptx` decks in Windows desktop PowerPoint from WSL over COM (`powershell.exe`). Use when checking true PowerPoint text fit, line breaks, non-LibreOffice fonts, PDF export, or slide-show links, after deck repairs, and before opening, checking, or closing the user's PowerPoint.
---

# PowerPoint over COM from WSL

LibreOffice substitutes fonts and moves line breaks, so a deck in any font it lacks fits differently
there than in PowerPoint. Desktop PowerPoint on the Windows host is the true render. Drive it over
COM from WSL with Windows PowerShell. This needs WSL, desktop PowerPoint on its Windows host, and Bun
in WSL.

## Measure and export

Run the bundled script for a deck's measurements and PowerPoint's own PDF:

```sh
bun --no-env-file --config=/dev/null scripts/powerpoint.mjs deck.pptx --json layout.json --pdf deck.pdf
```

It copies the deck and `scripts/measure.ps1` into a job folder in the Windows user's temp folder,
runs PowerPoint there without a window, and deletes the folder. For each slide it reports every
shape's position and size; each text's width, height, line count, inner margins, word wrap, and
autofit; the words PowerPoint broke across lines, in text boxes and table cells; table row heights
and column widths; links, layout, and section. It stops with exit 3 when PowerPoint is already
running, because the user may be working in it, and `--allow-running` measures in that instance
without closing it.

A job without a result, or past `--job-timeout` (900 s), exits 1. The PowerPoint that a job started
ends by itself after the job, or is stopped by its process ID. One that was open before the job stays,
and so does one that someone may be using by then. Stderr then names the process, why it stayed and
the job's deck when that may still be open in it. Read
[references/own-scripts.md](references/own-scripts.md) before you close anything there.

Run one job at a time. Where the `work-across-tailscale-machines` skill is installed, take the
`windows-desktop` claim it asks for before a job, with a note that says what the job leaves free, so
that another thread does not wait on it to use the screen: `--note 'powerpoint-com-wsl: a windowless
PowerPoint over COM; the foreground and the clipboard stay free unless a slide show runs, which takes
the screen'`.

## Rules for your own scripts

Before writing or debugging your own PowerShell COM script for PowerPoint, opening a deck for the user, checking a repair, testing slide-show links, checking installed fonts, or closing a leftover or user PowerPoint instance, read [references/own-scripts.md](references/own-scripts.md).

The job is done when the results are saved outside the job folder, the job folder is gone, and stderr
names no PowerPoint that was left. When it names one that stayed because of a window, another deck or
a second process, tell the user, and the job is done too.
