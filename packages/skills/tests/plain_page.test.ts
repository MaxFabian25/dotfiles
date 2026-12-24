import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  IS_WINDOWS,
  makeTempDir,
  NULL_DEVICE,
  removeTempDir,
} from "@dotfiles/platform/testing";
import {
  chromeFlags,
  fileName,
  PAGE_LIMIT,
  publicAddress,
  showsHiddenDisplay,
  startCommand,
  startEnvironment,
  verdict,
} from "../src/browser-and-computer-use/scripts/plain_page.ts";

const SOURCE = path.resolve(
  import.meta.dir,
  "../src/browser-and-computer-use/scripts/plain_page.ts",
);

describe("how Chrome starts", () => {
  test("no flag tells pages that a program controls it", () => {
    const flags = chromeFlags("/tmp/profile", 4711);
    expect(flags).toContain("--user-data-dir=/tmp/profile");
    expect(flags).toContain("--remote-debugging-port=4711");
    expect(flags.join(" ")).not.toMatch(
      /--headless|--enable-automation|debugging-port=0\b/,
    );
  });

  test("on macOS it opens behind the other windows", () => {
    const chrome =
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    expect(startCommand(chrome, ["--a"], "darwin")).toEqual([
      "open",
      "-g",
      "-n",
      "-a",
      "/Applications/Google Chrome.app",
      "--args",
      "--a",
    ]);
    expect(startCommand("/opt/google/chrome/chrome", ["--a"], "linux")).toEqual(
      ["/opt/google/chrome/chrome", "--a"],
    );
  });

  test("on Linux it opens on the hidden display", () => {
    const own = { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-1", HOME: "/h" };
    expect(startEnvironment(own, "linux")).toEqual({
      DISPLAY: ":99",
      WAYLAND_DISPLAY: undefined,
      HOME: "/h",
    });
    expect(startEnvironment(own, "darwin")).toEqual(own);
  });
});

test("the hidden display is found by its file or its abstract address", () => {
  const line = (address: string) =>
    `0000000000000000: 00000002 00000000 00010000 0001 01 20854 ${address}\n`;
  expect(showsHiddenDisplay(line("/tmp/.X11-unix/X99"))).toBe(true);
  expect(showsHiddenDisplay(line("@/tmp/.X11-unix/X99"))).toBe(true);
  expect(
    showsHiddenDisplay(line("/tmp/.X11-unix/X0") + line("/tmp/.X11-unix/X991")),
  ).toBe(false);
});

describe("what a page shows", () => {
  const page = { title: "News", url: "https://a.example/", status: 200 };
  const long = "An article about a captcha. ".repeat(100);

  test("a short page that asks for a human or refuses is no page", () => {
    expect(
      verdict({ ...page, title: "Just a moment...", text: "Checking" }),
    ).toBe("refused");
    expect(verdict({ ...page, text: "Prove your humanity" })).toBe("refused");
    expect(verdict({ ...page, status: 403, text: "No." })).toBe("refused");
  });

  test("a long page is one, whatever words or status it has", () => {
    expect(verdict({ ...page, text: long })).toBe("read");
    expect(verdict({ ...page, status: 403, text: long })).toBe("read");
    expect(verdict({ ...page, text: "Short and fine." })).toBe("read");
    expect(verdict({ ...page, text: " \n" })).toBe("empty");
  });
});

test("only web addresses without a sign-in are taken", () => {
  expect(publicAddress("https://a.example/b?c=d")?.href).toBe(
    "https://a.example/b?c=d",
  );
  for (const wrong of [
    "ftp://a.example/",
    "file:///etc/hosts",
    "a.example",
    "https://me@a.example/",
    "https://:secret@a.example/",
  ]) {
    expect(publicAddress(wrong)).toBeUndefined();
  }
});

test("a saved page is named by its place and address", () => {
  expect(fileName(0, new URL("https://www.a.example/b/c.html?d=e"))).toBe(
    "01-www-a-example-b-c-html.txt",
  );
  const long = new URL(`https://a.example/${"b".repeat(400)}`);
  expect(fileName(1, long).length).toBeLessThan(255);
});

describe.skipIf(IS_WINDOWS)("a run", () => {
  let root = "";
  const home = () => path.join(root, "home");
  const temporary = () => path.join(root, "t");

  beforeAll(() => {
    root = makeTempDir("plain-");
    fs.mkdirSync(path.join(home(), ".agent-browser"), { recursive: true });
    fs.mkdirSync(temporary());
    const chrome = path.join(root, "chrome");
    fs.writeFileSync(
      chrome,
      `#!${process.execPath}\nimport ${JSON.stringify(path.resolve(import.meta.dir, "stand-in-plain-chrome.ts"))};\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(home(), ".agent-browser/config.json"),
      JSON.stringify({ executablePath: chrome, headed: false }),
    );
    // The hidden display is a machine's own, so the run takes another platform than Linux.
    fs.writeFileSync(
      path.join(root, "run.ts"),
      `import { main } from ${JSON.stringify(SOURCE)};
import { startScript } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/lib/start.ts"))};
startScript((argv, environment, home) => main(argv, environment, home, "darwin"));
`,
    );
  });

  afterAll(() => {
    removeTempDir(root);
  });

  const start = (
    args: ReadonlyArray<string>,
    extra: Readonly<Record<string, string>> = {},
  ) =>
    Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        `--config=${NULL_DEVICE}`,
        path.join(root, "run.ts"),
        ...args,
      ],
      {
        env: {
          PATH: process.env["PATH"] ?? "",
          HOME: home(),
          TMPDIR: temporary(),
          ...extra,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
  const ended = async (child: ReturnType<typeof start>) => {
    const [status, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { status, out, err };
  };
  const chromes = () =>
    Bun.spawnSync(["pgrep", "-f", `user-data-dir=${temporary()}`]).exitCode;

  test("it prints what loaded, names what did not, and leaves nothing", async () => {
    const at = (page: string) => `https://a.example/${page}`;
    const { status, out, err } = await ended(
      start([...["passes", "check", "empty", "dead"].map(at), "--wait", "4"]),
    );
    expect(out).toBe(
      `An article\n${at("passes")}\n\nThe text of the article.\n\n`,
    );
    expect(err).toBe(
      `${at("check")} still shows a bot check or a refusal (status 403): Just a moment...
${at("empty")} showed no text
${at("dead")} did not load: net::ERR_NAME_NOT_RESOLVED
`,
    );
    expect(status).toBe(4);
    expect(fs.readdirSync(temporary())).toEqual([]);
    expect(chromes()).toBe(1);
  }, 60_000);

  test("it saves pages in a folder", async () => {
    const out = path.join(root, "out");
    const done = await ended(start(["https://a.example/b", "--out", out]));
    const file = path.join(out, "01-a-example-b.txt");
    expect(done).toEqual({ status: 0, out: `${file}\n`, err: "" });
    expect(fs.readFileSync(file, "utf8")).toContain("The text of the article.");
  }, 60_000);

  test("a stop ends a Chrome that ignores the first signal, and deletes its profile", async () => {
    const child = start(["https://a.example/check", "--wait", "60"], {
      STAND_IN_IGNORES_TERM: "1",
    });
    const ignores = () =>
      fs
        .readdirSync(temporary())
        .some((profile) =>
          fs.existsSync(path.join(temporary(), profile, "ignores-term")),
        );
    while (!ignores()) {
      await Bun.sleep(50);
    }
    expect(chromes()).toBe(0);
    child.kill("SIGTERM");
    expect((await ended(child)).status).toBe(143);
    expect(chromes()).toBe(1);
    expect(fs.readdirSync(temporary())).toEqual([]);
  }, 60_000);

  test("a Chrome that does not start is reported, with exit 3", async () => {
    const empty = path.join(root, "empty");
    fs.mkdirSync(empty);
    const { status, err } = await ended(
      start(["https://a.example/"], { HOME: empty, PATH: "/nowhere" }),
    );
    expect(status).toBe(3);
    expect(err).toContain("found no Google Chrome");
  });

  test("too many addresses and no time to wait are refused before Chrome starts", async () => {
    const many = Array.from(
      { length: PAGE_LIMIT + 1 },
      (_, index) => `https://a.example/${String(index)}`,
    );
    for (const args of [many, ["https://a.example/", "--wait", "0"]]) {
      const { status, err } = await ended(start(args));
      expect(status).toBe(2);
      expect(err).toContain("plain_page.mjs: error:");
    }
  });
});
