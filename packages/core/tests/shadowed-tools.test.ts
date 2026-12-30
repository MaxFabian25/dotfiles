import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { makeTempDir, removeTempDir } from "@dotfiles/platform/testing";
import { Effect } from "effect";
import { findShadowed } from "../src/shadowed-tools.ts";
import type { ShadowCheckOptions } from "../src/shadowed-tools.ts";
import {
  Pair,
  listener,
  readPullRun,
  runIdOf,
  runPull,
} from "./pull-fixtures.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

/** A home whose ~/.profile sets PATH, with a stand-in mise that chose the folders given. */
class Device {
  readonly home: string;
  constructor(home?: string) {
    if (home === undefined) {
      const root = makeTempDir("shadowed-");
      cleanups.push(() => removeTempDir(root));
      this.home = fs.realpathSync(root);
    } else {
      this.home = home;
    }
    this.write(".config/mise/config.toml", "[tools]\n");
    this.script(
      "bin/mise",
      'case "$(basename "$0")" in mise) echo "$MISE_AUTO_INSTALL" > "$HOME/auto-install"; cat "$HOME/mise-env.json";; *) echo "shim 1.0.0";; esac',
    );
  }
  at(file: string): string {
    return path.join(this.home, file);
  }
  write(file: string, content: string): string {
    fs.mkdirSync(path.dirname(this.at(file)), { recursive: true });
    fs.writeFileSync(this.at(file), content);
    return this.at(file);
  }
  script(file: string, body: string): string {
    const target = this.write(file, `#!/bin/sh\n${body}\n`);
    fs.chmodSync(target, 0o755);
    return target;
  }
  link(file: string, target: string): string {
    fs.mkdirSync(path.dirname(this.at(file)), { recursive: true });
    fs.symlinkSync(target, this.at(file));
    return this.at(file);
  }
  chose(folders: ReadonlyArray<string>, env: Record<string, string> = {}) {
    const searchPath = [...folders.map((name) => this.at(name)), "/usr/bin"];
    this.write(
      "mise-env.json",
      JSON.stringify({ ...env, PATH: searchPath.join(":") }),
    );
  }
  files(): ReadonlySet<string> {
    return new Set(
      fs.readdirSync(this.home, { encoding: "utf8", recursive: true }),
    );
  }
  /** The folders that a login shell searches before the system's. */
  login(folders: ReadonlyArray<string>, extra = "") {
    const own = [...folders, "bin"].map((name) => this.at(name)).join(":");
    this.write(
      ".profile",
      `PATH='${own}:/usr/bin:/bin'; export PATH\n${extra}\n`,
    );
  }
  find(options: Partial<ShadowCheckOptions> = {}) {
    return Effect.runPromise(
      findShadowed({
        home: this.home,
        platform: "linux",
        env: { PATH: "/usr/bin:/bin" },
        loginShell: "/bin/sh",
        ...options,
      }),
    );
  }
}

const NONE = { programs: [], settings: [], unchecked: [] };
const UV = "installs/uv/0.14.0";

/** uv 0.14.0 is chosen, and ~/old holds 0.13.6. */
function olderUv(device = new Device()): Device {
  for (const name of ["demo-uv", "demo-uvx"]) {
    device.script(`${UV}/${name}`, `echo "${name} 0.14.0 (abc 2026-12-01)"`);
    device.script(`old/${name}`, `echo "${name} 0.13.6"`);
  }
  device.chose([UV]);
  return device;
}

