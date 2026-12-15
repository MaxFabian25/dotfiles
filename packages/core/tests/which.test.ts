import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { which } from "../src/which.ts";

let tmp = "";
const startDir = process.cwd();

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "which-")));
});

afterEach(() => {
  process.chdir(startDir);
  fs.rmSync(tmp, { recursive: true, force: true });
});

function file(relative: string, mode = 0o755): string {
  const target = path.join(tmp, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, "");
  fs.chmodSync(target, mode);
  return target;
}

describe.skipIf(process.platform === "win32")("which on POSIX", () => {
  test("returns the first executable file along PATH", () => {
    file("a/tool", 0o644);
    fs.mkdirSync(path.join(tmp, "b", "tool"), { recursive: true });
    const found = file("c/tool");
    file("d/tool");
    const env = {
      PATH: ["a", "b", "c", "d"].map((d) => path.join(tmp, d)).join(":"),
    };
    expect(which("tool", { env })).toBe(found);
    expect(which("missing", { env })).toBeNull();
  });

  test("an empty PATH finds nothing, and an empty PATH entry is the current folder", () => {
    file("tool");
    process.chdir(tmp);
    expect(which("tool", { env: { PATH: "" } })).toBeNull();
    expect(which("tool", { env: { PATH: `/nonexistent:` } })).toBe("tool");
    expect(
      which("tool", {
        env: { PATH: `/nonexistent:` },
        includeCurrentDirectory: false,
      }),
    ).toBeNull();
  });

  test("excludes a current-directory match when includeCurrentDirectory is false", () => {
    file("here/tool");
    const later = file("bin/tool");
    process.chdir(path.join(tmp, "here"));
    const env = { PATH: `.:${path.join(tmp, "bin")}` };
    expect(which("tool", { env })).toBe("./tool");
    expect(which("tool", { env, includeCurrentDirectory: false })).toBe(later);
  });

  test("a name with a folder is looked up in that folder only", () => {
    const found = file("bin/tool");
    expect(which(`${tmp}/bin//tool`, { env: { PATH: "" } })).toBe(found);
    expect(
      which(`${tmp}/tool`, { env: { PATH: path.dirname(found) } }),
    ).toBeNull();
  });
});

describe.skipIf(process.platform !== "win32")("which on Windows", () => {
  test("keeps the PATHEXT entry and the PATH folder as written", () => {
    file("bin\\cua-driver.exe");
    const upper = path.join(tmp, "bin").toUpperCase();
    const env = { Path: upper, PATHEXT: ".COM;.EXE;.BAT" };
    expect(which("cua-driver", { env })).toBe(`${upper}\\cua-driver.EXE`);
    expect(which("cua-driver", { env: { ...env, PATHEXT: ".exe." } })).toBe(
      `${upper}\\cua-driver.exe`,
    );
  });

  test("a name ending in a PATHEXT entry is tried as written first", () => {
    file("bin\\tool.EXE");
    file("bin\\tool.exe.BAT");
    file("bin\\notes.txt");
    const env = { PATH: path.join(tmp, "bin"), PATHEXT: ".BAT;.EXE" };
    expect(which("tool.exe", { env })).toBe(path.join(tmp, "bin", "tool.exe"));
    expect(which("notes.txt", { env })).toBeNull();
  });

  test("searches the current folder first unless NoDefaultCurrentDirectoryInExePath is set or excluded by policy", () => {
    file("here\\tool.exe");
    const later = file("bin\\tool.exe");
    process.chdir(path.join(tmp, "here"));
    const env = { PATH: path.join(tmp, "bin"), PATHEXT: ".EXE" };
    expect(which("tool", { env })).toBe(".\\tool.EXE");
    expect(
      which("tool", {
        env: { ...env, NoDefaultCurrentDirectoryInExePath: "1" },
      }),
    ).toBe(`${path.dirname(later)}\\tool.EXE`);
    expect(which("tool", { env, includeCurrentDirectory: false })).toBe(
      `${path.dirname(later)}\\tool.EXE`,
    );
  });

  test("explicit path lookup resolves directly and unavailable tools return null", () => {
    const explicit = file("custom\\tool.EXE");
    expect(which(explicit, { env: { PATH: "", PATHEXT: ".EXE" } })).toBe(
      explicit,
    );
    expect(
      which("missing-tool", {
        env: { PATH: path.join(tmp, "custom"), PATHEXT: ".EXE" },
      }),
    ).toBeNull();
  });

  test("skips a folder that has the command's name", () => {
    fs.mkdirSync(path.join(tmp, "a", "tool.EXE"), { recursive: true });
    file("b\\tool.exe");
    const env = {
      PATH: `${path.join(tmp, "a")};${path.join(tmp, "b")}`,
      PATHEXT: ".EXE",
      NoDefaultCurrentDirectoryInExePath: "1",
    };
    expect(which("tool", { env })).toBe(`${path.join(tmp, "b")}\\tool.EXE`);
  });
});
