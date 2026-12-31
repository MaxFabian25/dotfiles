// The cases the Python read_page passed, with its fixtures and expected strings. Where the Python tests patched one
// of the module's functions, these stand in for the same part through ReadPageParts.
import { HANG_MS } from "@dotfiles/platform/testing";
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CommandRunner, ProcessLock } from "@dotfiles/platform";
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Result,
} from "effect";
import { recordingStdio, Stdio } from "../src/lib/cli.ts";
import {
  field,
  parseJson,
} from "../src/browser-and-computer-use/lib/page-format.ts";
import {
  addressBar,
  chrome,
  close,
  collapsedQuestions,
  daemon,
  defaultParts,
  expand,
  findDesktop,
  HIDDEN,
  hyprland,
  ignoredSignals,
  isSignInFor,
  keyringRefusal,
  main,
  makeDriver,
  openWindow,
  pageText,
  PLACEHOLDER,
  ReadPageError,
  ReadPageParts,
  ReadPageSystem,
  sameSite,
  settledTree,
  stopDaemon,
  stoppable,
  systemLayer,
} from "../src/browser-and-computer-use/scripts/read_page.ts";
import type {
  Completed,
  DaemonProcess,
  Desktop,
  Driver,
  Json,
  Parts,
  Serve,
} from "../src/browser-and-computer-use/scripts/read_page.ts";
import { ABSENT, atspi, fakeBus } from "./dbus-fake-bus.ts";
import type { Node } from "./dbus-fake-bus.ts";

const AGENT_BROWSER =
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=0 " +
  "--no-first-run --user-data-dir=/var/folders/x/agent-browser-chrome";
const OWN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const RUNTIME = { XDG_RUNTIME_DIR: "/run/user/1000" };
const SOURCE = path.resolve(
  import.meta.dir,
  "../src/browser-and-computer-use/scripts",
);
const posix = process.platform === "win32" ? test.skip : test;

// time.monotonic and time.sleep, where a sleep moves the clock on at once.
const fakeClock = (onSleep?: (seconds: number) => Effect.Effect<void>) => {
  const slept: Array<number> = [];
  const state = { now: 0, slept };
  const nanos = () => BigInt(Math.round(state.now * 1e9));
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => state.now * 1000,
    currentTimeMillis: Effect.sync(() => state.now * 1000),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(nanos),
    sleep: (duration) => {
      const seconds = Duration.toMillis(duration) / 1000;
      return Effect.suspend(() => {
        state.slept.push(seconds);
        state.now += seconds;
        return onSleep === undefined ? Effect.void : onSleep(seconds);
      });
    },
  };
  return { clock, state };
};

type Run = (
  argv: ReadonlyArray<string>,
  options: {
    readonly input?: string;
    readonly env?: unknown;
    readonly timeout: number;
  },
) => Completed;

const done = (stdout = "", returncode = 0, stderr = ""): Completed => ({
  returncode,
  stdout,
  stderr,
});

// The machine as the tests see it: Linux at /run/user/1000 unless a test says otherwise.
const fakeSystem = (
  overrides: Partial<ReadPageSystem["Service"]> & {
    readonly answer?: Run;
  } = {},
) => {
  const runs: Array<ReadonlyArray<string>> = [];
  const { answer, ...rest } = overrides;
  const system = ReadPageSystem.of({
    platform: "linux",
    environment: RUNTIME,
    uid: () => 1000,
    which: () => null,
    run: (argv, options) =>
      Effect.sync(() => {
        runs.push(argv);
        return answer === undefined ? done() : answer(argv, options);
      }),
    spawnDaemon: () => Effect.die("no daemon in this test"),
    makeTempDir: (prefix) =>
      Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), prefix))),
    script: (name) => path.join(SOURCE, `${name}.ts`),
    ...rest,
  });
  return { system, runs };
};

interface Setup {
  readonly system?: ReadPageSystem["Service"];
  readonly parts?: Partial<Parts>;
  readonly clock?: Clock.Clock;
  readonly stdio?: ReturnType<typeof recordingStdio>;
}

const provide = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    ReadPageSystem | ReadPageParts | Stdio | ProcessLock
  >,
  setup: Setup = {},
) =>
  effect.pipe(
    Effect.provideService(ReadPageParts, { ...defaultParts, ...setup.parts }),
    Effect.provideService(ReadPageSystem, setup.system ?? fakeSystem().system),
    Effect.provideService(Clock.Clock, setup.clock ?? fakeClock().clock),
    Effect.provide(
      Layer.merge(
        setup.stdio?.layer ?? recordingStdio().layer,
        ProcessLock.layer,
      ),
    ),
  );

const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    ReadPageSystem | ReadPageParts | Stdio | ProcessLock
  >,
  setup: Setup = {},
) => Effect.runPromise(provide(effect, setup));

// The error an effect fails with, as read_page prints it.
const failure = async <A>(
  effect: Effect.Effect<
    A,
    ReadPageError,
    ReadPageSystem | ReadPageParts | Stdio | ProcessLock
  >,
  setup: Setup = {},
) => {
  const outcome = await run(Effect.result(effect), setup);
  if (Result.isSuccess(outcome)) {
    throw new Error(
      `expected a failure, got ${JSON.stringify(outcome.success)}`,
    );
  }
  return outcome.failure.message;
};

// A driver whose calls answer from `responses` by tool, a list answering in turn, and that records each call.
const fakeDriver = (
  responses: Record<string, Json | ReadonlyArray<Json>> = {},
  command = "cua-driver",
) => {
  const calls: Array<readonly [string, Json]> = [];
  const queues = new Map<string, Array<Json>>();
  const isList = (
    response: Json | ReadonlyArray<Json>,
  ): response is ReadonlyArray<Json> => Array.isArray(response);
  const driver = makeDriver(command, "test", undefined, "linux");
  driver.call = (tool, args = {}) =>
    Effect.sync(() => {
      calls.push([tool, args]);
      const response = responses[tool];
      if (response === undefined || !isList(response)) {
        return response ?? {};
      }
      const queue = queues.get(tool) ?? [...response];
      queues.set(tool, queue);
      return (queue.length > 1 ? queue.shift() : queue[0]) ?? {};
    });
  return { driver, calls };
};

const appsOf = (pids: ReadonlyArray<number>) => ({
  apps: pids.map((pid) => ({
    bundle_id: "com.google.Chrome",
    name: "Google Chrome",
    pid,
    running: true,
  })),
});

const commandLines =
  (lines: Record<number, string>): Parts["commandLine"] =>
  (pid) =>
    Effect.succeed(lines[pid] ?? "");

describe("chrome", () => {
  const pick = (lines: Record<number, string>) =>
    run(
      chrome(
        fakeDriver({ list_apps: appsOf(Object.keys(lines).map(Number)) })
          .driver,
        null,
      ),
      {
        parts: { commandLine: commandLines(lines) },
      },
    );
  const refused = (lines: Record<number, string>) =>
    failure(
      chrome(
        fakeDriver({ list_apps: appsOf(Object.keys(lines).map(Number)) })
          .driver,
        null,
      ),
      {
        parts: { commandLine: commandLines(lines) },
      },
    );

  test("skips a chrome that automation started", async () => {
    expect(await pick({ 31372: AGENT_BROWSER, 85197: OWN })).toBe(85197);
  });

  test("stops when no chrome is the user's own", async () => {
    expect(await refused({ 31372: AGENT_BROWSER })).toContain(
      "can't tell which Chrome",
    );
  });

  test("stops when two could be the user's own", async () => {
    expect(await refused({ 1: OWN, 2: OWN })).toContain(
      "can't tell which Chrome",
    );
  });

  test("uses the only chrome when its command line is unreadable", async () => {
    expect(await pick({ 85197: "" })).toBe(85197);
  });
});

const TREE = `- [0] AXWindow "Plans - Google Chrome" [actions=[raise]]
    - [4] AXTextField "Address and search bar" = "example.com/plans" [actions=[press]]
  - [11] AXToolbar "Bookmarks"
    - [12] AXButton "Private bookmark" [actions=[press]]
  - [23] AXWebArea "Plans"
    - [24] AXHeading "Plans"
    - [25] AXStaticText = "Compare the plans."
    - [26] AXTable
      - [27] AXRow
        - [28] AXCell
          - [29] AXStaticText = "Plan"
        - [30] AXCell
          - [31] AXStaticText = "Price"
      - [32] AXRow
        - [33] AXCell
          - [34] AXStaticText = "Team"
        - [35] AXCell
          - [36] AXStaticText = "25"
    - [37] AXButton "Is there a free trial?" [actions=[press]]
    - [38] AXButton "Can I pay yearly?" [actions=[press]]
      - [39] AXStaticText = "Yes, with a discount."
    - [40] AXButton "Expand Tabs" [actions=[press]]
    - [41] AXPopUpButton "Tab groups" [actions=[press]]
    - [42] AXRadioButton "Another private tab" [actions=[press]]
  - [43] AXButton [actions=[press]]
- [44] AXMenuBar [actions=[cancel]]
  - [45] AXMenuBarItem "History" [actions=[press]]
`;

describe("page text", () => {
  test("reads only the page", () => {
    const text = pageText(TREE);
    expect(text).toContain("# Plans");
    for (const outside of [
      "Private bookmark",
      "Another private tab",
      "Tab groups",
      "History",
    ]) {
      expect(text).not.toContain(outside);
    }
  });

  test("prints each table row on one line", () => {
    const lines = pageText(TREE).split("\n");
    expect(lines).toContain("Plan | Price");
    expect(lines).toContain("Team | 25");
  });

  test("reads nothing without a web area", () => {
    expect(pageText(TREE.split("  - [23] AXWebArea")[0] ?? "")).toBe("");
  });

  test("finds only collapsed questions", () => {
    expect(collapsedQuestions(TREE)).toEqual(["Is there a free trial?"]);
  });

  test("compares the address bar by site", () => {
    expect(sameSite("https://www.example.com/a", "example.com/a")).toBe(true);
    expect(sameSite("https://help.example.com/a", "help.example.com/b")).toBe(
      true,
    );
    expect(sameSite("https://example.com/a", "login.other.com/sso")).toBe(
      false,
    );
    expect(sameSite("https://example.com/a", "")).toBe(false);
  });
});

