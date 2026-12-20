// The PATH lookups and hooks.state path forms the D3a reviews found untested: which.ts against Python's
// shutil.which where Bun.which spells or finds a command differently, the host CLIs a device finds
// through it, and the UNC sources Windows counts as hooks files.
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DeviceRoots, detectCurrentDevice, which } from "../src/index.ts";
import { findStrayApprovals } from "../src/codex-host.ts";

let tmp = "";
const startDir = process.cwd();
const startPath = process.env["PATH"];

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "host-paths-")));
});

afterEach(() => {
  process.chdir(startDir);
  process.env["PATH"] = startPath;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function command(relative: string): string {
  const target = path.join(tmp, ...relative.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, "#!/bin/sh\n");
  fs.chmodSync(target, 0o755);
  return target;
}

describe("which", () => {
  // ntpath.join("C:/tools/", name) adds no second separator.
  test("a Windows PATH folder that ends in a separator takes the name directly", () => {
    command("bin/cua-driver.EXE");
    const folder = `${path.join(tmp, "bin")}/`;
    expect(
      which("cua-driver", {
        platform: "win32",
        env: {
          PATH: folder,
          PATHEXT: ".EXE",
          NoDefaultCurrentDirectoryInExePath: "1",
        },
      }),
    ).toBe(`${folder}cua-driver.EXE`);
  });

  // os.confstr("CS_PATH") is "/bin:/usr/bin" with glibc, so /bin comes first.
  test.skipIf(process.platform !== "linux")(
    "without PATH, Linux searches /bin before /usr/bin",
    () => {
      expect(which("sh", { env: {} })).toBe("/bin/sh");
    },
  );
});

describe("the host CLIs a device finds", () => {
  // shutil.which reads an empty PATH entry as the current folder and gives the bare name; Bun.which finds
  // nothing there, so a device would fall back to ~/.local/bin/claude.
  test.skipIf(process.platform === "win32")(
    "claude found on PATH comes before ~/.local/bin/claude, as Python's claude_cli has it",
    () => {
      const home = path.join(tmp, "home");
      command("home/.local/bin/claude");
      command("work/claude");
      command("work/codex");
      process.chdir(path.join(tmp, "work"));
      process.env["PATH"] = `${path.join(tmp, "nowhere")}:`;
      const device = detectCurrentDevice({
        roots: DeviceRoots.current({ home, env: {} }),
        env: {},
        codexCandidates: [],
      });
      expect(device.hosts).toEqual([
        { host: "codex", cli: ["codex"] },
        { host: "claude", cli: ["claude"] },
      ]);
    },
  );

  test.skipIf(process.platform !== "win32")(
    "claude on Windows keeps the PATHEXT entry as written",
    () => {
      const home = path.join(tmp, "home");
      const bin = path.join(tmp, "bin");
      command("bin/claude.exe");
      command("bin/codex.exe");
      const saved = process.env["PATHEXT"];
      process.env["PATH"] = bin;
      process.env["PATHEXT"] = ".COM;.EXE";
      try {
        const device = detectCurrentDevice({
          roots: DeviceRoots.current({ home, env: {} }),
          env: {},
          codexCandidates: [],
        });
        expect(device.hosts).toEqual([
          { host: "codex", cli: [`${bin}\\codex.EXE`] },
          { host: "claude", cli: [`${bin}\\claude.EXE`] },
        ]);
      } finally {
        process.env["PATHEXT"] = saved;
      }
    },
  );
});

describe("hooks.state sources on Windows", () => {
  // PureWindowsPath('\\\\server\\share\\x').is_absolute() is True, in either slash form.
  test("a UNC source is a hooks file path", () => {
    const names = [
      "\\\\host-paths-none\\share\\.codex\\hooks.json:stop:0:0",
      "//host-paths-none/share/.codex/hooks.json:stop:0:0",
    ];
    expect(findStrayApprovals(names, new Set(), "win32").stray).toBe(2);
  });
});
