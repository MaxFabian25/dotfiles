# Page checks and downloads: bullets from the Browser section of SKILL.md

## A page at a set width

- To render a page at a set width, such as a 390 px phone, run `set viewport <width> <height>` and then `reload`, and confirm the width with `eval 'window.innerWidth'`. Chrome started headless without agent-browser holds its window at 500 px or wider. For sharp phone images, add the device scale as a third argument, `set viewport 390 900 3`, confirm it with `eval 'window.devicePixelRatio'`, and capture one element with `screenshot <selector> <path>`, which gives a 1170 px-wide image of just that section.
- To check a page's layout at set widths, run `bun --no-env-file --config=/dev/null scripts/page_check.mjs <file-or-url>` on macOS, Linux and WSL, or `bun --no-env-file --config=NUL scripts/page_check.mjs <file-or-url>` on native Windows. It measures 390 and 1366 px and flags text under 12 px by default; `--help` lists its checks and options. Look at its contact sheet or one screenshot per revision rather than many full-page captures.

## Playwright's Chromium on WSL

- On WSL, launch Playwright's Chromium with the GPU off, `chromium.launch({ args: ['--disable-gpu', '--disable-software-rasterizer'] })`, for screenshot checks and temporary browser stand-ins that do not test graphics. Before a headed stand-in, verify the display works. For an unavailable display, follow the approved hidden-display guidance in SKILL.md. Stop on repeated resource failures. Add the flags only when `WSL_DISTRO_NAME` is set, so CI keeps Chromium's default rendering: `chromium.launch(process.env.WSL_DISTRO_NAME ? { args: [...] } : {})`.
- With the default launch, the first screenshot in a fresh browser can stall for over a minute or fail, and the stall comes and goes, so set the flags even when a run is fast. On 2026-11-23, in one site's rendered-page check, the first full-page screenshot at 390 px took 4.7 s, 70.2 s, 98.5 s and 99.2 s in four of five runs with the default launch, and the other run failed with "Unable to capture screenshot". With the GPU off it took 55 to 67 ms in five runs. On 2026-11-22, `--in-process-gpu` (94 s) and `--use-angle=swiftshader` (93 s) did not help. Later on 2026-11-23, at about 13:00 CET with Playwright 1.65.0, none of 15 default runs stalled (105 to 408 ms).
- `agent-browser` passes the same flags to Chrome with `--args "--disable-gpu,--disable-software-rasterizer"` on `open`. It is untested whether `agent-browser` has this stall. On 2026-11-23 at about 13:00 CET, when Playwright's Chromium was not stalling either, agent-browser 0.43.0 with Google Chrome 158 took 81 to 356 ms for its first screenshot in six runs with the default launch, and 88 to 235 ms in six runs with the GPU off.

## Hover styles

- Headless Chrome reports no hover pointer, so `@media (hover: hover)` rules never apply and a probe measures the touch styles. To test hover styles, pass `--args "--blink-settings=availableHoverTypes=2,primaryHoverType=2,availablePointerTypes=4,primaryPointerType=4"` on `open` and every later command, as the launch-flag bullet in SKILL.md says, and confirm with `eval 'matchMedia("(hover: hover)").matches'`.

## Probes that wait on the page's timers

- A probe that waits on the page's own timers or `requestAnimationFrame` stalls or reports false misses in a headless tab on a busy machine, because Chrome throttles them. Wait from the driver side, turn on focus emulation, and split a long run, such as by width, so each part ends well inside the shell tool's time limit. For real pointer presses, forced states such as `:hover`, `Emulation.*` settings and awaited evaluations, drive the session's DevTools socket with `bun --no-env-file --config=/dev/null scripts/cdp.mjs` (or `bun --no-env-file --config=NUL scripts/cdp.mjs` on native Windows), which attaches to the session's page and turns on focus emulation, rather than writing a driver of your own.

## Downloads

- Download by clicking: pass `--download-path <scratch-directory>` on `open`, click the link, and wait for the file to appear there. In 0.39.1 the `download` command cancels every download on Windows ([vercel-labs/agent-browser#1659](https://github.com/vercel-labs/agent-browser/issues/1659)) and sends later clicks to its own directory. For several files from one signed-in site, fetch each inside the page and return it as base64 through `eval --stdin`, because Chrome blocks a site's second and later automatic downloads; stop a download loop after its first miss.

## Project Playwright browsers (`pw_server.mjs`)

- Use `bun --no-env-file --config=/dev/null scripts/pw_server.mjs` to resolve a project's Playwright browser build instead of picking cache directories or shared ports by hand:
  - `resolve --project <dir> --engine <chromium|webkit|firefox> [--mode smoke|exact]`: selects installed Chrome for interchangeable Chromium `--mode smoke` runs, keeps `--mode exact` checks pinned to the project's Playwright build, and matches unavailable host WebKit to the project's Playwright container version (`mcr.microsoft.com/playwright:v<version>-...`). Refuses an unavailable or mismatched build with `No matching browser for this project version.`.
  - `run --project <dir> --engine webkit -- <command...>` (or `start` / `stop <container>`): allocates a private loopback port on `127.0.0.1`, exports `PW_TEST_CONNECT_WS_ENDPOINT`, and cleans up only that run's container on exit so simultaneous runs do not collide.

## Web QA check report

- When verifying an interactive web flow end to end, state a one-sentence target flow (`entry -> action -> expected result`), verify six checks (page identity, non-blank DOM, no framework error overlay, console health, screenshot evidence, and interaction proof), and report pass/fail per check alongside the captured screenshots.