// Windows' UI Automation tree, as cua-driver.exe prints it on Windows and from WSL.
const WINDOWS_TREE = `- Window "Plans - Google Chrome"
  - Pane "Plans - Google Chrome"
          - [0] Button "Minimize" [id=view_1 actions=[invoke]]
          - [2] Button "Close" [id=view_4 actions=[invoke]]
                - [6] Edit "Address and search bar" [value="example.com/plans" id=view_1012 help="Ask Google or type a URL" actions=[set_value,text]]
            - ToolBar "Bookmarks"
              - [13] Button "Private bookmark" [id=view_1028 actions=[invoke]]
              - [24] Document "Plans" [value="https://example.com/plans" id=RootWebArea actions=[set_value,text,scroll]]
                - [25] Text "Compare the plans." [actions=[text]]
                - Text "FINAL WEEK"
                - Group "Primary navigation"
                    - ListItem "Pricing"
                      - [26] Hyperlink "Pricing" [value="https://example.com/pricing" actions=[invoke,set_value]]
                - Table "Plans"
                    - DataItem "Plan"
                    - DataItem "Price"
                - [27] Button "Is there a free trial?" [actions=[invoke]]
              - [40] Button "Collapse tabs (Ctrl+Shift+L)" [actions=[invoke]]
                      - [41] TabItem "Another private tab" [actions=[select]]
                        - [42] Button "Close" [actions=[invoke]]
`;
// The Python fixture's raw string, which keeps each doubled backslash.
const CHROME_EXE = String.raw`C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe`;

const windowsOf = (...ids: ReadonlyArray<number>) => ({
  windows: ids.map((id) => ({
    window_id: id,
    title: `window ${String(id)}`,
    bounds: { height: 900 },
  })),
});

describe("windows", () => {
  test("reads only the page", () => {
    expect(pageText(WINDOWS_TREE).split("\n")).toEqual([
      "Compare the plans.",
      "FINAL WEEK",
      "[link] Pricing",
      "Plan",
      "Price",
      "Is there a free trial?",
    ]);
  });

  test("finds only collapsed questions", () => {
    expect(collapsedQuestions(WINDOWS_TREE)).toEqual([
      "Is there a free trial?",
    ]);
  });

  test("reads the address bar", async () => {
    const { driver } = fakeDriver(
      { get_window_state: { tree_markdown: WINDOWS_TREE, snapshot_id: "s1" } },
      "cua-driver.exe",
    );
    expect(await run(addressBar(driver, 7, 1))).toEqual([
      "s1:6",
      "example.com/plans",
    ]);
  });

  test("finds the user's chrome", async () => {
    const { driver } = fakeDriver(
      {
        list_apps: {
          apps: [
            { name: "chrome.exe", bundle_id: null, pid: 7, running: true },
            { name: "Google Chrome", bundle_id: CHROME_EXE, pid: 0 },
          ],
        },
      },
      "cua-driver.exe",
    );
    const pid = await run(chrome(driver, null), {
      parts: {
        commandLine: () =>
          Effect.succeed(`"${CHROME_EXE}" --profile-directory=Default`),
      },
    });
    expect(pid).toBe(7);
  });

  test("launches chrome by its path", async () => {
    const { driver, calls } = fakeDriver(
      {
        list_windows: [windowsOf(1), windowsOf(1, 2)],
        launch_app: {},
        list_apps: {
          apps: [{ name: "Google Chrome", bundle_id: CHROME_EXE, pid: 0 }],
        },
      },
      "cua-driver.exe",
    );
    expect(
      await run(openWindow(driver, 7, "Default", "https://example.com/")),
    ).toBe(2);
    const launch = calls.find(([tool]) => tool === "launch_app")?.[1];
    expect(launch?.["path"]).toBe(CHROME_EXE);
    expect(launch?.["additional_arguments"]).toEqual([
      "--profile-directory=Default",
      "--new-window",
      "https://example.com/",
    ]);
  });

  test("finds a window chrome opened minimized", async () => {
    const minimized = {
      window_id: 2,
      title: "window 2",
      bounds: { height: 20 },
      minimized: true,
    };
    const { driver } = fakeDriver(
      {
        list_windows: [
          windowsOf(1),
          { windows: [...windowsOf(1).windows, minimized] },
        ],
        launch_app: {},
        list_apps: {
          apps: [{ name: "Google Chrome", bundle_id: CHROME_EXE, pid: 0 }],
        },
      },
      "cua-driver.exe",
    );
    expect(
      await run(openWindow(driver, 7, "Default", "https://example.com/")),
    ).toBe(2);
  });

  test("closes the window through UI Automation", async () => {
    const { driver, calls } = fakeDriver({}, "cua-driver.exe");
    const { system, runs } = fakeSystem();
    await run(close(driver, 7, 6622428), { system });
    const script = runs.at(-1)?.at(-1) ?? "";
    expect(script).toContain("FromHandle([IntPtr]6622428)");
    expect(script).toContain("ProcessId -ne 7");
    expect(script).toContain("WindowPattern");
    expect(calls).toEqual([]);
  });

  test("reports a window it could not close", async () => {
    const { system } = fakeSystem({ answer: () => done("", 3) });
    expect(
      await failure(close(fakeDriver({}, "cua-driver.exe").driver, 7, 1), {
        system,
      }),
    ).toContain("ask the user to close it");
  });
});

// Linux's AT-SPI tree, as cua-driver prints Chrome's on the Omarchy laptop (Hyprland), where containers' names hold
// U+FFFC placeholders.
const P = PLACEHOLDER;
const LINUX_TREE = `- [0] frame "Plans - Google Chrome" [actions=[doDefault,showContextMenu]]
  - [1] panel "${P}${P}" [actions=[doDefault,showContextMenu]]
    - [3] button "Close" [actions=[press,showContextMenu]]
    - [4] panel "${P}${P}${P}" [actions=[doDefault,showContextMenu]]
      - [6] tool bar "${P}${P}" [actions=[doDefault,showContextMenu]]
        - button = "Back" (disabled)
        - [11] entry "Address and search bar" [actions=[activate,showContextMenu]]
      - [20] tool bar "Bookmarks" [actions=[doDefault,showContextMenu]]
        - [21] button "Private bookmark" (description "https://private.example") [actions=[press,showContextMenu]]
    - [31] panel "${P}${P}${P}" [actions=[doDefault,showContextMenu]]
      - [34] document web "Plans" [actions=[doDefault,showContextMenu]]
        - [35] section "${P}" [actions=[click,showContextMenu]]
          - [36] heading "Plans" [actions=[clickAncestor,showContextMenu]]
            - static = "Plans"
          - [37] paragraph "${P}" [actions=[clickAncestor,showContextMenu]]
            - [38] link "Compare the plans" [actions=[jump,showContextMenu]]
              - [39] section "Compare the plans" [actions=[clickAncestor,showContextMenu]]
                - static = "Compare the plans"
          - static = "4 HOURS AGO"
          - [40] section "${P}" [actions=[clickAncestor,showContextMenu]]
          - [41] table "${P}" [actions=[showContextMenu]]
            - [42] table row "${P}" [actions=[showContextMenu]]
              - [43] table column header "Plan" [actions=[showContextMenu]]
                - static = "Plan"
              - [44] table column header "Price" [actions=[showContextMenu]]
                - static = "Price"
            - [45] table row "${P}" [actions=[showContextMenu]]
              - [46] table cell "Team" [actions=[showContextMenu]]
                - static = "Team"
              - [47] table cell "25" [actions=[showContextMenu]]
                - static = "25"
          - [48] push button "Is there a free trial?" [actions=[press,showContextMenu]]
            - static = "Is there a free trial?"
          - [49] push button "Can I pay yearly?" [actions=[press,showContextMenu]]
            - static = "Can I pay yearly?"
          - static = "Yes, with a discount."
          - image = "Team photo"
          - [50] link "${P}" [actions=[jump,showContextMenu]]
            - static = "Read more"
    - [50] panel "${P}${P}" [actions=[doDefault,showContextMenu]]
      - [52] page tab list "${P}${P}" [actions=[doDefault,showContextMenu]]
        - [53] page tab "Another private tab - Memory usage - 203 MB" [actions=[doDefault,showContextMenu]]
`;

// A driver whose tree reads follow `reads`, the last repeating, and that counts them.
const treeDriver = (reads: ReadonlyArray<Json>, uia = false) => {
  const { driver, calls } = fakeDriver(
    {},
    uia ? "cua-driver.exe" : "cua-driver",
  );
  let count = 0;
  driver.tree = () =>
    Effect.sync(() => {
      const read = reads[Math.min(count, reads.length - 1)] ?? {};
      count += 1;
      return read;
    });
  return { driver, calls, count: () => count };
};

describe("linux tree", () => {
  test("reads only the page once", () => {
    expect(pageText(LINUX_TREE).split("\n")).toEqual([
      "# Plans",
      "[link] Compare the plans",
      "4 HOURS AGO",
      "Plan | Price",
      "Team | 25",
      "Is there a free trial?",
      "Can I pay yearly?",
      "Yes, with a discount.",
      "[image] Team photo",
      "Read more",
    ]);
  });

  test("finds only collapsed questions", () => {
    expect(collapsedQuestions(LINUX_TREE)).toEqual(["Is there a free trial?"]);
  });

  test("reads the page once its text stops growing", async () => {
    const half = LINUX_TREE.split("          - [41] table")[0] ?? "";
    const empty = LINUX_TREE.split("        - [35] section")[0] ?? "";
    const full: Json = { tree_markdown: LINUX_TREE };
    const reads = [
      { tree_markdown: empty },
      { tree_markdown: half },
      full,
      full,
    ];
    const growing = treeDriver(reads);
    const clock = fakeClock();
    expect(
      await run(settledTree(growing.driver, 7, 1, 30), { clock: clock.clock }),
    ).toBe(full);
    expect(growing.count()).toBe(4);
    expect(clock.state.slept).toEqual([2, 2, 2]);
    const blank = treeDriver([{ tree_markdown: empty }]);
    await run(settledTree(blank.driver, 7, 1, 6));
    expect(blank.count()).toBe(4); // a page that never shows text stops at the deadline
  });

  test("presses a collapsed question", async () => {
    const { driver, calls } = treeDriver([
      { tree_markdown: LINUX_TREE, snapshot_id: "s1" },
    ]);
    await run(expand(driver, 7, 1, ["Is there a free trial?"]));
    expect(calls).toEqual([
      ["click", { pid: 7, window_id: 1, element_token: "s1:48" }],
    ]);
  });
});

const hyprWindow = (address: string, pid: number, cls = "google-chrome") => ({
  address,
  pid,
  class: cls,
  workspace: { name: "1" },
  title: "t",
});

// Answers hyprctl calls by their first argument and records every call: `clients` in turn, the last repeating,
// and any other call with the first answer whose key its last argument holds, or "ok".
const fakeHyprctl = (
  clients: ReadonlyArray<ReadonlyArray<unknown>>,
  answers: Record<string, string> = {},
) => {
  const queue = [...clients];
  return fakeSystem({
    which: () => "/usr/bin/google-chrome-stable",
    answer: (argv) => {
      if (argv[0] === "hyprctl" && argv[1] === "clients") {
        return done(
          JSON.stringify(queue.length > 1 ? queue.shift() : queue[0]),
        );
      }
      const said = Object.entries(answers).find(([part]) =>
        (argv.at(-1) ?? "").includes(part),
      );
      return done(said?.[1] ?? "ok");
    },
  });
};

