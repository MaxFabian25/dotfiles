import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Effect, Layer } from "effect";
import { recordingStdio } from "../src/lib/cli.ts";
import { main } from "../src/browser-and-computer-use/scripts/attach_selftest.ts";

const linux = process.platform === "linux" ? test : test.skip;

let root = "";
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "selftest-")));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const write = (file: string, body: string, mode = 0o755) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  fs.chmodSync(file, mode);
};

const selftest = (
  argv: ReadonlyArray<string>,
  environment: Record<string, string | undefined>,
  platform: NodeJS.Platform = "linux",
) => {
  const stdio = recordingStdio();
  return Effect.runPromise(
    main(argv, environment, root, platform).pipe(
      Effect.provide(Layer.merge(stdio.layer, BunFileSystem.layer)),
    ),
  ).then((status) => ({
    status,
    out: stdio.text("out"),
    err: stdio.text("err"),
  }));
};

test("it runs on Linux only", async () => {
  expect(await selftest([], {}, "darwin")).toEqual({
    status: 1,
    out: "",
    err: "attach_selftest: Linux only, because the approval goes through AT-SPI\n",
  });
});

test("a count that is no number and an argument it has no use for exit 2 with the usage", async () => {
  for (const [argv, message] of [
    [["--cycles", "two"], 'argument --cycles: invalid int value: "two"'],
    [["3"], "unrecognized arguments: 3"],
  ] as const) {
    const done = await selftest(argv, {});
    expect(done.status).toBe(2);
    expect(done.err).toEndWith(`attach_selftest.mjs: error: ${message}\n`);
  }
});

linux(
  "an agent-browser configuration that names no path stops before Chrome starts",
  async () => {
    write(
      path.join(root, ".agent-browser/config.json"),
      '{"executablePath":7}',
      0o644,
    );
    expect(await selftest([], { HOME: root, PATH: root })).toEqual({
      status: 1,
      out: "",
      err: "attach_selftest: no installed Google Chrome found\n",
    });
  },
);

test("--wayland without a Wayland display stops before it starts Chrome", async () => {
  expect(await selftest(["--wayland"], { HOME: root })).toEqual({
    status: 1,
    out: "",
    err: "attach_selftest: --wayland needs WAYLAND_DISPLAY, such as wayland-1\n",
  });
  expect(fs.readdirSync(root)).toEqual([]);
});

linux("with no Chrome installed it says so", async () => {
  expect(
    await selftest([], { HOME: root, PATH: path.join(root, "empty") }),
  ).toEqual({
    status: 1,
    out: "",
    err: "attach_selftest: no installed Google Chrome found\n",
  });
});

linux(
  "a state folder that can't be made ends the test with one sentence",
  async () => {
    const bin = path.join(root, "bin");
    write(path.join(bin, "google-chrome"), "#!/bin/sh\n");
    write(path.join(bin, "agent-browser"), "#!/bin/sh\n");
    write(path.join(root, ".local"), "a file", 0o644);
    const done = await selftest([], { HOME: root, PATH: bin });
    expect([done.status, done.out]).toEqual([1, ""]);
    expect(done.err).toStartWith("attach_selftest: ENOTDIR: not a directory, ");
    expect(done.err).toContain(path.join(root, ".local/state"));
    expect(done.err.split("\n")).toHaveLength(2);
  },
);