describe.skipIf(process.platform === "win32")("programs", () => {
  test("an older copy that a login shell finds first is named once per tool, with both versions and paths", async () => {
    const device = olderUv();
    device.login(["old", UV]);
    const before = device.files();
    expect(await device.find()).toEqual({
      ...NONE,
      programs: [
        `a new login shell runs demo-uv 0.13.6 from ${device.at("old/demo-uv")}, but the chosen version is 0.14.0 at ${device.at(`${UV}/demo-uv`)}. The same goes for demo-uvx`,
      ],
    });
    expect(fs.readFileSync(device.at("auto-install"), "utf8")).toBe("false\n");
    fs.rmSync(device.at("auto-install"));
    expect(device.files()).toEqual(before);
  });

  test("the chosen folder, mise's shim and another copy of the same version raise nothing", async () => {
    const device = olderUv();
    device.login([UV, "old"]);
    expect(await device.find()).toEqual(NONE);
    for (const name of ["demo-uv", "demo-uvx"]) {
      device.link(`shims/${name}`, device.at("bin/mise"));
      device.script(`copy/${name}`, `echo "${name} 0.14.0"`);
    }
    device.login(["shims", "old"]);
    expect(await device.find()).toEqual(NONE);
    device.login(["copy", "old"]);
    expect(await device.find()).toEqual(NONE);
  });

  test("of two tools that offer a program, mise's first one is the chosen one, behind a shim too", async () => {
    const device = new Device();
    // As `npm install --global pnpm` leaves it: a second pnpm in Node's folder.
    const [pnpm, node] = ["installs/pnpm/12.30.1", "installs/node/26.15.1"];
    device.script(`${pnpm}/demo-pnpm`, "echo 12.30.1");
    device.script(`${node}/demo-pnpm`, "echo 12.29.0");
    device.chose([pnpm, node]);
    device.login([pnpm, node]);
    expect(await device.find()).toEqual(NONE);
    device.login([node, pnpm]);
    expect((await device.find()).programs).toEqual([
      `a new login shell runs demo-pnpm 12.29.0 from ${device.at(`${node}/demo-pnpm`)}, but the chosen version is 12.30.1 at ${device.at(`${pnpm}/demo-pnpm`)}`,
    ]);
    device.link("shims/demo-pnpm", device.at("bin/mise"));
    device.login(["shims"]);
    expect((await device.find()).programs).toEqual([
      expect.stringContaining(
        "is 12.30.1 at " +
          `${device.at(`${pnpm}/demo-pnpm`)} (mise's shim takes another tool's copy)`,
      ),
    ]);
  });

  test("rustup's programs are compared by the version that each environment gives", async () => {
    const device = new Device();
    device.script("cargo/rustup", 'echo "rustc ${RUSTUP_TOOLCHAIN:-1.99.1}"');
    device.link("cargo/demo-rustc", "rustup");
    device.chose(["cargo"], { RUSTUP_TOOLCHAIN: "1.100.1" });
    device.login(
      ["cargo"],
      "RUSTUP_TOOLCHAIN=1.100.1; export RUSTUP_TOOLCHAIN",
    );
    expect(await device.find()).toEqual(NONE);
    // Printed, not set.
    device.login(["cargo"], "echo RUSTUP_TOOLCHAIN=1.100.1");
    expect((await device.find()).programs).toEqual([
      expect.stringMatching(
        /demo-rustc 1\.99\.1 from .* is 1\.100\.1 at .*RUSTUP_TOOLCHAIN.*same goes for rustup$/u,
      ),
    ]);
  });

  test("a copy that names no version is reported only when nothing else from its folder names one", async () => {
    const device = olderUv();
    device.script("old/demo-uvx", "echo demo-uvx 9.9.9; exit 2");
    device.login(["old"]);
    expect((await device.find()).programs).toEqual([
      expect.stringMatching(/demo-uv 0\.13\.6 .*\/demo-uv$/u),
    ]);
    device.script("old/demo-uv", "exit 2");
    expect((await device.find()).programs).toEqual([
      expect.stringContaining("runs demo-uv (version unknown) from"),
    ]);
  });

  test("copies that name no version raise nothing only when they are the same file, and stderr counts", async () => {
    const device = new Device();
    for (const folder of ["chosen", "copy"]) {
      device.script(`${folder}/demo-gofmt`, "exit 2");
    }
    device.chose(["chosen"]);
    device.login(["copy"]);
    expect(await device.find()).toEqual(NONE);
    device.script("copy/demo-gofmt", "exit 3");
    expect((await device.find()).programs).toEqual([
      expect.stringMatching(
        /demo-gofmt \(version unknown\) .* is \(version unknown\) at/u,
      ),
    ]);
    device.script("chosen/demo-gofmt", "echo demo 1.27.5 >&2");
    device.script("copy/demo-gofmt", "echo demo 1.26.0 >&2");
    expect((await device.find()).programs).toEqual([
      expect.stringMatching(/demo-gofmt 1\.26\.0 .* is 1\.27\.5 at/u),
    ]);
  });

  test("the chosen copy is asked with mise's folders first, where it finds its own helpers", async () => {
    const device = new Device();
    for (const [folder, version] of [
      ["chosen", "2.0.0"],
      ["old", "1.0.0"],
    ] as const) {
      device.script(`${folder}/demo-cli`, "demo-engine");
      device.script(`${folder}/demo-engine`, `echo ${version}`);
    }
    device.chose(["chosen"]);
    device.login(["old"]);
    expect((await device.find()).programs).toEqual([
      expect.stringMatching(/demo-cli 1\.0\.0 from .* is 2\.0\.0 at/u),
    ]);
  });

  test("neither the startup files nor a program that is asked for its version may install anything", async () => {
    const device = olderUv();
    const heard = 'echo "$MISE_AUTO_INSTALL $RUSTUP_AUTO_INSTALL"';
    device.script("old/demo-uv", `${heard} > "$HOME/asked"; echo 0.13.6`);
    device.login(
      ["old"],
      `${heard} > "$HOME/started"; unset MISE_AUTO_INSTALL RUSTUP_AUTO_INSTALL`,
    );
    expect((await device.find()).programs).toHaveLength(1);
    for (const file of ["started", "asked"]) {
      expect(fs.readFileSync(device.at(file), "utf8")).toBe("false 0\n");
    }
  });

  test("of two copies of a Docker plugin only the first is Docker's, also when it can't be run", async () => {
    const device = new Device();
    const chosen = device.script("chosen/docker-compose", "echo v5.8.1");
    device.chose(["chosen"]);
    device.login(["chosen"]);
    device.write(
      ".docker/config.json",
      JSON.stringify({ cliPluginsExtraDirs: [device.at("extra")] }),
    );
    const own = ".docker/cli-plugins/docker-compose";
    device.script(own, "echo v5.5.1");
    device.link("extra/docker-compose", chosen);
    expect(await device.find()).toEqual(NONE);
    fs.rmSync(device.at("extra/docker-compose"));
    device.write("extra/docker-compose", "not a program");
    expect((await device.find()).programs).toEqual([
      `Docker takes its plugin ${device.at("extra/docker-compose")} first, but can't run it. The chosen copy is ${chosen}`,
    ]);
    fs.rmSync(device.at("extra/docker-compose"));
    // Docker passes over a link that leads nowhere.
    device.link("extra/docker-compose", device.at("gone"));
    expect((await device.find()).programs).toEqual([
      expect.stringMatching(
        /extra\/docker-compose leads to .*, which is gone/u,
      ),
      expect.stringContaining(`docker-compose 5.5.1 from ${device.at(own)}`),
    ]);
    fs.rmSync(device.at("extra/docker-compose"));
    device.script("extra/docker-compose", "echo v5.3.1");
    fs.rmSync(device.at(own));
    fs.symlinkSync(chosen, device.at(own));
    expect((await device.find()).programs).toEqual([
      expect.stringContaining("docker-compose 5.3.1 from"),
    ]);
  });

  test("Docker's plugin links are followed in both folders, and one that leads nowhere is named", async () => {
    const device = new Device();
    const chosen = device.script(
      "installs/docker-compose/5.8.1/docker-compose",
      'echo "Docker Compose version v5.8.1"',
    );
    const old = device.script(
      "installs/docker-compose/5.5.1/docker-compose",
      'echo "Docker Compose version v5.5.1"',
    );
    device.chose(["installs/docker-compose/5.8.1"]);
    device.login(["installs/docker-compose/5.8.1"]);
    const extra = device.link("extra/docker-compose", old);
    device.script("extra/docker-buildx", "echo 0.1.0");
    const own = device.link(
      ".docker/cli-plugins/docker-compose",
      device.at("installs/docker-compose/5.3.1/docker-compose"),
    );
    device.write(
      ".docker/config.json",
      JSON.stringify({
        auths: { registry: { auth: "c2VjcmV0" } },
        cliPluginsExtraDirs: [device.at("extra"), device.at("missing")],
      }),
    );
    expect(await device.find()).toEqual({
      ...NONE,
      programs: [
        `Docker's plugin ${own} leads to ${device.at("installs/docker-compose/5.3.1/docker-compose")}, which is gone. The chosen copy is ${chosen}`,
        `Docker runs docker-compose 5.5.1 from ${extra} -> ${old}, but the chosen version is 5.8.1 at ${chosen}`,
      ],
    });
    for (const link of [own, extra]) {
      fs.rmSync(link);
      fs.symlinkSync(device.at("bin/mise"), link);
    }
    expect(await device.find()).toEqual(NONE);
  });

  test("a Docker config that doesn't parse is named without its text, and the rest is still checked", async () => {
    const device = olderUv();
    device.login(["old"]);
    const config = device.write(".docker/config.json", '{"auth": c2VjcmV0');
    const report = await device.find();
    expect(report.unchecked).toEqual([
      `the folders that ${config} names for Docker's plugins: it holds no valid settings`,
    ]);
    expect(report.programs).toHaveLength(1);
  });
});