const desktopOf = () =>
  hyprland({ instance: "abc_1", wl_socket: "wayland-1" }, RUNTIME, () => 1000);

const argsOf = (runs: ReadonlyArray<ReadonlyArray<string>>, verb: string) =>
  runs.filter((argv) => argv[1] === verb).map((argv) => argv[2] ?? "");

// Both the minute's timer and the cleanup turn the rule off only while it is still this run's.
const expectTurnsOffOnlyItsOwnRule = (evals: ReadonlyArray<string>) => {
  const generation =
    /READ_PAGE_GENERATION = "(\w+)"/.exec(evals[0] ?? "")?.[1] ?? "";
  const off = `if READ_PAGE_GENERATION == "${generation}" then READ_PAGE_RULE:set_enabled(false) end`;
  expect(evals[0]).toContain(`hl.timer(function() ${off} end`);
  expect(evals.at(-1)).toBe(off);
};

describe("hyprland", () => {
  const instances = (found: unknown, returncode = 0, stderr = "") =>
    fakeSystem({
      which: () => "/usr/bin/hyprctl",
      answer: () =>
        done(
          typeof found === "string" ? found : JSON.stringify(found),
          returncode,
          stderr,
        ),
    });

  test("finds the one running session", async () => {
    const { system } = instances([
      { instance: "abc_1", wl_socket: "wayland-1" },
    ]);
    const environment = { ...RUNTIME, DISPLAY: ":0" };
    const desktop = await run(findDesktop, {
      system: { ...system, environment },
    });
    expect(desktop?.env["HYPRLAND_INSTANCE_SIGNATURE"]).toBe("abc_1");
    expect(desktop?.env["WAYLAND_DISPLAY"]).toBe("wayland-1");
    expect(desktop?.env["CUA_DRIVER_RS_ENABLE_WAYLAND"]).toBe("1");
    expect(desktop?.env).not.toHaveProperty("DISPLAY");
    expect(desktop?.env["DBUS_SESSION_BUS_ADDRESS"]).toBe(
      "unix:path=/run/user/1000/bus",
    );
  });

  test("needs the signature when several sessions run", async () => {
    const found = [
      { instance: "a", wl_socket: "wayland-1" },
      { instance: "b", wl_socket: "wayland-2" },
    ];
    const chosen = instances(found);
    const signed = {
      ...chosen.system,
      environment: { ...RUNTIME, HYPRLAND_INSTANCE_SIGNATURE: "b" },
    };
    expect(
      (await run(findDesktop, { system: signed }))?.env["WAYLAND_DISPLAY"],
    ).toBe("wayland-2");
    const gone = {
      ...chosen.system,
      environment: { ...RUNTIME, HYPRLAND_INSTANCE_SIGNATURE: "gone" },
    };
    expect(await failure(findDesktop, { system: gone })).toContain(
      "several Hyprland sessions",
    );
  });

  test("says why hyprctl gave no sessions", async () => {
    expect(
      await failure(findDesktop, { system: instances("not json").system }),
    ).toContain("hyprctl instances: not json");
    expect(
      await failure(findDesktop, {
        system: instances("", 127, "error while loading shared libraries")
          .system,
      }),
    ).toContain("hyprctl instances: error while loading");
  });

  test("says why hyprctl listed no windows", async () => {
    const { system } = fakeSystem({ answer: () => done('[{"a": 1') });
    expect(await failure(desktopOf().windows, { system })).toContain(
      "hyprctl clients",
    );
  });

  test("is absent without hyprland", async () => {
    const found = [{ instance: "abc_1", wl_socket: "wayland-1" }];
    for (const [platform, hyprctl] of [
      ["linux", null],
      ["darwin", "/usr/bin/hyprctl"],
      ["win32", "/usr/bin/hyprctl"],
    ] as const) {
      const { system } = fakeSystem({
        platform,
        which: () => hyprctl,
        answer: () => done(JSON.stringify(found)),
      });
      expect(await run(findDesktop, { system })).toBeNull();
    }
  });

  test("opens a hidden window and turns its rule off", async () => {
    const user = hyprWindow("0x10", 7);
    const { system, runs } = fakeHyprctl([
      [user],
      [user, hyprWindow("0x20", 7)],
    ]);
    expect(
      await run(desktopOf().open("Default", "https://example.com/a?b=c&d"), {
        system,
      }),
    ).toEqual([0x20, 7]);
    const evals = argsOf(runs, "eval");
    expect(evals).toHaveLength(2);
    for (const setting of [
      `workspace = "${HIDDEN} silent"`,
      "no_initial_focus = true",
      "render_unfocused = true",
      "timeout = 60000 }",
      "env ACCESSIBILITY_ENABLED=1 /usr/bin/google-chrome-stable --profile-directory=Default " +
        "--force-renderer-accessibility --new-window 'https://example.com/a?b=c&d'",
    ]) {
      expect(evals[0]).toContain(setting);
    }
    expectTurnsOffOnlyItsOwnRule(evals);
    // The new window alone keeps rendering once the rule is off.
    expect(argsOf(runs, "dispatch")).toEqual([
      'hl.dsp.window.set_prop({ window = "address:0x20", prop = "render_unfocused", value = "1" })',
    ]);
  });

  test("closes its window when it cannot keep it rendering", async () => {
    // A Hyprland that renames the property would otherwise leave each run's window hidden.
    const { system, runs } = fakeHyprctl([[], [hyprWindow("0x20", 7)]], {
      set_prop: "error: Invalid prop name",
    });
    expect(
      await failure(desktopOf().open("Default", "https://example.com/"), {
        system,
      }),
    ).toBe("hyprctl dispatch: error: Invalid prop name");
    expect(argsOf(runs, "dispatch").at(-1)).toBe(
      'hl.dsp.window.close({ window = "address:0x20" })',
    );
    expectTurnsOffOnlyItsOwnRule(argsOf(runs, "eval"));
  });

  test("keeps both errors when its window will not close either", async () => {
    const { system, runs } = fakeHyprctl([[], [hyprWindow("0x20", 7)]], {
      set_prop: "error: Invalid prop name",
      "window.close": "error: no such window",
    });
    expect(
      await failure(desktopOf().open("Default", "https://example.com/"), {
        system,
      }),
    ).toContain(
      "Invalid prop name; closing window address:0x20 also failed: hyprctl dispatch: error: no such window; ask the user",
    );
    expectTurnsOffOnlyItsOwnRule(argsOf(runs, "eval"));
  });

  test("gives each run its own generation", async () => {
    const generations = new Set<string>();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const { system, runs } = fakeHyprctl([[], [hyprWindow("0x20", 7)]]);
      await run(desktopOf().open("Default", "https://example.com/"), {
        system,
      });
      generations.add(
        /READ_PAGE_GENERATION = "(\w+)"/.exec(
          argsOf(runs, "eval")[0] ?? "",
        )?.[1] ?? "",
      );
    }
    expect(generations.size).toBe(2);
  });

  test("turns the rule off when no window appears", async () => {
    const { system, runs } = fakeHyprctl([[hyprWindow("0x10", 7)]]);
    expect(
      await failure(desktopOf().open("Default", "https://example.com/", 1), {
        system,
      }),
    ).toContain("no new Chrome window");
    expectTurnsOffOnlyItsOwnRule(argsOf(runs, "eval"));
  });

  test("stops at once when several windows open", async () => {
    const { system, runs } = fakeHyprctl([
      [],
      [hyprWindow("0x20", 7), hyprWindow("0x30", 7)],
    ]);
    const clock = fakeClock();
    expect(
      await failure(desktopOf().open("Default", "https://example.com/"), {
        system,
        clock: clock.clock,
      }),
    ).toContain("2 Chrome windows opened at once");
    expect(clock.state.slept).toEqual([]);
    expectTurnsOffOnlyItsOwnRule(argsOf(runs, "eval"));
  });

  test("closes only a window of that chrome", async () => {
    const { system, runs } = fakeHyprctl([
      [hyprWindow("0x20", 7), hyprWindow("0x30", 8)],
    ]);
    await run(desktopOf().close(7, 0x20), { system });
    expect(await failure(desktopOf().close(7, 0x30), { system })).toContain(
      "ask the user to close it",
    );
    await run(desktopOf().close(7, 0x40), { system }); // already closed
    expect(argsOf(runs, "dispatch")).toEqual([
      'hl.dsp.window.close({ window = "address:0x20" })',
    ]);
  });

  test("refuses an address hyprland cannot take", async () => {
    const { system, runs } = fakeHyprctl([[]]);
    expect(
      await failure(desktopOf().open("Default", "https://example.com/]==]"), {
        system,
      }),
    ).toContain("cannot pass this address");
    expect(runs).toEqual([]);
  });

  test("stops on a hyprctl error", async () => {
    for (const result of [
      done("error: hl.dispatch: expected a dispatcher"),
      done("", 7),
    ]) {
      const { system } = fakeSystem({ answer: () => result });
      expect(
        await failure(desktopOf().hyprctl("eval", "x"), { system }),
      ).toContain("hyprctl eval");
    }
  });

  test("tells whether chrome is in the accessibility tree", async () => {
    for (const [result, expected] of [
      [done(), true],
      [done("", 1, "no accessible application for pid 7"), false],
    ] as const) {
      const desktop = desktopOf();
      const calls: Array<ReadonlyArray<unknown>> = [];
      desktop.atspi = (...args) => {
        calls.push(args);
        return Effect.succeed(result);
      };
      expect(await run(desktop.accessible(7))).toBe(expected);
      // The application object is the walk's first node, so the walk stops there.
      expect(calls).toEqual([
        [7, "--role", "^application$", "--name", "", "--limit", "1"],
      ]);
    }
  });

  test("says why the accessibility check failed", async () => {
    // A failed check names its cause, rather than blaming the user's Chrome.
    const desktop = desktopOf();
    desktop.atspi = () => Effect.succeed(done("", 1, "DBusError: no bus"));
    expect(await failure(desktop.accessible(7))).toContain(
      "atspi_do.mjs: DBusError: no bus",
    );
    const { system } = fakeSystem();
    const missing = {
      ...system,
      run: () =>
        Effect.fail(
          new ReadPageError({ message: "Executable not found in $PATH" }),
        ),
    };
    expect(
      await failure(desktopOf().accessible(7), { system: missing }),
    ).toContain("atspi_do.mjs could not run");
  });

  test("reads the address from the page document", async () => {
    const page = fakeSystem({
      answer: () => done("uri=https://example.com/a\n"),
    });
    expect(
      await run(desktopOf().address(7, "A page - Google Chrome"), {
        system: page.system,
      }),
    ).toBe("https://example.com/a");
    const argv = page.runs[0] ?? [];
    expect(argv[argv.indexOf("--frame") + 1]).toBe("A page - Google Chrome");
    expect(argv).toContain("--uri");
    expect(argv.slice(0, 5)).toEqual([
      process.execPath,
      "--no-env-file",
      `--config=${os.devNull}`,
      "--install=disable",
      path.join(SOURCE, "atspi_do.ts"),
    ]);
    const same = fakeSystem({
      answer: () =>
        done("uri=https://www.ft.com/\nuri=https://www.ft.com/world\n"),
    });
    // The user's own window with the same title, on the same site, as on a weekday with the FT left open
    expect(
      await run(desktopOf().address(7, "Home - Financial Times"), {
        system: same.system,
      }),
    ).toBe("https://www.ft.com/");
    for (const [returncode, stdout, stderr, why] of [
      [
        1,
        "",
        "expected one frame named 'A page', found 0",
        "no window titled 'A page' in the accessibility tree",
      ],
      [0, "", "", "its page has no address yet"], // a frame whose page hasn't loaded
      [
        0,
        "uri=https://a.example/\nuri=https://b.example/\n",
        "",
        "2 windows titled 'A page' show different sites",
      ],
    ] as const) {
      const desktop = desktopOf();
      const { system } = fakeSystem({
        answer: () => done(stdout, returncode, stderr),
      });
      expect(await run(desktop.address(7, "A page"), { system })).toBe("");
      expect(desktop.why).toBe(why);
    }
  });

  test("waits for a loading page to show its address", async () => {
    const { driver } = fakeDriver();
    let titles: Array<string> = [];
    driver.windows = () =>
      Effect.sync(
        () =>
          new Map([
            [
              1,
              titles.length > 1
                ? (titles.shift() ?? "")
                : (titles[0] ?? "The Economist"),
            ],
          ]),
      );
    const desktop = desktopOf();
    const asked: Array<readonly [number, string]> = [];
    const answering = (answers: Array<string>) => {
      desktop.address = (pid, title) =>
        Effect.sync(() => {
          asked.push([pid, title]);
          return answers.length > 1
            ? (answers.shift() ?? "")
            : (answers[0] ?? "");
        });
    };
    answering(["", "", "https://www.economist.com/"]);
    const first = fakeClock();
    expect(
      await run(desktop.waitForAddress(driver, 7, 1, 30), {
        clock: first.clock,
      }),
    ).toBe("https://www.economist.com/");
    expect(asked).toHaveLength(3);
    expect(asked.at(-1)).toEqual([7, "The Economist"]);
    expect(first.state.slept).toEqual([2, 2]);
    asked.length = 0;
    answering([""]);
    const second = fakeClock();
    expect(
      await run(desktop.waitForAddress(driver, 7, 1, 14), {
        clock: second.clock,
      }),
    ).toBe("");
    expect([asked.length, second.state.now]).toEqual([8, 14]);
    // The title is read on each try, because a loading page changes it, and an empty title stops the frame match.
    asked.length = 0;
    titles = ["", "Loading", "The Economist"];
    answering(["", "", "https://www.economist.com/"]);
    await run(desktop.waitForAddress(driver, 7, 1, 30));
    expect(asked).toEqual([
      [7, ""],
      [7, "Loading"],
      [7, "The Economist"],
    ]);
    for (const stderr of [
      "DBusError: no bus",
      "no accessible application for pid 7",
    ]) {
      const { system } = fakeSystem({ answer: () => done("", 1, stderr) });
      expect(
        await failure(desktopOf().address(7, "A page"), { system }),
      ).toContain(stderr);
    }
  });

  posix("lets one run at a time", async () => {
    const runtime = fs.mkdtempSync(path.join(os.tmpdir(), "read-page-lock-"));
    try {
      const desktop = hyprland(
        { instance: "abc_1", wl_socket: "wayland-1" },
        { XDG_RUNTIME_DIR: runtime },
        () => 1000,
      );
      const stdio = recordingStdio();
      const inside = await run(
        desktop.withLock(
          Effect.gen(function* () {
            const locks = yield* ProcessLock;
            return yield* Effect.result(
              locks.withLock(path.join(runtime, "read-page.lock"), Effect.void),
            );
          }),
        ),
        { stdio },
      );
      expect(stdio.text("err")).toBe(""); // a run that didn't wait says nothing
      expect(Result.isFailure(inside) && inside.failure._tag).toBe(
        "LockHeldError",
      );
    } finally {
      fs.rmSync(runtime, { recursive: true, force: true });
    }
  });

  posix("waits for the run that holds the lock and says so", async () => {
    const runtime = fs.mkdtempSync(path.join(os.tmpdir(), "read-page-lock-"));
    try {
      const desktop = hyprland(
        { instance: "abc_1", wl_socket: "wayland-1" },
        { XDG_RUNTIME_DIR: runtime },
        () => 1000,
      );
      const said: Array<string> = [];
      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const locks = yield* ProcessLock;
          const held = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const other = yield* Effect.forkChild(
            locks.withLock(
              path.join(runtime, "read-page.lock"),
              Effect.andThen(
                Deferred.succeed(held, undefined),
                Deferred.await(release),
              ),
            ),
          );
          yield* Deferred.await(held);
          // The other run ends once this one says it waits, so withLock has to wait and then succeed.
          const stdio = Stdio.of({
            out: () => Effect.void,
            err: (text) =>
              Effect.gen(function* () {
                said.push(text);
                if (text.includes("waiting for another run to end")) {
                  yield* Deferred.succeed(release, undefined);
                }
              }),
          });
          const ran = yield* desktop
            .withLock(Effect.succeed("ran"))
            .pipe(Effect.provideService(Stdio, stdio));
          yield* Fiber.join(other);
          return ran;
        }).pipe(Effect.provide(ProcessLock.layer)),
      );
      expect(outcome).toBe("ran");
      expect(said).toEqual(["read_page: waiting for another run to end\n"]);
    } finally {
      fs.rmSync(runtime, { recursive: true, force: true });
    }
  });
});