// Stand-ins for systemd-run, systemctl, mise, agent-browser and the session script: the "Chrome" is a sleep that
// writes the profile's SingletonLock and DevToolsActivePort, and the second attach fails.
linux.each([
  {
    display: "X11",
    option: [],
    started: "-u WAYLAND_DISPLAY DISPLAY=:5",
    flag: "",
    named: "/opt/chrome/chrome",
    chrome: () => "/opt/chrome/chrome",
  },
  {
    display: "Wayland",
    option: ["--wayland"],
    started: "-u DISPLAY WAYLAND_DISPLAY=wayland-5",
    flag: "--ozone-platform=wayland ",
    // Where agents use Ardia, the scripts under test still attach to the user's Chrome.
    named: "/home/someone/.local/bin/ardia-agent",
    chrome: (bin: string) => path.join(bin, "google-chrome"),
  },
])(
  "on $display it attaches and closes each cycle, counts the attaches that worked and cleans up",
  async ({ option, started, flag, named, chrome }) => {
    const bin = path.join(root, "bin");
    write(path.join(bin, "google-chrome"), "#!/bin/sh\n");
    write(
      path.join(bin, "systemd-run"),
      `#!/bin/sh
for arg; do case "$arg" in --setenv=HOME=*) home="\${arg#--setenv=HOME=}";; esac; done
echo "$*" > '${root}/chrome-args'
sleep 60 >/dev/null 2>&1 & echo $! > '${root}/chrome-pid'
ln -sfn "host-$!" "$home/.config/google-chrome/SingletonLock"
echo 9222 > "$home/.config/google-chrome/DevToolsActivePort"
cp "$home/.config/google-chrome/Local State" '${root}/local-state'
`,
    );
    write(
      path.join(bin, "systemctl"),
      `#!/bin/sh\necho "$*" >> '${root}/stopped'\nkill "$(cat '${root}/chrome-pid')"\n`,
    );
    write(path.join(bin, "mise"), `#!/bin/sh\necho '${bin}/agent-browser'\n`);
    write(path.join(bin, "agent-browser"), "#!/bin/sh\n");
    write(
      path.join(root, ".agent-browser/config.json"),
      JSON.stringify({ executablePath: named }),
      0o644,
    );
    const scripts = path.join(root, "scripts");
    write(
      path.join(scripts, "ab_session.ts"),
      `const [op, ...rest] = process.argv.slice(2);
require("node:fs").appendFileSync(${JSON.stringify(path.join(root, "calls"))}, [op, ...rest, process.env.HOME].join(" ") + "\\n");
if (op === "attach" && rest.at(-1)?.endsWith("-2")) { console.log("Chrome refused"); process.exit(3); }
if (rest[0]?.startsWith("--direct=")) process.exit(6);
`,
      0o644,
    );
    write(path.join(scripts, "atspi_do.ts"), "", 0o644);
    // Off after each single attach but the third, and on while the second of two sessions is still open.
    write(
      path.join(scripts, "remote_debugging.ts"),
      `const fs = require("node:fs"); const calls = ${JSON.stringify(path.join(root, "calls"))};
const lines = fs.readFileSync(calls, "utf8").trim().split("\\n");
if (lines.at(-1).includes("-3 ")) { console.log("still on"); process.exit(1); }
const closed = (name) => lines.filter((line) => line.startsWith("close ") && line.includes(name)).length;
process.exit(closed("-first ") > closed("-second ") ? 3 : 0);
`,
      0o644,
    );
    const runtime = path.join(root, "run");
    fs.mkdirSync(path.join(runtime, "agent-browser"), { recursive: true });
    const tag = `attach-selftest-${String(process.pid)}`;
    fs.writeFileSync(
      path.join(runtime, "agent-browser", `${tag}-1.target`),
      "",
    );
    const done = await selftest(
      ["--cycles", "3", "--scripts", scripts, ...option],
      {
        HOME: root,
        PATH: `${bin}:/usr/bin:/bin`,
        DISPLAY: ":5",
        WAYLAND_DISPLAY: "wayland-5",
        XDG_RUNTIME_DIR: runtime,
      },
    );
    expect(done).toEqual({
      status: 1,
      out:
        "attach 1: ok, remote debugging off\nChrome refused\n\nattach 2: FAILED (3)\n" +
        "still on\n\nattach 3: FAILED, remote debugging not off (1)\n" +
        "two sessions: ok, on until the second closed, then off\ntwo closes at once: ok, off\n" +
        "a Cancel, first try: ok, the attach exits 6\n1 of 3 attached and switched off\n",
      err: "",
    });
    const home = path.join(root, ".local/state", tag);
    const calls = fs
      .readFileSync(path.join(root, "calls"), "utf8")
      .replaceAll(/--approve=\d+/g, "--approve=PID")
      .trimEnd()
      .split("\n");
    expect(calls.pop()).toBe(
      `attach --direct=${home}/.config/google-chrome ${tag}-first ${home}`,
    );
    calls.push(...calls.splice(-2).sort()); // the two closes at once, in either order
    expect(calls).toEqual(
      [
        ...["1", "2", "3"].flatMap((cycle) => [
          ["attach", cycle],
          ["close", cycle],
        ]),
        ...["in order", "together"].flatMap(() => [
          ["attach", "first"],
          ["attach", "second"],
          ["close", "first"],
          ["close", "second"],
        ]),
      ].map(
        ([op, name]) =>
          `${op ?? ""} ${op === "attach" ? "--approve=PID " : ""}${tag}-${name ?? ""} ${home}`,
      ),
    );
    expect(
      JSON.parse(fs.readFileSync(path.join(root, "local-state"), "utf8")),
    ).toEqual({ devtools: { remote_debugging: { "user-enabled": true } } });
    expect(fs.readFileSync(path.join(root, "chrome-args"), "utf8")).toBe(
      `--user --unit=${tag} --collect --quiet --setenv=HOME=${home} --setenv=XDG_CONFIG_HOME=${home}/.config ` +
        `--setenv=XDG_CACHE_HOME=${home}/.cache /usr/bin/env ${started} ACCESSIBILITY_ENABLED=1 ` +
        `${chrome(bin)} --force-renderer-accessibility --password-store=basic --no-first-run ` +
        `--no-default-browser-check ${flag}about:blank\n`,
    );
    expect(fs.readFileSync(path.join(root, "stopped"), "utf8")).toBe(
      `--user stop ${tag}\n`.repeat(7),
    );
    expect(fs.existsSync(home)).toBe(false);
    expect(fs.readdirSync(path.join(runtime, "agent-browser"))).toEqual([]);
  },
  30_000,
);