describe.skipIf(process.platform === "win32")("the login shell", () => {
  test("lines that startup files print, and a pull that already has mise's folders on PATH, change nothing", async () => {
    const device = olderUv();
    device.login(["old"], "echo PATH=/nowhere; printf 'no line end'");
    const { programs } = await device.find({
      env: { PATH: `${device.at(UV)}:/usr/bin:/bin` },
    });
    expect(programs).toHaveLength(1);
  });

  test("one that fails, hangs or isn't there leaves the versions unchecked and says why", async () => {
    const device = olderUv();
    device.login(["old"], "echo broken startup file >&2; exit 3");
    expect((await device.find()).unchecked).toEqual([
      expect.stringMatching(/\/bin\/sh gave no PATH: .*broken startup file$/su),
    ]);
    device.login(["old"], "sleep 3600");
    expect(await device.find({ loginShellTimeoutSeconds: 1 })).toEqual({
      ...NONE,
      unchecked: [
        "the login shell /bin/sh did not finish within 1 seconds, or a program that it left in the background still held its output",
      ],
    });
    const missing = device.at("no-shell");
    expect((await device.find({ loginShell: missing })).unchecked).toEqual([
      expect.stringContaining(`the login shell ${missing} did not start: `),
    ]);
  });

  test("the whole check has a limit of its own", async () => {
    const device = olderUv();
    device.login(["old"]);
    device.script("old/demo-uv", "sleep 3600");
    expect(await device.find({ toolsTimeoutSeconds: 1 })).toEqual({
      ...NONE,
      unchecked: ["it took more than 1 seconds"],
    });
  });

  test.skipIf(process.getuid?.() === 0)(
    "a plugin folder that can't be entered is named",
    async () => {
      const device = olderUv();
      device.login([UV]);
      device.script(".docker/cli-plugins/demo-uv", "echo 0.14.0");
      const folder = device.at(".docker/cli-plugins");
      fs.chmodSync(folder, 0o444);
      try {
        expect((await device.find()).unchecked).toEqual([
          expect.stringMatching(/^Docker's plugin .*Permission denied/u),
        ]);
      } finally {
        fs.chmodSync(folder, 0o755);
      }
    },
  );

  test("a fault of the check itself is a reason, not a crash", async () => {
    const device = olderUv();
    device.login(["old"]);
    fs.rmSync(device.at("bin/mise"));
    device.write(".profile", `PATH='${device.at("system")}'; export PATH\n`);
    device.link("system/env", fs.realpathSync("/usr/bin/env"));
    const env = {
      get PATH(): string {
        throw new Error("planted fault");
      },
    };
    expect((await device.find({ env })).unchecked).toEqual(["planted fault"]);
  });

  test("a mise that fails or isn't installed is named", async () => {
    const device = olderUv();
    device.login(["old"]);
    device.script("bin/mise", "echo bad config >&2; exit 1");
    expect((await device.find()).unchecked).toEqual(["mise env: bad config"]);
    device.script(
      "bin/mise",
      'cat "$HOME/mise-env.json"; echo half an answer >&2; exit 1',
    );
    expect((await device.find()).unchecked).toEqual([
      "mise env: half an answer",
    ]);
    fs.rmSync(device.at("bin/mise"));
    device.write(
      ".profile",
      `PATH='${device.at("old")}:${device.at("system")}'; export PATH\n`,
    );
    device.link("system/env", fs.realpathSync("/usr/bin/env"));
    expect((await device.find({ env: { PATH: "" } })).unchecked).toEqual([
      "mise is not on PATH",
    ]);
  });
});

describe("~/.gitconfig", () => {
  test("is named only beside the managed file, and stays as it is", async () => {
    const device = new Device();
    fs.rmSync(device.at(".config/mise/config.toml"));
    const first = device.write(".gitconfig", "");
    expect(await device.find()).toEqual(NONE);
    const managed = device.write(".config/git/config", "[user]\n");
    expect(await device.find()).toEqual({
      ...NONE,
      settings: [
        `Git reads ${first} after ${managed}, so its settings win, and git config --global writes there. Move the settings you want to keep to the end of ${managed}, so that they still win. Change relative include paths among them, because Git reads those from the file's own folder. Then delete ${first}`,
      ],
    });
    expect(fs.readFileSync(first, "utf8")).toBe("");
    fs.rmSync(first);
    expect(await device.find()).toEqual(NONE);
    fs.symlinkSync(managed, first);
    expect(await device.find()).toEqual(NONE);
  });
});

describe.skipIf(process.platform === "win32")("a pull", () => {
  test("warns after it installed the tools, and still ends as done with its receipt", async () => {
    const pair = new Pair();
    cleanups.push(() => pair.dispose());
    const device = olderUv(new Device(pair.home));
    device.login(["old"]);
    device.write(".gitconfig", "");
    device.write(".config/git/config", "");
    const heard = listener();
    const runId = runIdOf("shadowed");
    const ending = await runPull(pair, {
      apply: true,
      heard,
      runId,
      loginShell: "/bin/sh",
    });
    expect(ending.exitCode).toBe(0);
    expect(fs.existsSync(pair.receipt)).toBe(true);
    expect(heard.err.join("\n")).toMatch(
      /^Not what the release chose: a new login shell .*\nNot what the release chose: Git reads .*\n.*disable_tools.*$/u,
    );
    expect(readPullRun(pair, runId)).toMatchObject({
      status: "done",
      attention: [
        { step: "chosen-versions", kind: "left" },
        { step: "chosen-versions", kind: "left" },
      ],
    });
  });

  test("whose login shell fails says so, and still ends as done", async () => {
    const pair = new Pair();
    cleanups.push(() => pair.dispose());
    const device = new Device(pair.home);
    device.login([], "exit 3");
    const heard = listener();
    const ending = await runPull(pair, {
      apply: true,
      heard,
      loginShell: "/bin/sh",
    });
    expect(ending.exitCode).toBe(0);
    expect(
      ending.steps.find(({ step }) => step === "chosen-versions")?.outcome,
    ).toBe("skipped");
    expect(heard.err.join("\n")).toMatch(
      /^Chosen versions not checked: the login shell .*$/u,
    );
  });
});