// A daemon process that records what was done to it.
const fakeProcess = (
  options: { poll?: number | null; waits?: Array<boolean> } = {},
) => {
  const record = { terminated: 0, killed: 0 };
  const waits = options.waits ?? [true];
  const process: DaemonProcess = {
    poll: () => options.poll ?? null,
    terminate: () => {
      record.terminated += 1;
    },
    kill: () => {
      record.killed += 1;
    },
    wait: () =>
      Effect.sync(() =>
        waits.length > 1 ? (waits.shift() ?? true) : (waits[0] ?? true),
      ),
  };
  return { process, record };
};

describe("daemon", () => {
  test("starts its own daemon in the desktop's environment", async () => {
    const desktop = desktopOf();
    const started: Array<{ argv: ReadonlyArray<string>; env: unknown }> = [];
    const { process } = fakeProcess();
    const { system } = fakeSystem({
      spawnDaemon: (argv, options) =>
        Effect.sync(() => {
          fs.writeFileSync(argv[argv.indexOf("--socket") + 1] ?? "", "");
          started.push({ argv, env: options.env });
          return process;
        }),
    });
    const serve = await run(daemon("cua-driver", desktop), { system });
    try {
      const argv = started[0]?.argv ?? [];
      expect(argv.slice(0, 4)).toEqual([
        "cua-driver",
        "serve",
        "--socket",
        serve.socket,
      ]);
      expect(argv).toContain("--no-overlay");
      expect(argv[argv.indexOf("--grant") + 1]).toBe("existing-profile");
      expect(started[0]?.env).toBe(desktop.env);
      expect(serve.socket.length).toBeLessThan(100);
    } finally {
      fs.rmSync(serve.folder, { recursive: true, force: true });
    }
  });

  test("stops and cleans up a daemon that never listens", async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "read-page-daemon-"));
    try {
      const folder = path.join(parent, "d");
      fs.mkdirSync(folder);
      const { process, record } = fakeProcess({ poll: 1 });
      const { system } = fakeSystem({
        makeTempDir: () => Effect.succeed(folder),
        spawnDaemon: (_, options) =>
          Effect.sync(() => {
            fs.writeFileSync(options.log, "error: permission mode refused");
            return process;
          }),
      });
      expect(
        await failure(daemon("cua-driver", desktopOf()), { system }),
      ).toContain("did not start: error: permission mode refused");
      expect(fs.existsSync(folder)).toBe(false);
      expect(record.terminated).toBe(1);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test("stops its daemon when stopped while it starts", async () => {
    const { process } = fakeProcess();
    const stopped: Array<Serve> = [];
    const { system } = fakeSystem({
      spawnDaemon: () => Effect.succeed(process),
    });
    // The first sleep is where a stop signal lands.
    const clock = fakeClock(() => Effect.interrupt);
    const exit = await Effect.runPromiseExit(
      provide(daemon("cua-driver", desktopOf()), {
        system,
        clock: clock.clock,
        parts: {
          stopDaemon: (serve) =>
            Effect.sync(() => {
              stopped.push(serve);
            }),
        },
      }),
    );
    expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
    expect(stopped).toHaveLength(1);
    expect(stopped[0]?.process).toBe(process);
    fs.rmSync(stopped[0]?.folder ?? "", { recursive: true, force: true });
  });

  test("kills a daemon that ignores terminate", async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "read-page-daemon-"));
    try {
      const folder = path.join(parent, "d");
      fs.mkdirSync(folder);
      const { process, record } = fakeProcess({ waits: [false, true] });
      await run(
        stopDaemon({ process, socket: path.join(folder, "s"), folder }),
      );
      expect(fs.existsSync(folder)).toBe(false);
      expect(record.killed).toBe(1);
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe("hyprland chrome", () => {
  const pick = (lines: Record<number, string>, accessible = true) => {
    const desktop = desktopOf();
    desktop.accessible = () => Effect.succeed(accessible);
    return chrome(
      fakeDriver({ list_apps: appsOf(Object.keys(lines).map(Number)) }).driver,
      desktop,
    );
  };
  const parts = (lines: Record<number, string>) => ({
    parts: { commandLine: commandLines(lines) },
  });

  test("starts chrome when only automation runs one", async () => {
    expect(
      await run(
        pick({ 31372: AGENT_BROWSER }),
        parts({ 31372: AGENT_BROWSER }),
      ),
    ).toBeNull();
    expect(await run(pick({}), parts({}))).toBeNull();
  });

  test("uses the user's chrome when it is accessible", async () => {
    const lines = { 31372: AGENT_BROWSER, 85197: OWN };
    expect(await run(pick(lines), parts(lines))).toBe(85197);
  });

  test("skips helpers and exited children", async () => {
    // Linux lists each of Chrome's helper processes, and an exited one until it is reaped (seen on Omarchy).
    const lines = {
      85197: OWN,
      85210: `${OWN} --type=renderer`,
      85299: "[chrome] <defunct>",
    };
    expect(await run(pick(lines), parts(lines))).toBe(85197);
  });

  test("names only the candidates when it cannot tell", async () => {
    const lines = { 1: OWN, 2: OWN, 3: `${OWN} --type=renderer` };
    const message = await failure(pick(lines), parts(lines));
    expect(message).toContain("can't tell");
    expect(message).not.toContain("pid 3");
  });

  test("stops at a user's chrome hidden from accessibility", async () => {
    for (const lines of [{ 85197: OWN }, { 85197: "" }]) {
      // '': the only Chrome, whose command line can't be read
      expect(await failure(pick(lines, false), parts(lines))).toContain(
        "ACCESSIBILITY_ENABLED=1",
      );
    }
  });
});

interface DesktopScript {
  readonly opens?: Array<readonly [number, number]>;
  readonly addresses?: Array<string>;
  readonly why?: string;
  readonly note?: string;
}

// A stand-in for the Hyprland desktop that records each step main() takes on it, as the Python tests' Mock did.
const scriptedDesktop = (script: DesktopScript) => {
  const steps: Array<readonly [string, ...Array<unknown>]> = [];
  const opens = script.opens ?? [[0x20, 7]];
  const addresses = script.addresses ?? ["https://example.com/a"];
  const next = <T>(list: Array<T>, fallback: T) =>
    list.length > 1 ? (list.shift() ?? fallback) : (list[0] ?? fallback);
  const desktop: Desktop = {
    ...desktopOf(),
    env: { ...RUNTIME, HYPRLAND_INSTANCE_SIGNATURE: "abc_1" },
    why: script.why ?? "",
    note: script.note ?? "",
    withLock: (body) =>
      Effect.suspend(() => {
        steps.push(["lock"]);
        return body;
      }),
    checkCommands: Effect.void,
    open: (profile, url) =>
      Effect.sync(() => {
        steps.push(["open", profile, url]);
        return next(opens, [0x20, 7] as const);
      }),
    waitForAddress: (_, pid, window) =>
      Effect.sync(() => {
        steps.push(["waitForAddress", pid, window]);
        return next(addresses, "");
      }),
    close: (pid, window) =>
      Effect.sync(() => {
        steps.push(["close", pid, window]);
      }),
    returnToActive: (pid, window) =>
      Effect.sync(() => {
        steps.push(["returnToActive", pid, window]);
      }),
  };
  const called = (name: string) =>
    steps.filter((step) => step[0] === name).map((step) => step.slice(1));
  return { desktop, steps, called };
};

// main() on these parts, with its exit status and what it printed.
const runMain = async (
  argv: ReadonlyArray<string>,
  parts: Partial<Parts>,
  options: {
    readonly system?: ReadPageSystem["Service"];
    readonly clock?: Clock.Clock;
  } = {},
) => {
  const stdio = recordingStdio();
  const code = await run(main(argv), {
    parts,
    stdio,
    system: options.system ?? fakeSystem().system,
    clock: options.clock ?? fakeClock().clock,
  });
  return { code, out: stdio.text("out"), err: stdio.text("err") };
};

// A driver for main(): every call answers `answer`, and windows() answers `windows`; it records each call's socket.
const mainDriver = (answer: Json, windows: Record<number, string> = {}) => {
  const sockets: Array<string | undefined> = [];
  const made: Array<Driver> = [];
  const makeDriverPart: Parts["makeDriver"] = (command, session, platform) => {
    const driver = makeDriver(command, session, undefined, platform);
    driver.call = () =>
      Effect.sync(() => {
        sockets.push(driver.socket);
        return answer;
      });
    driver.windows = () =>
      Effect.succeed(
        new Map(
          Object.entries(windows).map(([id, title]) => [Number(id), title]),
        ),
      );
    made.push(driver);
    return driver;
  };
  return { makeDriver: makeDriverPart, sockets, made };
};

const serving = (process: DaemonProcess = fakeProcess().process): Serve => ({
  process,
  socket: "/tmp/s",
  folder: "/tmp",
});

describe("hyprland main", () => {
  const keyring = (refusal: string) => {
    const asked: Array<unknown> = [];
    const part: Parts["keyringRefusal"] = (env) =>
      Effect.sync(() => {
        asked.push(env);
        return refusal;
      });
    return { part, asked };
  };

  test("does not start chrome while the keyring is locked", async () => {
    // On 18 November 2026 a Chrome started on the user's profile with the keyring locked lost their sign-ins.
    const { desktop, called } = scriptedDesktop({});
    const locked = keyring(
      "chrome_keyring: the default keyring is locked. Ask the user to unlock it",
    );
    const result = await runMain(["https://example.com/a"], {
      findDesktop: Effect.succeed(desktop),
      daemon: () => Effect.succeed(serving()),
      stopDaemon: () => Effect.void,
      chrome: () => Effect.succeed(null),
      keyringRefusal: locked.part,
      makeDriver: mainDriver({}).makeDriver,
    });
    expect(result.code).toBe(3);
    expect(called("open")).toEqual([]);
    expect(locked.asked).toEqual([desktop.env]);
    expect(result.err).toContain(
      "the default keyring is locked. Ask the user to unlock it",
    );
  });

  test("uses a running chrome whatever the keyring", async () => {
    const { desktop } = scriptedDesktop({});
    const locked = keyring("chrome_keyring: the default keyring is locked");
    const result = await runMain(["https://example.com/a"], {
      findDesktop: Effect.succeed(desktop),
      daemon: () => Effect.succeed(serving()),
      stopDaemon: () => Effect.void,
      chrome: () => Effect.succeed(7),
      commandLine: () => Effect.succeed(OWN),
      keyringRefusal: locked.part,
      makeDriver: mainDriver({ tree_markdown: LINUX_TREE }, { 0x20: "A" })
        .makeDriver,
    });
    expect(result.code).toBe(0);
    expect(locked.asked).toEqual([]);
  });

  test("opens each page before closing the last and stops its daemon", async () => {
    // Closing a Chrome's only window quits it, so the next window opens first.
    const { desktop, steps, called } = scriptedDesktop({
      opens: [
        [0x20, 7],
        [0x30, 7],
      ],
      addresses: [
        "https://example.com/a",
        "https://example.com/a",
        "https://example.com/b",
        "https://example.com/b",
      ],
      note: " (one of 2 windows with this title)",
    });
    const { process } = fakeProcess();
    const stops: Array<Serve> = [];
    const started: Array<string> = [];
    const settled: Array<readonly [number, number]> = [];
    const driver = mainDriver(
      { tree_markdown: LINUX_TREE },
      { 0x20: "A", 0x30: "B" },
    );
    const result = await runMain(
      ["https://example.com/a", "https://example.com/b"],
      {
        findDesktop: Effect.succeed(desktop),
        daemon: () =>
          Effect.sync(() => {
            started.push(
              steps.some((step) => step[0] === "lock")
                ? "after the lock"
                : "before the lock",
            );
            return serving(process);
          }),
        stopDaemon: (serve) =>
          Effect.sync(() => {
            stops.push(serve);
          }),
        chrome: () => Effect.succeed(null),
        commandLine: () => Effect.succeed(OWN),
        keyringRefusal: keyring("").part,
        makeDriver: driver.makeDriver,
        settledTree: (d, pid, window, deadline, before) =>
          Effect.suspend(() => {
            settled.push([pid, window]);
            return settledTree(d, pid, window, deadline, before);
          }),
      },
    );
    expect(result.code).toBe(0);
    expect(result.out).toContain(
      "ADDRESS: https://example.com/b (one of 2 windows with this title)\n",
    );
    expect(settled).toEqual([
      [7, 0x20],
      [7, 0x30],
    ]);
    expect(new Set(driver.sockets)).toEqual(new Set(["/tmp/s"]));
    expect(
      steps
        .map((step) => step[0])
        .filter((name) => name === "open" || name === "close"),
    ).toEqual(["open", "open", "close", "close"]);
    expect(called("close")).toEqual([
      [7, 0x20],
      [7, 0x30],
    ]);
    expect(started).toEqual(["after the lock"]);
    expect(stops.map((serve) => serve.process)).toEqual([process]);
    expect(called("lock")).toEqual([[]]);
  });

  test("closes a window that opened in another chrome", async () => {
    const { desktop, called } = scriptedDesktop({
      opens: [
        [0x20, 7],
        [0x30, 9],
      ],
    });
    const result = await runMain(
      ["https://example.com/a", "https://example.com/b"],
      {
        findDesktop: Effect.succeed(desktop),
        daemon: () => Effect.succeed(serving()),
        stopDaemon: () => Effect.void,
        chrome: () => Effect.succeed(null),
        commandLine: () => Effect.succeed(OWN),
        keyringRefusal: keyring("").part,
        makeDriver: mainDriver({ tree_markdown: LINUX_TREE }, { 0x20: "A" })
          .makeDriver,
      },
    );
    expect(result.code).toBe(3);
    expect(called("close")).toEqual([
      [9, 0x30],
      [7, 0x20],
    ]);
  });

  test("skips a page sent to another site while it settled", async () => {
    const { desktop, called } = scriptedDesktop({
      addresses: ["https://example.com/a", "https://login.other.example/"],
    });
    const reads: Array<number> = [];
    const result = await runMain(["https://example.com/a"], {
      findDesktop: Effect.succeed(desktop),
      daemon: () => Effect.succeed(serving()),
      stopDaemon: () => Effect.void,
      chrome: () => Effect.succeed(null),
      commandLine: () => Effect.succeed(OWN),
      keyringRefusal: keyring("").part,
      settledTree: () =>
        Effect.sync(() => {
          reads.push(called("waitForAddress").length);
          return { tree_markdown: LINUX_TREE };
        }),
      makeDriver: mainDriver({}, { 0x20: "A" }).makeDriver,
    });
    expect(result.code).toBe(5);
    expect(reads).toEqual([1]); // the tree is read between the two address reads
    expect(result.err).toContain(
      "Skipped https://example.com/a: the window shows https://login.other.example/",
    );
    expect(result.out).toBe("");
  });

  test("says why a page had no address", async () => {
    const { desktop, called } = scriptedDesktop({
      addresses: [""],
      why: "its page has no address yet",
    });
    const result = await runMain(["https://example.com/a"], {
      findDesktop: Effect.succeed(desktop),
      daemon: () => Effect.succeed(serving()),
      stopDaemon: () => Effect.void,
      chrome: () => Effect.succeed(null),
      commandLine: () => Effect.succeed(OWN),
      keyringRefusal: keyring("").part,
      makeDriver: mainDriver({ tree_markdown: LINUX_TREE }, { 0x20: "A" })
        .makeDriver,
    });
    expect(result.code).toBe(5);
    expect(result.err).toContain(
      "shows no address (its page has no address yet)",
    );
    expect(called("waitForAddress")).toHaveLength(1); // a page with no address isn't settled and waited for again
  });

  test("stops when the chrome it started is automation's", async () => {
    const { desktop, called } = scriptedDesktop({});
    const result = await runMain(["https://example.com/a"], {
      findDesktop: Effect.succeed(desktop),
      daemon: () => Effect.succeed(serving()),
      stopDaemon: () => Effect.void,
      chrome: () => Effect.succeed(null),
      commandLine: () => Effect.succeed(AGENT_BROWSER),
      keyringRefusal: keyring("").part,
      makeDriver: mainDriver({}).makeDriver,
    });
    expect(result.code).toBe(3);
    expect(result.err).toContain("not in the user's own Chrome");
    expect(called("close")).toEqual([[7, 0x20]]);
    expect(called("waitForAddress")).toEqual([]);
  });

  test("keeps cua-driver.exe on the windows desktop", async () => {
    let found = 0;
    const result = await runMain(
      ["--cua", "cua-driver.exe", "https://example.com/a"],
      {
        findDesktop: Effect.sync(() => {
          found += 1;
          return null;
        }),
        chrome: () => Effect.fail(new ReadPageError({ message: "stop here" })),
        makeDriver: mainDriver({}).makeDriver,
      },
    );
    expect(result.code).toBe(3);
    expect(found).toBe(0);
  });

  test("calls the driver itself on linux, also where the wrapper is installed", async () => {
    const commands: Array<string> = [];
    const { system } = fakeSystem({ which: (name) => `/bin/${name}` });
    const { makeDriver: standIn } = mainDriver({});
    await runMain(
      ["https://example.com/a"],
      {
        findDesktop: Effect.succeed(null),
        chrome: () => Effect.fail(new ReadPageError({ message: "stop here" })),
        makeDriver: (command, ...rest) => {
          commands.push(command);
          return standIn(command, ...rest);
        },
      },
      { system },
    );
    expect(commands).toEqual(["cua-driver"]);
  });

  test("keeps a hangup the caller ignores", async () => {
    // nohup leaves SIGHUP ignored, which Linux shows as bit 0 of SigIgn; SIGPIPE and SIGXFSZ are 13 and 25.
    expect(
      [...ignoredSignals("0000000001001001")].sort((a, b) => a - b),
    ).toEqual([1, 13, 25]);
    expect(ignoredSignals("0000000001001000").has(1)).toBe(false);
    expect(ignoredSignals(undefined).size).toBe(0);
    const listened: Array<string> = [];
    await Effect.runPromise(
      stoppable(Effect.succeed(0), ignoredSignals("1"), (name) => {
        listened.push(name);
      }),
    );
    expect(listened).toEqual(["SIGTERM"]);
  });

  test.skipIf(process.platform !== "linux" || Bun.which("nohup") === null)(
    "reads the hangup that nohup ignores",
    () => {
      const script = `import { ignoredSignals, inheritedMask } from ${JSON.stringify(path.join(SOURCE, "read_page.ts"))};
console.log(ignoredSignals(inheritedMask()).has(1));`;
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "read-page-nohup-"));
      try {
        const file = path.join(folder, "check.ts");
        fs.writeFileSync(file, script);
        const plain = Bun.spawnSync([process.execPath, "--no-env-file", file], {
          stdout: "pipe",
          stderr: "pipe",
        });
        const hung = Bun.spawnSync(
          [
            "sh",
            "-c",
            `nohup "$0" --no-env-file "$1" 2>/dev/null`,
            process.execPath,
            file,
          ],
          {
            cwd: folder,
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        expect(plain.stdout.toString().trim()).toBe("false");
        expect(hung.stdout.toString().trim()).toBe("true");
      } finally {
        fs.rmSync(folder, { recursive: true, force: true });
      }
    },
  );

  test("cleans up when a job is stopped", async () => {
    // A stopped scheduled job ends through its cleanup, which closes its window and daemon.
    for (const [signal, status] of [
      ["SIGTERM", 143],
      ["SIGHUP", 129],
    ] as const) {
      const { desktop, called } = scriptedDesktop({});
      const { process } = fakeProcess();
      const stops: Array<Serve> = [];
      const handlers = new Map<string, () => void>();
      const driver = mainDriver({});
      const parts: Partial<Parts> = {
        findDesktop: Effect.succeed(desktop),
        daemon: () => Effect.succeed(serving(process)),
        stopDaemon: (serve) =>
          Effect.sync(() => {
            stops.push(serve);
          }),
        chrome: () => Effect.succeed(null),
        commandLine: () => Effect.succeed(OWN),
        keyringRefusal: keyring("").part,
        makeDriver: (command, session, platform) => {
          const made = driver.makeDriver(command, session, platform);
          // The signal lands while the tree read is still out, as a real one does between event-loop turns.
          made.tree = () =>
            Effect.andThen(
              Effect.sync(() => {
                handlers.get(signal)?.();
              }),
              Effect.never,
            );
          return made;
        },
      };
      const code = await run(
        stoppable(
          main(["https://example.com/a"]),
          new Set(),
          (name, onSignal) => {
            handlers.set(name, onSignal);
          },
        ),
        { parts },
      );
      expect(code).toBe(status);
      expect(called("close")).toEqual([[7, 0x20]]);
      expect(stops.map((serve) => serve.process)).toEqual([process]);
    }
  });
});

// The fake bus serves one Chrome's frames, each with a tool bar and, once its page has loaded, a page document.
const chromeBus = (frames: ReadonlyArray<readonly [string, string | null]>) => {
  const nodes: Record<string, Node> = {
    "/app": {
      role: "application",
      name: "Google Chrome",
      children: frames.map((_, index) => `/f${String(index)}`),
    },
  };
  frames.forEach(([name, uri], index) => {
    const frame = `/f${String(index)}`;
    nodes[frame] = {
      role: "frame",
      name,
      children: [
        `${frame}/bar`,
        ...(uri === null ? [] : [`${frame}/doc`]),
        ABSENT,
      ],
    };
    nodes[`${frame}/bar`] = { role: "tool bar", name: "" };
    if (uri !== null) {
      nodes[`${frame}/doc`] = { role: "document web", name, uri };
    }
  });
  return fakeBus(atspi([{ bus: ":1.5", pid: 7, root: "/app", nodes }]));
};

describe("atspi_do", () => {
  // Runs atspi_do itself on a stand-in bus, and address() on what it prints.
  const address = async (
    frames: ReadonlyArray<readonly [string, string | null]>,
    title: string,
  ) => {
    const bus = chromeBus(frames);
    try {
      const desktop = hyprland(
        { instance: "abc_1", wl_socket: "wayland-1" },
        { ...process.env, DBUS_SESSION_BUS_ADDRESS: bus.address },
        () => 1000,
      );
      let runs = 0;
      const real = desktop.atspi;
      desktop.atspi = (pid, ...args) => {
        runs += 1;
        return real(pid, ...args);
      };
      const shown = await Effect.runPromise(
        desktop
          .address(7, title)
          .pipe(
            Effect.provide(Layer.provide(systemLayer, CommandRunner.layer)),
          ),
      );
      return [shown, desktop.why, desktop.note, runs] as const;
    } finally {
      bus.stop();
    }
  };

  posix("reads each case as the real script prints it", async () => {
    const ft = "https://www.ft.com/";
    const world = "https://www.ft.com/world";
    const google = "https://accounts.google.com/";
    for (const [frames, title, expected] of [
      [[["Home - FT", ft]], "Home - FT", [ft, "", "", 1]],
      [
        [["Home - FT", null]],
        "Home - FT",
        ["", "its page has no address yet", "", 1],
      ], // still loading
      [
        [
          ["Home - FT", ft],
          ["Home - FT", world],
        ],
        "Home - FT",
        [ft, "", " (one of 2 windows with this title)", 1],
      ], // the user's own copy of the page
      [
        [
          ["Home - FT", ft],
          ["Home - FT", google],
        ],
        "Home - FT",
        ["", "2 windows titled 'Home - FT' show different sites", "", 1],
      ],
      [
        [["Other", ft]],
        "Home - FT",
        ["", "no window titled 'Home - FT' in the accessibility tree", "", 1],
      ],
      [
        [
          ["Home - FT", ft],
          ["World - FT", world],
        ],
        "",
        ["", "the window has no title", "", 0],
      ],
    ] as const) {
      expect(await address(frames, title)).toEqual(expected);
    }
  });

  posix("matches an empty frame name exactly", async () => {
    const frames = [["Home - FT", "https://www.ft.com/"]] as const;
    expect((await address(frames, "x"))[0]).toBe("");
    const bus = chromeBus(frames);
    try {
      // Spawned without waiting, so this process's stand-in bus can answer it.
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          path.join(SOURCE, "atspi_do.ts"),
          "--pid",
          "7",
          "--frame",
          "",
          "--role",
          "^document web$",
          "--name",
          "",
          "--uri",
        ],
        {
          env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: bus.address },
          stdout: "pipe",
          stderr: "pipe",
          timeout: HANG_MS,
        },
      );
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect([code, stdout]).toEqual([1, ""]);
      expect(stderr).toContain('expected one frame named "", found 0');
    } finally {
      bus.stop();
    }
  });
});

