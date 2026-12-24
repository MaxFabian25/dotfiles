import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { recordingStdio } from "../src/lib/cli.ts";
import { main } from "../src/browser-and-computer-use/scripts/atspi_do.ts";
import { atspi, fakeBus } from "./dbus-fake-bus.ts";
import type { FakeBus, Node } from "./dbus-fake-bus.ts";

// One Chrome with two windows of one title, a tool bar of two buttons, and a page with its own button.
const NODES: Readonly<Record<string, Node>> = {
  "/app": {
    role: "application",
    name: "Google Chrome",
    // Chrome lists some parts twice, such as a prompt: by themselves and under their window.
    children: ["/f0", "/f1", "/f0/bar"],
  },
  "/f0": { role: "frame", name: "Home - FT", children: ["/f0/bar", "/f0/doc"] },
  "/f0/bar": {
    role: "tool bar",
    name: "",
    children: ["/f0/save", "/f0/quote"],
  },
  "/f0/save": {
    role: "push button",
    name: "Save",
    actions: ["press", "focus"],
  },
  "/f0/quote": { role: "push button", name: `It's "odd"\n`, actions: [] },
  "/f0/doc": {
    role: "document web",
    name: "Home - FT",
    uri: "https://www.ft.com/",
    children: ["/f0/doc/b"],
  },
  "/f0/doc/b": {
    role: "push button",
    name: "Save draft",
    actions: ["press"],
    done: false,
  },
  "/f1": { role: "frame", name: "Home - FT", children: ["/f1/doc"] },
  "/f1/doc": {
    role: "document web",
    name: "Home - FT",
    uri: "https://www.ft.com/world",
  },
};

let bus: FakeBus;
const pressed: Array<string> = [];
beforeAll(() => {
  bus = fakeBus(
    atspi(
      [
        { bus: ":1.5", pid: 7, root: "/app", nodes: NODES },
        {
          bus: ":1.9",
          pid: 8,
          root: "/other",
          nodes: { "/other": { role: "application", name: "x" } },
        },
      ],
      pressed,
    ),
  );
});
afterAll(() => {
  bus.stop();
});

const run = async (...argv: ReadonlyArray<string>) => {
  const stdio = recordingStdio();
  const status = await Effect.runPromise(
    main(argv, { DBUS_SESSION_BUS_ADDRESS: bus.address }).pipe(
      Effect.provide(stdio.layer),
    ),
  );
  return { status, out: stdio.text("out"), err: stdio.text("err") };
};

const PID = ["--pid", "7"];

describe.skipIf(process.platform === "win32")("atspi_do", () => {
  test("lists each match with its actions, with the name and the actions as JSON", async () => {
    expect(await run(...PID, "--role", "push button", "--name", "")).toEqual({
      status: 0,
      out:
        'push button "Save" actions=["press","focus"]\n' +
        'push button "It\'s \\"odd\\"\\n" actions=[]\n' +
        'push button "Save draft" actions=["press"]\n',
      err: "",
    });
    expect(
      (
        await run(
          ...PID,
          "--role",
          "push",
          "--name",
          "save",
          "--skip-documents",
        )
      ).out,
    ).toBe('push button "Save" actions=["press","focus"]\n');
  });

  test("acts only on exactly one match, and only with an action it offers", async () => {
    pressed.length = 0;
    expect(
      await run(
        ...PID,
        "--role",
        "button",
        "--name",
        "^Save$",
        "--action",
        "press",
      ),
    ).toEqual({
      status: 0,
      out: 'push button "Save" actions=["press","focus"]\npress: true\n',
      err: "",
    });
    expect(pressed).toEqual(["/f0/save"]);
    const refused = await run(
      ...PID,
      "--role",
      "button",
      "--name",
      "^Save draft$",
      "--action",
      "press",
    );
    expect([refused.status, refused.out.split("\n").at(-2)]).toEqual([
      1,
      "press: false",
    ]);
    expect(
      (
        await run(
          ...PID,
          "--role",
          "button",
          "--name",
          "Save",
          "--action",
          "press",
        )
      ).err,
    ).toBe("2 matches after 9 nodes; act only on exactly one\n");
    expect(
      (
        await run(
          ...PID,
          "--role",
          "button",
          "--name",
          "^Save$",
          "--action",
          "click",
        )
      ).err,
    ).toBe('action "click" not offered\n');
  });

  test("prints each page address of the frames with a name, and needs one frame to act", async () => {
    const uri = ["--role", "^document web$", "--name", "", "--uri"];
    expect(await run(...PID, "--frame", "Home - FT", ...uri)).toEqual({
      status: 0,
      out: "uri=https://www.ft.com/\nuri=https://www.ft.com/world\n",
      err: "",
    });
    expect(await run(...PID, "--frame", "", ...uri)).toEqual({
      status: 1,
      out: "",
      err: 'expected one frame named "", found 0\n',
    });
    expect(
      (
        await run(
          ...PID,
          "--frame",
          "Home - FT",
          "--role",
          "button",
          "--name",
          "",
        )
      ).err,
    ).toBe('expected one frame named "Home - FT", found 2\n');
  });

  test("no match, no application and a node limit each have their own end", async () => {
    expect(await run(...PID, "--role", "nothing", "--name", "")).toEqual({
      status: 1,
      out: "",
      err: "",
    });
    expect(await run("--pid", "99", "--role", ".", "--name", "")).toEqual({
      status: 1,
      out: "",
      err: "no accessible application for pid 99\n",
    });
    expect(
      (await run(...PID, "--role", ".", "--name", "", "--limit", "2")).out,
    ).toBe(
      'application "Google Chrome" actions=[]\nframe "Home - FT" actions=[]\n',
    );
  });

  test("a missing or misspelled option and a pid that is no number exit 2 and act on nothing", async () => {
    pressed.length = 0;
    for (const [argv, message] of [
      [["--role", "x", "--name", ""], "arguments are required: --pid"],
      [
        ["--pid", "7a", "--role", "x", "--name", ""],
        'argument --pid: invalid int value: "7a"',
      ],
      [
        [...PID, "--role", "button", "--name", "^Save$", "--act", "press"],
        "Unknown option '--act'",
      ],
      [
        [...PID, "--role=button", "--name=^Save$", "--action=press", "again"],
        "unrecognized arguments: again",
      ],
    ] as const) {
      const done = await run(...argv);
      expect([done.status, done.out]).toEqual([2, ""]);
      expect(done.err).toContain(message);
    }
    expect(pressed).toEqual([]);
  });

  test("a session without a bus address fails with a sentence", async () => {
    const stdio = recordingStdio();
    const status = await Effect.runPromise(
      main([...PID, "--role", ".", "--name", ""], {}).pipe(
        Effect.provide(stdio.layer),
      ),
    );
    expect([status, stdio.text("err")]).toEqual([
      1,
      "atspi_do: DBUS_SESSION_BUS_ADDRESS is not set, so the session bus cannot be found\n",
    ]);
  });
});
