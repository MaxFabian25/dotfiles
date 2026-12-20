// The text a sync prints for an OSError and the line ends of the files it writes in text mode, as Python's
// engine gives them on each platform.
import { describe, expect, test } from "vite-plus/test";
import { osErrorText, textModeLines } from "../src/portable.ts";

const refused = (syscall: string) =>
  Object.assign(new Error("EPERM: operation not permitted"), {
    code: "EPERM",
    errno: -4048,
    syscall,
    path: "C:\\home\\.claude\\skills\\demo",
    dest: syscall === "rename" ? "C:\\home\\.claude\\skills\\.sync" : undefined,
  });

describe("osErrorText on Windows", () => {
  test.skipIf(process.platform !== "win32")(
    "names a refused move as Windows' own error, as str(OSError) from os.rename does",
    () => {
      expect(osErrorText(refused("rename"))).toBe(
        "[WinError 5] Access is denied: 'C:\\\\home\\\\.claude\\\\skills\\\\demo' -> 'C:\\\\home\\\\.claude\\\\skills\\\\.sync'",
      );
    },
  );

  test.skipIf(process.platform !== "win32")(
    "keeps the C runtime's errno for a file it opens",
    () => {
      expect(osErrorText(refused("open"))).toBe(
        "[Errno 13] Permission denied: 'C:\\\\home\\\\.claude\\\\skills\\\\demo'",
      );
    },
  );
});

describe("textModeLines", () => {
  test("ends lines as Python's write_text does on this platform", () => {
    expect(textModeLines("{\n}\n")).toBe(
      process.platform === "win32" ? "{\r\n}\r\n" : "{\n}\n",
    );
  });
});