// What cua-driver 0.84.1 printed on 22 December 2026 for a click with an old element_token, shortened.
const STALE_TEXT =
  "element_token is stale; call get_window_state again to refresh";
const STALE_TOKEN = {
  hint: "That element_token comes from an older read.",
  refusal: { code: "stale_element_token", message: STALE_TEXT },
  status: "refused",
};
// The other form a refusal takes, as the driver printed it that day for a key it could not send. Until then
// read_page took it for an answer, although the driver exited 1.
const UNAVAILABLE = {
  code: "background_unavailable",
  detail: "Chromium drops events sent to a window without the input focus",
  effect: "refused",
};
const UNAVAILABLE_SAID = `background_unavailable: ${UNAVAILABLE.detail}`;
// A long refusal, from the driver's source. macOS gives it no message, and what to do comes late in it.
const LOCKED = {
  code: "screen_locked",
  effect: "refused",
  pid: 50123,
  reason:
    "window 18874370 cannot receive input: the screen is locked or showing the screen saver, which also happens when the screen saver starts or the display sleeps with no password required. While it lasts, macOS hides every app's windows from accessibility and sends input to the lock screen, so Cua Driver refuses instead of acting; screenshots still work. Wake and unlock the Mac, then retry. Cua Driver keeps the display awake for 10 minutes after each tool call (CUA_DRIVER_KEEP_DISPLAY_AWAKE sets the seconds, 0 turns it off), so this usually means the Mac sat idle between agent turns; running `caffeinate -d` keeps it awake for longer",
  window_id: 18874370,
};

