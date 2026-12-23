import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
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
    main(argv, environment, platform).pipe(Effect.provide(stdio.layer)),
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

test("a count that is no number exits 2 with argparse's lines", async () => {
  const done = await selftest(["--cycles", "two"], {});
  expect(done.status).toBe(2);
  expect(done.err).toEndWith(
    "attach_selftest.mjs: error: argument --cycles: invalid int value: 'two'\n",
  );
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

// Stand-ins for systemd-run, systemctl, mise, agent-browser and the session script: the "Chrome" is a sleep that
// writes the profile's SingletonLock and DevToolsActivePort, and the second attach fails.
linux(
  "it attaches and closes each cycle, counts the attaches that worked and cleans up",
  async () => {
    const bin = path.join(root, "bin");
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
      JSON.stringify({ executablePath: "/opt/chrome/chrome" }),
      0o644,
    );
    const scripts = path.join(root, "scripts");
    write(
      path.join(scripts, "ab_session.ts"),
      `const [op, ...rest] = process.argv.slice(2);
require("node:fs").appendFileSync(${JSON.stringify(path.join(root, "calls"))}, [op, ...rest, process.env.HOME].join(" ") + "\\n");
if (op === "attach" && rest.at(-1)?.endsWith("-2")) { console.log("Chrome refused"); process.exit(3); }
`,
      0o644,
    );
    // Off after each single attach but the third, and on while the second of two sessions is still open.
    write(
      path.join(scripts, "remote_debugging.ts"),
      `const fs = require("node:fs"); const calls = ${JSON.stringify(path.join(root, "calls"))};
const last = fs.readFileSync(calls, "utf8").trim().split("\\n").at(-1);
if (last.includes("-3 ")) { console.log("still on"); process.exit(1); }
process.exit(last.includes("-first ") ? 3 : 0);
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
    const done = await selftest(["--cycles", "3", "--scripts", scripts], {
      HOME: root,
      PATH: `${bin}:/usr/bin:/bin`,
      DISPLAY: ":5",
      XDG_RUNTIME_DIR: runtime,
    });
    expect(done).toEqual({
      status: 1,
      out:
        "attach 1: ok, remote debugging off\nChrome refused\n\nattach 2: FAILED (3)\n" +
        "still on\n\nattach 3: FAILED, remote debugging not off (1)\n" +
        "two sessions: ok, on until the second closed, then off\n1 of 3 attached and switched off\n",
      err: "",
    });
    const home = path.join(root, ".local/state", tag);
    expect(
      fs
        .readFileSync(path.join(root, "calls"), "utf8")
        .replaceAll(/--approve=\d+/g, "--approve=PID"),
    ).toBe(
      [
        ...["1", "2", "3"].flatMap((cycle) => [
          ["attach", cycle],
          ["close", cycle],
        ]),
        ["attach", "first"],
        ["attach", "second"],
        ["close", "first"],
        ["close", "second"],
      ]
        .map(
          ([op, name]) =>
            `${op ?? ""} ${op === "attach" ? "--approve=PID " : ""}${tag}-${name ?? ""} ${home}\n`,
        )
        .join(""),
    );
    expect(
      JSON.parse(fs.readFileSync(path.join(root, "local-state"), "utf8")),
    ).toEqual({ devtools: { remote_debugging: { "user-enabled": true } } });
    expect(fs.readFileSync(path.join(root, "chrome-args"), "utf8")).toBe(
      `--user --unit=${tag} --collect --quiet --setenv=HOME=${home} --setenv=XDG_CONFIG_HOME=${home}/.config ` +
        `--setenv=XDG_CACHE_HOME=${home}/.cache /usr/bin/env -u WAYLAND_DISPLAY DISPLAY=:5 ACCESSIBILITY_ENABLED=1 ` +
        "/opt/chrome/chrome --force-renderer-accessibility --password-store=basic --no-first-run " +
        "--no-default-browser-check about:blank\n",
    );
    expect(fs.readFileSync(path.join(root, "stopped"), "utf8")).toBe(
      `--user stop ${tag}\n`.repeat(4),
    );
    expect(fs.existsSync(home)).toBe(false);
    expect(fs.readdirSync(path.join(runtime, "agent-browser"))).toEqual([]);
  },
  30_000,
);
