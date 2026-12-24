import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Duration, Effect, Exit } from "effect";
import { TestClock } from "effect/testing";
import {
  ABSENT,
  allowButtons,
  approve,
  exposed,
  hasTree,
  unreadable,
} from "../src/browser-and-computer-use/scripts/approve_attach.ts";
import { atspi, fakeBus } from "./dbus-fake-bus.ts";
import type { Node } from "./dbus-fake-bus.ts";

const SCRIPT = path.resolve(
  import.meta.dir,
  "../src/browser-and-computer-use/scripts/approve_attach.ts",
);

// One Chrome window: a remote-debugging prompt, a site permission bubble with its own Allow button, and a page
// whose content holds a lookalike prompt.
const TREE: Readonly<
  Record<string, readonly [string, string, ReadonlyArray<string>]>
> = {
  app: ["application", "Google Chrome", ["frame"]],
  frame: ["frame", "Home - Google Chrome", ["prompt", "bubble", "page"]],
  prompt: ["alert", "Allow remote debugging?", ["panel"]],
  panel: ["panel", "", ["allow", "cancel"]],
  allow: ["push button", "Allow", []],
  cancel: ["push button", "Cancel", []],
  bubble: ["alert", "example.com wants to use your camera", ["bubble-allow"]],
  "bubble-allow": ["push button", "Allow", []],
  page: ["document web", "Home", ["fake-prompt"]],
  "fake-prompt": ["alert", "Allow remote debugging?", ["fake-allow"]],
  "fake-allow": ["push button", "Allow", []],
};

const shape = (tree: typeof TREE, node: string) => {
  const found = tree[node];
  return found === undefined
    ? Effect.fail(`no ${node}`)
    : Effect.succeed(found);
};
const info = (tree: typeof TREE) => (node: string) =>
  Effect.map(shape(tree, node), ([role, name]) => [role, name] as const);
const children = (tree: typeof TREE) => (node: string) =>
  Effect.map(shape(tree, node), ([, , below]) => below);
const listed =
  (map: Readonly<Record<string, ReadonlyArray<string>>>) => (node: string) => {
    const below = map[node];
    return below === undefined
      ? Effect.fail("KeyError")
      : Effect.succeed(below);
  };