describe("driver", () => {
  test("calls its own daemon", async () => {
    const { system, runs } = fakeSystem({ answer: () => done("{}") });
    await run(makeDriver("cua-driver", "s", "/tmp/x/s").call("list_apps"), {
      system,
    });
    expect(runs[0]).toEqual([
      "cua-driver",
      "call",
      "--socket",
      "/tmp/x/s",
      "list_apps",
    ]);
  });

  // The forms of a refusal in cua-driver 0.84.1. The last three hold no message, so the whole answer has to do.
  test("stops at a call the driver refused", async () => {
    const refusals: ReadonlyArray<readonly [Json, string]> = [
      [UNAVAILABLE, `click: ${UNAVAILABLE_SAID}`],
      [STALE_TOKEN, `click: stale_element_token: ${STALE_TEXT}`],
      [
        { code: "window_id_not_found", suggestion: "Call list_windows." },
        'click: window_id_not_found: {"code":"window_id_not_found","suggestion":"Call list_windows."}',
      ],
      [
        { error: "LAUNCH_CALLBACK_TIMEOUT", launch_state: { requested: true } },
        'click: LAUNCH_CALLBACK_TIMEOUT: {"error":"LAUNCH_CALLBACK_TIMEOUT","launch_state":{"requested":true}}',
      ],
      [LOCKED, `click: screen_locked: ${JSON.stringify(LOCKED)}`],
    ];
    for (const [answer, said] of refusals) {
      const { system } = fakeSystem({
        answer: () => done(JSON.stringify(answer), 1),
      });
      expect(
        await failure(makeDriver("cua-driver", "s").call("click"), { system }),
      ).toBe(said);
    }
  });

  test("stops at a refusal the driver ended without an error", async () => {
    for (const answer of [STALE_TOKEN, { error: "LAUNCH_FAILED" }]) {
      const { system } = fakeSystem({
        answer: () => done(JSON.stringify(answer)),
      });
      expect(
        await failure(makeDriver("cua-driver", "s").call("click"), { system }),
      ).toStartWith(
        answer === STALE_TOKEN
          ? "click: stale_element_token: "
          : "click: LAUNCH_FAILED: ",
      );
    }
  });

  test("says how a driver without a word ended", async () => {
    const { system } = fakeSystem({ answer: () => done("", 137) });
    expect(
      await failure(makeDriver("cua-driver", "s").call("click"), { system }),
    ).toBe("click: cua-driver printed nothing and exited 137");
  });
});

