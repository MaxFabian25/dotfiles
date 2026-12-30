# Page checks and downloads

## A page at a set width

- To check a page's layout at set widths, run `bun --no-env-file --config=/dev/null scripts/page_check.mjs <file-or-url>` on macOS, Linux and WSL, or `bun --no-env-file --config=NUL scripts/page_check.mjs <file-or-url>` on native Windows. It measures 390 and 1366 px and flags text under 12 px by default. For one phone width with pictures, add `--widths 390 --shots --out FOLDER`. It exits 1 when it finds a problem, and its picture is as wide as the content, so what sticks out of the phone shows too. `--help` lists the rest. After a change, add `--baseline <file-or-url>` with the page as it was before, such as the one that the main branch builds or deploys. The script then marks each problem as new, worse or old, and exits 1 only for new and worse ones. Look at its contact sheet or one screenshot per revision rather than many full-page captures.
- For one picture at a set width, such as a 390 px phone, run `set viewport <width> <height>` and then `reload`, and confirm the width with `eval 'window.innerWidth'`. Chrome started headless without agent-browser holds its window at 500 px or wider. For sharp phone images, add the device scale as a third argument, `set viewport 390 900 3`, confirm it with `eval 'window.devicePixelRatio'`, and capture one element with `screenshot <selector> <path>`, which gives a 1170 px-wide image of just that section.

## Slow first screenshots on WSL

- On WSL, launch a project's own Playwright Chromium with the GPU off, `chromium.launch(process.env.WSL_DISTRO_NAME ? { args: ['--disable-gpu', '--disable-software-rasterizer'] } : {})`, for screenshot checks and temporary browser stand-ins that do not test graphics. Before a headed stand-in, verify the display works. For an unavailable display, follow the hidden-display guidance in [wsl-linux-apps.md](wsl-linux-apps.md). Stop on repeated resource failures. The condition keeps CI on Chromium's default rendering. The stall comes and goes, so keep the flags after a fast run.
- No stall has been seen with `agent-browser`. If one stalls, pass the same flags with `--args "--disable-gpu,--disable-software-rasterizer"` on `open`, as [pages.md](pages.md) says.

## Hover styles

- Headless Chrome can report no hover pointer, and a probe then measures the touch styles. Check with `eval 'matchMedia("(hover: hover)").matches'`. On `false`, pass `--args "--blink-settings=availableHoverTypes=2,primaryHoverType=2,availablePointerTypes=4,primaryPointerType=4"` on `open`, as [pages.md](pages.md) says, and check again.

## Probes that wait on the page's timers

- A probe that waits on the page's own timers or `requestAnimationFrame` stalls or reports false misses in a headless tab on a busy machine, because Chrome throttles them. Wait from the driver side, turn on focus emulation, and split a long run, such as by width, so each part ends well inside the shell tool's time limit. For real pointer presses, forced states such as `:hover`, `Emulation.*` settings and awaited evaluations, drive the session's DevTools socket with `bun --no-env-file --config=/dev/null scripts/cdp.mjs` (or `bun --no-env-file --config=NUL scripts/cdp.mjs` on native Windows), which attaches to the session's page and turns on focus emulation, rather than writing a driver of your own.
- To fix the page's date, pass `--init-script <file>` when the session's browser starts, with a script that replaces `Date`. Timers keep running at their normal speed.

## Animations and PDFs

- Ardia's hidden display on Omarchy and WSL shows few pictures a second. Measure animations and frame rates in Chrome there: `--executable-path /opt/google/chrome/chrome`, without `--headed`, as [pages.md](pages.md) says.
- `agent-browser pdf` ignores the paper size and direction that the page sets, and prints US Letter. For a page with its own `@page` size, send `Page.printToPDF` with `preferCSSPageSize` through `scripts/cdp.mjs`.

## Downloads

- Download by clicking: pass `--download-path <scratch-directory>` on `open`, click the link, and wait for the file to appear there. In 0.39.1 the `download` command cancels every download on Windows ([vercel-labs/agent-browser#1659](https://github.com/vercel-labs/agent-browser/issues/1659)) and sends later clicks to its own directory. For several files from one signed-in site, fetch each inside the page and return it as base64 through `eval --stdin`, because Chrome blocks a site's second and later automatic downloads; stop a download loop after its first miss.

## Project Playwright browsers (`pw_server.mjs`)

- Use `bun --no-env-file --config=/dev/null scripts/pw_server.mjs` to resolve a project's Playwright browser build, or to run its tests on a containerised WebKit, instead of picking cache directories or shared ports by hand. Its `--help` lists the commands and modes.

## Web QA check report

- When verifying an interactive web flow end to end, state a one-sentence target flow (`entry -> action -> expected result`), verify six checks (page identity, non-blank DOM, no framework error overlay, console health, screenshot evidence, and interaction proof), and report pass/fail per check alongside the captured screenshots.
