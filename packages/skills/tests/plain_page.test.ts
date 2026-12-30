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
    for (const platform of ["darwin", "linux"] as const) {
      const flags = chromeFlags("/tmp/profile", 4711, platform);
      expect(flags).toContain("--user-data-dir=/tmp/profile");
      expect(flags).toContain("--remote-debugging-port=4711");
      expect(flags.join(" ")).not.toMatch(
        /--headless|--enable-automation|debugging-port=0\b/,
      );
    }
  });

  test("a page goes on drawing while other windows cover it", () => {
    for (const platform of ["darwin", "linux"] as const) {
      expect(chromeFlags("/tmp/profile", 4711, platform)).toContain(
        "--disable-backgrounding-occluded-windows",
      );
    }
  });

  test("on macOS it starts in the background and without a window", () => {
    expect(chromeFlags("/tmp/profile", 4711, "darwin")).toContain(
      "--no-startup-window",
    );
    expect(chromeFlags("/tmp/profile", 4711, "linux")).toContain("about:blank");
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
    const launcher = "/Users/u/.local/bin/ardia-agent";
    expect(startCommand(launcher, ["--a"], "darwin")).toEqual([
      launcher,
      "--headless",
      "--a",
    ]);
    expect(startCommand(launcher, ["--a"], "linux")).toEqual([launcher, "--a"]);
  });

  test("on Linux it opens on the hidden display", () => {
    const own = { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-1", HOME: "/h" };
    expect(startEnvironment(own, "linux", "/tmp/profile")).toEqual({
      DISPLAY: ":99",
      WAYLAND_DISPLAY: undefined,
      HOME: "/h",
      TMPDIR: "/tmp/profile",
    });
    expect(startEnvironment(own, "darwin", "/tmp/profile")).toEqual(own);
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
  const page = {
    title: "News",
    url: "https://a.example/",
    status: 200,
    type: "text/html",
    loaded: true,
  };
  const long = "An article about a captcha. ".repeat(100);

  test("a short page that asks for a human or refuses is no page", () => {
    expect(
      verdict({ ...page, title: "Just a moment...", text: "Checking" }),
    ).toBe("refused");
    expect(verdict({ ...page, text: "Prove your humanity" })).toBe("refused");
    expect(verdict({ ...page, status: 403, text: "No." })).toBe("refused");
    expect(verdict({ ...page, status: 403, text: "" })).toBe("refused");
    for (const text of [
      "Solve this CAPTCHA",
      "reCAPTCHA: tick the box",
      "Robot or human?",
      "Press & hold to continue",
    ]) {
      expect(verdict({ ...page, text })).toBe("refused");
    }
  });

  test("the line that names a site's bot protection refuses nothing", () => {
    for (const text of [
      "Short. This site is protected by reCAPTCHA and the Google Privacy Policy and Terms of Service apply.",
      "Short. This site is protected by hCaptcha and its Privacy Policy and Terms of Service apply.",
      "Short. Protected by Google reCAPTCHA.",
      "Kort. Dette websted er beskyttet af reCAPTCHA.",
    ]) {
      expect(verdict({ ...page, text })).toBe("read");
    }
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
    "01-www-a-example-b-c-html-d-e.txt",
  );
  const long = new URL(`https://a.example/${"b".repeat(400)}`);
  expect(fileName(1, long).length).toBeLessThan(255);
});

describe.skipIf(IS_WINDOWS)("a run", () => {
  let root = "";
  const home = () => path.join(root, "home");
  // A plus sign means something else in the pattern that pgrep and pkill take.
  const temporary = () => path.join(root, "t+");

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
startScript((argv, environment, home) => main(argv, environment, home, environment["RUN_ON"] ?? "darwin"));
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
  const TEXT = "The text of the article. ".repeat(40).trim();
  const HALF = "The text of the article. ".repeat(24).trim();
  const at = (page: string) => `https://a.example/${page}`;
  const article = (page: string, text = TEXT) =>
    `An article\n${at(page)}\n\n${text}\n\n`;
  const chromes = () =>
    Bun.spawnSync([
      "pgrep",
      "-f",
      `user-data-dir=${temporary().replace("+", "[+]")}`,
    ]).exitCode;

  test("it prints what loaded, names what did not, and leaves nothing", async () => {
    const { status, out, err } = await ended(
      start([...["passes", "check", "empty", "dead"].map(at), "--wait", "4"]),
    );
    expect(out).toBe(article("passes"));
    expect(err).toBe(
      `${at("check")} still shows a bot check or a refusal (status 403): Just a moment...
${at("empty")} showed no text (status 200, application/pdf)
${at("dead")} did not load: net::ERR_NAME_NOT_RESOLVED
`,
    );
    expect(status).toBe(4);
    expect(fs.readdirSync(temporary())).toEqual([]);
    expect(chromes()).toBe(1);
    // A signal to every process of Chrome at once makes it write a crash report into the user's Chrome folder.
    expect(fs.existsSync(path.join(home(), "helper-signalled"))).toBe(false);
    expect(fs.existsSync(path.join(home(), "in-front"))).toBe(false);
  }, 60_000);

  test("a page that hangs, still loads or is a file is named, and the others are read", async () => {
    const [first, second] = await Promise.all(
      [
        ["hangs", "slow", "file"],
        ["endless", "passes"],
      ].map((pages) => ended(start([...pages.map(at), "--wait", "8"]))),
    );
    expect(first).toEqual({
      status: 6,
      out: article("slow"),
      err: `${at("hangs")} did not load: it gave no text within 8s
${at("file")} did not load: it is a file to download, and this script refuses downloads
`,
    });
    expect(second).toEqual({
      status: 6,
      out: article("endless", HALF) + article("passes"),
      err: `${at("endless")} was still loading or changing after 8s, so its text can be incomplete\n`,
    });
    expect(fs.existsSync(path.join(home(), "Downloads"))).toBe(false);
    expect(fs.readdirSync(temporary())).toEqual([]);
  }, 60_000);

  test("a text that comes late and a load that fails once are read, and an error page is not", async () => {
    const done = await ended(start(["late", "blips", "moves"].map(at)));
    expect(done).toEqual({
      status: 6,
      out: article("late") + article("blips"),
      err: `${at("moves")} did not load: it moved on to an address that did not load\n`,
    });
  }, 60_000);

  test("a page cannot open a mail draft, and an error status is named beside the text", async () => {
    const done = await ended(start(["mails", "gone"].map(at)));
    expect(done).toEqual({
      status: 6,
      out: article("gone"),
      err: `${at("mails")} did not load: it moved on to an address that did not load
${at("gone")} answered with status 404, so its text can be an error page
`,
    });
    expect(fs.existsSync(path.join(home(), "mail-draft"))).toBe(false);
  }, 60_000);

  test("it saves pages in a folder", async () => {
    const out = path.join(root, "out");
    const done = await ended(start(["https://a.example/b", "--out", out]));
    const file = path.join(out, "01-a-example-b.txt");
    expect(done).toEqual({ status: 0, out: `${file}\n`, err: "" });
    expect(fs.readFileSync(file, "utf8")).toContain(TEXT);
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

    const dead = await ended(
      start(["https://a.example/"], { STAND_IN_DIES: "1" }),
    );
    expect(dead).toEqual({
      status: 3,
      out: "",
      err: "plain_page: Chrome ended before it opened a page: libnss3.so: cannot open shared object file\n",
    });
  }, 60_000);

  test("on Windows it refuses before Chrome starts", async () => {
    const { status, err } = await ended(
      start(["https://a.example/"], { RUN_ON: "win32" }),
    );
    expect(status).toBe(3);
    expect(err).toContain("it runs on macOS, Linux and WSL");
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