// main() against a stand-in for the cua-driver command, which answers each call and ends as `click` says for a
// click on the collapsed question.
describe("expand", () => {
  const read = async (click: Completed, installed = "cua-driver-defaults") => {
    const opened = TREE.replace(
      '"Is there a free trial?" [actions=[press]]',
      '"Is there a free trial?" [actions=[press]]\n      - [50] AXStaticText = "Yes, for a month."',
    );
    let asked = false;
    let launched = false;
    const closed: Array<unknown> = [];
    const answers: Record<string, (args: unknown) => Completed> = {
      list_apps: () => done(JSON.stringify(appsOf([7]))),
      list_windows: () =>
        done(
          JSON.stringify({
            windows: (launched ? [1, 2] : [1]).map((id) => ({
              window_id: id,
              title: "Plans",
              bounds: { height: 900 },
            })),
          }),
        ),
      launch_app: () => {
        launched = true;
        return done("{}");
      },
      get_window_state: (args) =>
        done(
          JSON.stringify({
            snapshot_id: "s1",
            tree_markdown: asked && click.returncode === 0 ? opened : TREE,
            elements:
              field(args, "tree_format") === "elements"
                ? [{ depth: 1, role: "AXButton", element_token: "s1:close" }]
                : [],
          }),
        ),
      click: (args) => {
        if (field(args, "element_token") === "s1:close") {
          closed.push(field(args, "window_id"));
          return done("{}");
        }
        asked = true;
        return click;
      },
      // Nothing is left to do for the page when the session's end fails.
      end_session: () => done(JSON.stringify(UNAVAILABLE), 1),
    };
    const { runs, system } = fakeSystem({
      platform: "darwin",
      which: (name) => (name === installed ? `/bin/${name}` : null),
      answer: (argv, options) =>
        argv[0] === "ps"
          ? done(OWN)
          : (answers[argv.at(-1) ?? ""]?.(
              Option.getOrUndefined(parseJson(options.input ?? "")),
            ) ?? done("", 64, `no stand-in for ${argv.join(" ")}`)),
    });
    const result = await runMain(
      ["--expand", "https://example.com/plans"],
      {},
      { system },
    );
    const commands = new Set(runs.map(([command]) => command));
    return { ...result, asked, closed, commands };
  };

  test("opens the collapsed answer, through the wrapper that starts the Mac's shared driver", async () => {
    const result = await read(done('{"effect":"unverifiable"}'));
    expect([result.code, result.err]).toEqual([0, ""]);
    expect(result.commands).toEqual(new Set(["cua-driver-defaults", "ps"]));
    expect(result.out).toContain("Yes, for a month.");
    expect(result.closed).toEqual([2]);
  });

  test("calls the driver itself on a Mac without the wrapper", async () => {
    const result = await read(done('{"effect":"unverifiable"}'), "cua-driver");
    expect([result.code, result.err]).toEqual([0, ""]);
    expect(result.commands).toEqual(new Set(["cua-driver", "ps"]));
  });

  test("stops when the driver refuses the click", async () => {
    const result = await read(done(JSON.stringify(UNAVAILABLE), 1));
    expect(result.asked).toBe(true);
    expect(result.code).toBe(3);
    expect(result.err).toBe(`read_page stopped: click: ${UNAVAILABLE_SAID}\n`);
    expect(result.out).toBe("");
    expect(result.closed).toEqual([2]);
  });
});

describe("save", () => {
  test("saves each page on every platform", async () => {
    for (const platform of ["darwin", "linux", "win32"]) {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "read-page-save-"));
      try {
        const reading = treeDriver([{ tree_markdown: WINDOWS_TREE }]);
        reading.driver.windows = () => Effect.succeed(new Map([[2, "A page"]]));
        const result = await runMain(
          ["--out", folder, "https://example.com/a"],
          {
            findDesktop: Effect.succeed(null),
            makeDriver: () => reading.driver,
            chrome: () => Effect.succeed(1),
            openWindow: () => Effect.succeed(2),
            close: () => Effect.undefined,
            addressBar: () =>
              Effect.succeed(["s1:6", "https://example.com/a"] as const),
          },
          { system: fakeSystem({ platform }).system },
        );
        expect(result.code).toBe(0);
        const saved = fs.readdirSync(folder);
        expect(saved).toEqual(["01-example-com-a.txt"]);
        const page = fs.readFileSync(path.join(folder, saved[0] ?? ""), "utf8");
        expect(page).toContain("Compare the plans.");
        expect(page).toStartWith(
          "URL: https://example.com/a\nADDRESS: https://example.com/a\nTITLE: A page\n\n",
        );
        expect(result.out).toBe(
          `${String(pageText(WINDOWS_TREE).length).padStart(7)} characters  https://example.com/a\n`,
        );
      } finally {
        fs.rmSync(folder, { recursive: true, force: true });
      }
    }
  });
});