describe("approve", () => {
  test("only the Allow button of a remote-debugging prompt outside page content is found", async () => {
    const found = await Effect.runPromise(
      allowButtons(["app"], info(TREE), children(TREE)),
    );
    expect([...found]).toEqual(["allow"]);
  });

  test("a wide window takes no longer than its depth, and a node that went away hides no other", async () => {
    // Chrome's window held 265 nodes. Asked one by one, each slow answer on a busy laptop added to the wait.
    const wide: typeof TREE = {
      ...TREE,
      app: ["application", "Google Chrome", ["gone", "bar", "frame"]],
      bar: ["tool bar", "", Array.from({ length: 20 }, (_, n) => `b${n}`)],
      ...Object.fromEntries(
        Array.from(
          { length: 20 },
          (_, n) => [`b${n}`, ["push button", "Allow", []]] as const,
        ),
      ),
    };
    const slow = <A, E>(answer: Effect.Effect<A, E>) =>
      Effect.delay(answer, "100 millis");
    const found = await Effect.runPromise(
      Effect.gen(function* () {
        const search = yield* Effect.forkChild(
          allowButtons(
            ["app"],
            (node) => slow(info(wide)(node)),
            (node) => slow(children(wide)(node)),
          ),
        );
        yield* TestClock.adjust("1 second"); // 5 levels of 2 answers each
        return search.pollUnsafe();
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(found).toEqual(Exit.succeed(new Set(["allow"])));
  });

  test("the Allow button is found where AT-SPI names its role button", async () => {
    // Omarchy's at-spi2-core 2.62.1 answered "button" for the prompt's buttons on 21 November 2026.
    const renamed = Object.fromEntries(
      Object.entries(TREE).map(([node, [role, name, below]]) => [
        node,
        [role === "push button" ? "button" : role, name, below] as const,
      ]),
    );
    const found = await Effect.runPromise(
      allowButtons(["app"], info(renamed), children(renamed)),
    );
    expect([...found]).toEqual(["allow"]);
  });

  test("a Chrome that shows no prompt is named with what it lacks", async () => {
    // On 21 November 2026 a Chrome started without ACCESSIBILITY_ENABLED=1, while the desktop's switch was
    // off, was missing from the bus.
    const missing = await Effect.runPromise(
      unreadable(4711, [], children(TREE)),
    );
    expect(missing).toContain("ACCESSIBILITY_ENABLED=1");
    expect(missing).not.toContain("--force-renderer-accessibility");
    const bare = await Effect.runPromise(
      unreadable(4711, ["app"], listed({ app: ["frame"], frame: [] })),
    );
    expect(bare).toContain("--force-renderer-accessibility");
    expect(
      await Effect.runPromise(unreadable(4711, ["app"], children(TREE))),
    ).toBeUndefined();
  });

  test("a Chrome that lists its windows and nothing in them has no tree", async () => {
    // What a Chrome started without --force-renderer-accessibility answered on 11 November 2026.
    const reply: ReadonlyArray<readonly [string, string]> = [
      [":1.439", "/org/a11y/atspi/accessible/1"],
      [":1.439", ABSENT],
    ];
    expect(exposed(reply)).toEqual([
      [":1.439", "/org/a11y/atspi/accessible/1"],
    ]);
    const none = exposed([
      [":1.439", ABSENT],
      [":1.439", ABSENT],
    ]).map((node) => node[1]);
    expect(
      await Effect.runPromise(
        hasTree(["app"], listed({ app: ["frame"], frame: none })),
      ),
    ).toBe(false);
    expect(await Effect.runPromise(hasTree(["app"], listed({ app: [] })))).toBe(
      false,
    ); // no window at all
    expect(await Effect.runPromise(hasTree(["app"], children(TREE)))).toBe(
      true,
    );
    expect(
      await Effect.runPromise(
        hasTree(["app"], () => Effect.fail("the bus went away")),
      ),
    ).toBe(false);
  });

  // Runs approve over successive screen contents and clock readings; returns what it pressed and reported.
  const run = async (
    views: Array<ReadonlyArray<string>>,
    times: ReadonlyArray<number>,
    limit = 4,
  ) => {
    const pressed: Array<string> = [];
    const said: Array<string> = [];
    let tick = 0;
    const status = await Effect.runPromise(
      approve(
        Effect.succeed({
          poll: Effect.sync(() => (views.length > 0 ? undefined : 0)),
        }),
        Effect.sync(() => new Set(views.shift() ?? [])),
        (button) =>
          Effect.sync(() => {
            pressed.push(button);
            return true;
          }),
        limit,
        (text) =>
          Effect.sync(() => {
            said.push(text);
          }),
        Effect.sync(() => {
          tick += 1;
          return times[tick - 1] ?? 99;
        }),
        Duration.zero,
      ),
    );
    expect(status).toBe(0);
    return { pressed, said };
  };

  test("a prompt on screen before the attach is never pressed", async () => {
    const { pressed, said } = await run(
      [["old"], ["old", "mine"], ["old"]],
      [0, 0.5],
    );
    expect(pressed).toEqual(["mine"]);
    expect(said[0]).toBe("1 earlier prompt(s) left alone");
  });

  test("a prompt Chrome left up is pressed again only after a second", async () => {
    const { pressed, said } = await run(
      [[], ["mine"], ["mine"], ["mine"], []],
      [0, 0.1, 0.5, 1.2],
    );
    expect(pressed).toEqual(["mine", "mine"]);
    expect(said).toContain("pressed Allow again after 1.2s: True");
  });

  test("no more prompts are approved than the limit", async () => {
    const { pressed } = await run(
      [[], ["a", "b", "c"], []],
      [0, 0.1, 0.1, 0.1],
      2,
    );
    expect(pressed).toEqual(["a", "b"]);
  });

  test("earlier prompts are read before the attach command starts", async () => {
    const visible = new Set<string>(["old"]);
    const pressed: Array<string> = [];
    const said: Array<string> = [];
    let polls = 0;
    const status = await Effect.runPromise(
      approve(
        Effect.sync(() => {
          // Raising the prompt as soon as start runs catches the race where earlier is read after start.
          visible.add("mine");
          return {
            poll: Effect.sync(() => {
              polls += 1;
              return polls <= 2 ? undefined : 0;
            }),
          };
        }),
        Effect.sync(() => new Set(visible)),
        (button) =>
          Effect.sync(() => {
            pressed.push(button);
            visible.delete(button);
            return true;
          }),
        4,
        (text) =>
          Effect.sync(() => {
            said.push(text);
          }),
        Effect.succeed(0.1),
        Duration.zero,
      ),
    );
    expect(status).toBe(0);
    expect(pressed).toEqual(["mine"]);
    expect(said[0]).toBe("1 earlier prompt(s) left alone");
  });
});

// The script itself, on a stand-in accessibility bus whose Chrome raises its prompt once the command has started.
describe.skipIf(process.platform === "win32")("approve_attach on a bus", () => {
  const chrome = (
    mark: string,
    windows: "tree" | "empty" = "tree",
  ): Readonly<Record<string, Node>> => {
    const prompt = () => fs.existsSync(mark) && !fs.existsSync(`${mark}.done`);
    return {
      "/app": {
        role: "application",
        name: "Google Chrome",
        children: ["/frame"],
      },
      get "/frame"() {
        return {
          role: "frame",
          name: "Home - Google Chrome",
          children:
            windows === "empty"
              ? [ABSENT]
              : prompt()
                ? ["/old", "/prompt", "/page"]
                : ["/old", "/page"],
        };
      },
      "/old": {
        role: "alert",
        name: "Allow remote debugging?",
        children: ["/old/allow"],
      },
      "/old/allow": { role: "push button", name: "Allow" },
      "/prompt": {
        role: "alert",
        name: "Allow remote debugging?",
        children: ["/prompt/allow"],
      },
      "/prompt/allow": { role: "push button", name: "Allow" },
      "/page": { role: "document web", name: "Home" },
    };
  };

  const attach = async (
    applications: Parameters<typeof atspi>[0],
    command: ReadonlyArray<string>,
    pressed: Array<string>,
    mark: string,
    vanishes = false,
  ) => {
    const bus = fakeBus((call, at) => {
      const answer = atspi(applications, pressed)(call, at);
      if (call.member === "DoAction") {
        fs.writeFileSync(`${mark}.done`, "");
        if (vanishes) {
          return {
            error: "org.freedesktop.DBus.Error.UnknownObject",
            message: "the prompt is gone",
          };
        }
      }
      return answer;
    });
    try {
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          SCRIPT,
          "--pid",
          "4711",
          "--",
          ...command,
        ],
        {
          env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: bus.address },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [out, err, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { out, err, status };
    } finally {
      bus.stop();
    }
  };

  test("presses only the prompt its command raised and exits with the command's status", async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "approve-"));
    const mark = path.join(folder, "started");
    const pressed: Array<string> = [];
    try {
      const result = await attach(
        [{ bus: ":1.5", pid: 4711, root: "/app", nodes: chrome(mark) }],
        [
          "sh",
          "-c",
          `sleep 0.4; touch '${mark}'; sleep 1; echo attached; exit 3`,
        ],
        pressed,
        mark,
      );
      expect(result.status).toBe(3);
      expect(result.out).toBe("attached\n");
      expect(pressed).toEqual(["/prompt/allow"]);
      expect(result.err).toMatch(
        /^approve_attach: 1 earlier prompt\(s\) left alone\napprove_attach: pressed Allow after \d+\.\ds: True\n$/,
      );
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  }, 30_000);

  test("a press whose prompt went away as it landed reports False and goes on watching", async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "approve-"));
    const mark = path.join(folder, "started");
    try {
      const result = await attach(
        [{ bus: ":1.5", pid: 4711, root: "/app", nodes: chrome(mark) }],
        ["sh", "-c", `sleep 0.4; touch '${mark}'; sleep 1; exit 5`],
        [],
        mark,
        true,
      );
      expect(result.status).toBe(5);
      expect(result.err).toMatch(/pressed Allow after \d+\.\ds: False\n$/);
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  }, 30_000);

  test("exits 4 before its command starts when Chrome is missing from the bus or shows no tree", async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "approve-"));
    const mark = path.join(folder, "started");
    try {
      const absent = await attach(
        [{ bus: ":1.5", pid: 99, root: "/app", nodes: chrome(mark) }],
        ["sh", "-c", `touch '${mark}'`],
        [],
        mark,
      );
      expect(absent.status).toBe(4);
      expect(absent.err).toContain("is not on the accessibility bus");
      const bare = await attach(
        [
          {
            bus: ":1.5",
            pid: 4711,
            root: "/app",
            nodes: chrome(mark, "empty"),
          },
        ],
        ["sh", "-c", `touch '${mark}'`],
        [],
        mark,
      );
      expect(bare.status).toBe(4);
      expect(bare.err).toBe(
        "approve_attach: Chrome (pid 4711) exposes no accessibility tree, so its prompt cannot be pressed, and the " +
          "attach was not started. Chrome exposes one only when started with --force-renderer-accessibility. Run the " +
          "attach without --approve and ask the user to click Allow, or ask them to restart Chrome that way.\n",
      );
      expect(fs.existsSync(mark)).toBe(false);
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  }, 30_000);

  test("wrong arguments exit 2 with argparse's lines", async () => {
    const done = Bun.spawnSync([process.execPath, "--no-env-file", SCRIPT], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(done.exitCode).toBe(2);
    expect(done.stderr.toString()).toBe(
      "usage: approve_attach.mjs [-h] --pid PID [--max MAX] command [command ...]\n" +
        "approve_attach.mjs: error: the following arguments are required: --pid, command\n",
    );
  });
});

test.skipIf(process.platform === "win32").each(["SIGTERM", "SIGINT"] as const)(
  "%s goes on to the command, which cleans up, and the run ends with the command's status",
  async (signal) => {
    const source = path.resolve(
      import.meta.dir,
      "../src/browser-and-computer-use/scripts/approve_attach.ts",
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `import { Effect } from "effect";
import { approve, startCommand } from ${JSON.stringify(source)};
const command = ["sh", "-c", "trap 'echo cleaned; exit 7' TERM INT; echo up; for i in $(seq 100); do sleep 0.1; done"];
const none = Effect.succeed(new Set());
process.exit(await Effect.runPromise(approve(startCommand(command, process.env), none, () => Effect.succeed(true), 1, () => Effect.void)));`,
      ],
      { cwd: path.dirname(source), stdout: "pipe", stderr: "inherit" },
    );
    const reader = child.stdout.getReader();
    const text = new TextDecoder();
    expect(text.decode((await reader.read()).value)).toBe("up\n");
    child.kill(signal);
    expect(text.decode((await reader.read()).value)).toBe("cleaned\n");
    expect(await child.exited).toBe(7);
  },
);