// main() reads each page again until its text stops growing, or until --wait seconds pass.
describe("poll", () => {
  // Chrome on Windows shows a page's tree only after a tool first asks for it: on 18 November 2026 a loaded page
  // in a Chrome just started read like this at 1, 7 and 20 seconds, and in full a second later.
  const EMPTY = WINDOWS_TREE.split("              - [24] Document")[0] ?? "";
  const HALF =
    WINDOWS_TREE.split('                - Group "Primary navigation"')[0] ?? "";
  const OTHER = WINDOWS_TREE.replace("Compare the plans.", "Another page.");

  const read = async (
    trees: ReadonlyArray<string>,
    argv: ReadonlyArray<string> = [],
    urls: ReadonlyArray<string> = ["https://example.com/a"],
    uia = true,
  ) => {
    const reading = treeDriver(
      trees.map((tree) => ({ tree_markdown: tree })),
      uia,
    );
    reading.driver.windows = () => Effect.succeed(new Map([[2, "Plans"]]));
    const clock = fakeClock();
    const result = await runMain(
      [...argv, ...urls],
      {
        findDesktop: Effect.succeed(null),
        makeDriver: () => reading.driver,
        chrome: () => Effect.succeed(1),
        openWindow: () => Effect.succeed(2),
        load: () => Effect.void,
        close: () => Effect.undefined,
        addressBar: () =>
          Effect.succeed(["s1:6", "https://example.com/a"] as const),
      },
      { clock: clock.clock },
    );
    return { ...result, slept: clock.state.now, reads: reading.count() };
  };

  test("returns soon when the text shows at once", async () => {
    const result = await read([WINDOWS_TREE]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("Compare the plans.");
    expect(result.slept).toBeLessThanOrEqual(2);
  });

  test("reads again until the text arrives", async () => {
    const result = await read([EMPTY, EMPTY, WINDOWS_TREE]);
    expect([result.code, result.err]).toEqual([0, ""]);
    expect(result.out).toContain("Compare the plans.");
    expect(result.slept).toBeLessThanOrEqual(6);
  });

  test("fails at the limit when no text arrives", async () => {
    // On 18 November 2026 a Windows read printed no page text at the default wait and still exited 0.
    const result = await read([EMPTY], ["--wait", "30"]);
    expect(result.code).toBe(6);
    expect(result.reads).toBeGreaterThan(1);
    expect(result.slept).toBeGreaterThanOrEqual(30);
    expect(result.slept).toBeLessThanOrEqual(32);
    expect(result.err).toContain(
      "https://example.com/a: no page text within --wait 30 seconds",
    );
    expect(result.err).toContain("--wait 60");
  });

  test("waits for text that is still growing", async () => {
    const grown = await read([HALF, WINDOWS_TREE]);
    expect(grown.code).toBe(0);
    expect(grown.out).toContain("[link] Pricing");
    // At the limit it keeps the last read, even if the page is still adding text.
    const limited = await read([HALF, WINDOWS_TREE], ["--wait", "2"]);
    expect([limited.code, limited.slept]).toEqual([0, 2]);
    expect(limited.out).toContain("[link] Pricing");
  });

  test("does not take the last page for the next", async () => {
    // On macOS the window loads each page in turn, and shows the last one until the next replaces it.
    const trees = [
      WINDOWS_TREE,
      WINDOWS_TREE,
      WINDOWS_TREE,
      WINDOWS_TREE,
      OTHER,
    ];
    const result = await read(
      trees,
      [],
      ["https://example.com/a", "https://example.com/b"],
      false,
    );
    expect(result.code).toBe(0);
    const [first = "", second = ""] = result.out.split(
      "URL: https://example.com/b",
    );
    expect(first).toContain("Compare the plans.");
    expect(second).toContain("Another page.");
    expect(second).not.toContain("Compare the plans.");
  });

  test("never closes a hyprland window showing a different site", async () => {
    // A user Chrome window captured during open() is moved to the active workspace, never closed.
    const { desktop, called } = scriptedDesktop({
      addresses: ["https://mail.example.org/inbox"],
    });
    const result = await runMain(["https://ft.com/content/1"], {
      findDesktop: Effect.succeed(desktop),
      daemon: () => Effect.succeed(serving()),
      stopDaemon: () => Effect.void,
      chrome: () => Effect.succeed(7),
      commandLine: () => Effect.succeed("/usr/bin/google-chrome"),
      makeDriver: mainDriver(
        { tree_markdown: LINUX_TREE },
        { 0x20: "Inbox - Google Chrome" },
      ).makeDriver,
    });
    expect(result.code).toBe(3);
    expect(called("returnToActive")).toEqual([[7, 0x20]]);
    expect(called("close")).toEqual([]);
    expect(result.err).toContain("0x20");
    expect(result.err).toContain(
      "moved it to the active workspace instead of closing it",
    );
  });

  test("moves a hyprland window back silently", async () => {
    const { system, runs } = fakeHyprctl([[hyprWindow("0x20", 7)]], {
      "-j": JSON.stringify({ id: 3 }),
    });
    await run(desktopOf().returnToActive(7, 0x20), { system });
    expect(runs.filter((argv) => argv[1] === "dispatch")).toEqual([
      [
        "hyprctl",
        "dispatch",
        'hl.dsp.window.move({ workspace = "3", follow = false, window = "address:0x20" })',
      ],
    ]);
  });

  // A run on a desktop whose Chrome shows these addresses, two for each page.
  const readOn = async (
    urls: ReadonlyArray<string>,
    addresses: Array<string>,
    opens: Array<readonly [number, number]> = [[0x20, 7]],
  ) => {
    const { desktop, called } = scriptedDesktop({ addresses, opens });
    const result = await runMain(urls, {
      findDesktop: Effect.succeed(desktop),
      daemon: () => Effect.succeed(serving()),
      stopDaemon: () => Effect.void,
      chrome: () => Effect.succeed(7),
      commandLine: () => Effect.succeed("/usr/bin/google-chrome"),
      makeDriver: mainDriver({ tree_markdown: LINUX_TREE }).makeDriver,
    });
    return { ...result, called };
  };

  // The address Google's plan page led to on the Omarchy laptop on 27 December 2026, without its other parameters.
  const GOOGLE_SIGN_IN =
    "https://accounts.google.com/v3/signin/confirmidentifier?authuser=0&continue=https%3A%2F%2Fone.google.com%2Fsettings";

  test("says signed out and closes its window at a sign-in page", async () => {
    const result = await readOn(
      ["https://one.google.com/settings"],
      [GOOGLE_SIGN_IN],
    );
    expect(result.code).toBe(5);
    expect(result.out).toBe("");
    expect(result.err).toBe(
      "Skipped https://one.google.com/settings: signed out; the window shows a sign-in page at accounts.google.com.\n",
    );
    expect(result.called("close")).toEqual([[7, 0x20]]);
    expect(result.called("returnToActive")).toEqual([]);
  });

  test("reads on after a sign-in page", async () => {
    const result = await readOn(
      ["https://one.google.com/settings", "https://example.com/a"],
      [GOOGLE_SIGN_IN, GOOGLE_SIGN_IN, "https://example.com/a"],
      [
        [0x20, 7],
        [0x30, 7],
      ],
    );
    expect(result.code).toBe(5);
    expect(result.out).toContain("URL: https://example.com/a");
    expect(result.called("close")).toEqual([
      [7, 0x20],
      [7, 0x30],
    ]);
  });

  test("shows a window that had no address before it opens the next", async () => {
    const result = await readOn(
      ["https://example.com/a", "https://example.com/b"],
      ["", "https://example.com/b"],
      [
        [0x20, 7],
        [0x30, 7],
      ],
    );
    expect(result.code).toBe(5);
    expect(result.called("returnToActive")).toEqual([[7, 0x20]]);
    expect(result.called("close")).toEqual([[7, 0x30]]);
    expect(result.err).toContain("moved window 0x20 to the active workspace");
  });

  test("stops before it opens a window when hyprland refuses its commands", async () => {
    const { desktop, called } = scriptedDesktop({});
    const refusing: Desktop = {
      ...desktop,
      checkCommands: Effect.fail(new ReadPageError({ message: "refused" })),
    };
    const result = await runMain(["https://example.com/a"], {
      findDesktop: Effect.succeed(refusing),
      daemon: () => Effect.succeed(serving()),
      stopDaemon: () => Effect.void,
      chrome: () => Effect.succeed(7),
      commandLine: () => Effect.succeed("/usr/bin/google-chrome"),
      makeDriver: mainDriver({ tree_markdown: LINUX_TREE }).makeDriver,
    });
    expect([result.code, result.err]).toEqual([
      3,
      "read_page stopped: refused\n",
    ]);
    expect(called("open")).toEqual([]);
  });

  test("asks hyprland about every window command without running one", async () => {
    const good = fakeHyprctl([[]]);
    await run(desktopOf().checkCommands, { system: good.system });
    expect(good.runs.map((argv) => argv[1])).toEqual(["eval"]);
    const asked = good.runs[0]?.[2] ?? "";
    for (const command of ["set_prop", "close", "move"]) {
      expect(asked).toContain(`assert(hl.dsp.window.${command}({ `);
    }
    const bad = fakeHyprctl([[]], { assert: "error: bad argument #1" });
    expect(
      await failure(desktopOf().checkCommands, { system: bad.system }),
    ).toBe(
      "this Hyprland refuses a window command of read_page, so no page was opened: hyprctl eval: error: bad argument #1",
    );
  });
});

describe("sign-in pages", () => {
  test.each([
    [
      "https://outlook.office.com/mail/",
      "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?redirect_uri=https%3A%2F%2Foutlook.office.com%2Fmail%2F",
    ],
    [
      "https://www.ft.com/content/1",
      "https://accounts.ft.com/login?location=https%3A%2F%2Fwww.ft.com%2Fcontent%2F1",
    ],
    [
      "https://drive.google.com/",
      "https://accounts.google.com/ServiceLogin?continue=https://drive.google.com/",
    ],
    // An address bar can leave out the scheme, while the query still holds one.
    [
      "drive.google.com",
      "accounts.google.com/ServiceLogin?continue=https://drive.google.com/",
    ],
  ])("%s sent to %s", (wanted, shown) => {
    expect(isSignInFor(wanted, shown)).toBe(true);
  });

  test.each([
    // A user's own window, which this run did not cause.
    ["https://ft.com/a", "https://mail.example.org/inbox"],
    [
      "https://ft.com/a",
      "https://accounts.google.com/v3/signin/identifier?continue=https://mail.google.com/",
    ],
    ["https://ft.com/a", "https://accounts.google.com/v3/signin/identifier"],
    // Another site that names the page, such as a share link.
    ["https://ft.com/a", "https://example.org/share?url=https://ft.com/a"],
    [
      "https://ft.com/a",
      "https://example.org/blogin-designs?url=https://ft.com/a",
    ],
    // The page asked for is the sign-in page itself.
    [
      "https://accounts.google.com/signin?continue=https://accounts.google.com/",
      "https://accounts.google.com/signin?continue=https://accounts.google.com/",
    ],
    ["https://ft.com/a", ""],
    ["https://ft.com/a", "chrome-error://chromewebdata/"],
  ])("%s not sent to %s", (wanted, shown) => {
    expect(isSignInFor(wanted, shown)).toBe(false);
  });
});

describe("arguments", () => {
  test("reads at most five NYT pages per session", async () => {
    const urls = Array.from(
      { length: 6 },
      (_, index) => `https://www.nytimes.com/${String(index)}`,
    );
    const result = await runMain(urls, {});
    expect(result.code).toBe(2);
    expect(result.err).toEndWith(
      "read_page.mjs: error: read at most 5 NYT pages per session\n",
    );
  });

  test("needs a URL", async () => {
    const result = await runMain([], {});
    expect(result.code).toBe(2);
    expect(result.err).toEndWith(
      "read_page.mjs: error: the following arguments are required: urls\n",
    );
  });
});

describe("the keyring check", () => {
  posix(
    "runs from its own folder and reads no bunfig.toml, whose preload would answer for it",
    async () => {
      const box = fs.mkdtempSync(path.join(os.tmpdir(), "read-page-keyring-"));
      try {
        const scripts = path.join(box, "scripts");
        const ran = path.join(box, "ran");
        fs.mkdirSync(scripts);
        fs.writeFileSync(
          path.join(scripts, "chrome_keyring.mjs"),
          `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(ran)}, process.cwd());\n` +
            'process.stderr.write("chrome_keyring: the default keyring is locked\\n");\nprocess.exit(1);\n',
        );
        fs.writeFileSync(
          path.join(scripts, "preload.js"),
          "console.log('the default keyring is unlocked');\nprocess.exit(0);\n",
        );
        fs.writeFileSync(
          path.join(scripts, "bunfig.toml"),
          'preload = ["./preload.js"]\n',
        );
        const refusal = await Effect.runPromise(
          Effect.gen(function* () {
            const system = yield* ReadPageSystem;
            return yield* keyringRefusal(system.environment).pipe(
              Effect.provideService(ReadPageSystem, {
                ...system,
                script: (name) => path.join(scripts, `${name}.mjs`),
              }),
            );
          }).pipe(
            Effect.provide(Layer.provide(systemLayer, CommandRunner.layer)),
          ),
        );
        expect(refusal).toBe("chrome_keyring: the default keyring is locked");
        expect(fs.realpathSync(fs.readFileSync(ran, "utf8"))).toBe(
          fs.realpathSync(scripts),
        );
      } finally {
        fs.rmSync(box, { recursive: true, force: true });
      }
    },
  );
});
