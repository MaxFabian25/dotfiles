import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { makeTempDir, removeTempDir } from "@dotfiles/platform/testing";
import { Effect, Fiber, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import {
  clients,
  DebuggingError,
  parseLsof,
  parsePowerShell,
  parseSs,
  pressOver,
  profileAt,
  switchOff,
} from "../src/browser-and-computer-use/lib/remote-debugging.ts";
import type {
  Call,
  SwitchOff,
} from "../src/browser-and-computer-use/lib/remote-debugging.ts";
import { Processes, StartError } from "../src/lib/processes.ts";
import { LISTS_SOCKETS, standInChrome } from "./stand-in-chrome.ts";

const SCRIPT = path.resolve(
  import.meta.dir,
  "../src/browser-and-computer-use/scripts/remote_debugging.ts",
);
const unix = process.platform === "win32" ? test.skip : test;

let root = "";
beforeEach(() => {
  root = makeTempDir("remote-debugging-");
});
afterEach(() => {
  removeTempDir(root);
});

const PORT = 9222;
const OTHER = `ESTAB 0 0 127.0.0.1:${String(PORT)} 127.0.0.1:50001 users:(("chrome",pid=1,fd=9))
ESTAB 0 0 127.0.0.1:50001 127.0.0.1:${String(PORT)} users:(("other task",pid=4711,fd=6))
`;
const MINE = `ESTAB 0 0 127.0.0.1:${String(PORT)} 127.0.0.1:50002 users:(("chrome",pid=1,fd=8))
ESTAB 0 0 127.0.0.1:50002 127.0.0.1:${String(PORT)} users:(("mine",pid=42,fd=6))
`;
const listening = (pid = process.pid, port = PORT) =>
  `LISTEN 0 10 127.0.0.1:${String(port)} 0.0.0.0:* users:(("chrome",pid=${String(pid)},fd=7))\n`;

const save = (on: boolean) => {
  fs.writeFileSync(
    path.join(root, "Local State"),
    `{"z":1.50,"devtools":{"remote_debugging":{"user-enabled":${String(on)}}},"id":"13412345678901234"}`,
  );
};
// A Chrome that runs, as its lock says, with remote debugging saved as on.
const running = (port = PORT) => {
  save(true);
  fs.symlinkSync(
    `host-${String(process.pid)}`,
    path.join(root, "SingletonLock"),
  );
  fs.writeFileSync(
    path.join(root, "DevToolsActivePort"),
    `${String(port)}\n/devtools/browser/x`,
  );
};

type Answer = {
  readonly status: number;
  readonly out: string;
  readonly err?: string;
};
const answering = (answer: Answer | "timeout" | "missing") =>
  Layer.mock(Processes, {
    run: ({ cmd }) =>
      answer === "missing"
        ? Effect.die(
            new StartError({ program: cmd[0] ?? "", message: "not found" }),
          )
        : Effect.succeed(
            answer === "timeout"
              ? Option.none()
              : Option.some({
                  status: answer.status,
                  stdout: new TextEncoder().encode(answer.out),
                  stderr: new TextEncoder().encode(answer.err ?? ""),
                }),
          ),
  });

// Runs switchOff against a socket table given as ss prints it, and counts the presses.
const switching = async (
  answer: Answer | "timeout" | "missing",
  press?: Effect.Effect<string, DebuggingError>,
  more: Partial<SwitchOff> = {},
) => {
  let presses = 0;
  const outcome = await Effect.runPromise(
    switchOff({
      profile: { folder: root, where: "linux" },
      own: ({ pid }) => pid === 42,
      press:
        press === undefined
          ? undefined
          : Effect.suspend(() => {
              presses += 1;
              return press;
            }),
      ...more,
    }).pipe(Effect.provide(answering(answer))),
  );
  return { outcome, presses };
};
const table = (out: string): Answer => ({ status: 0, out });
const pressed = Effect.succeed("pressed");

describe("switching off", () => {
  test("a setting that was never on, or is off, needs nothing", async () => {
    const off = { state: "off", note: "it was off already" } as const;
    expect((await switching("missing", pressed)).outcome).toEqual(off);
    save(false);
    expect(await switching("missing", pressed)).toEqual({
      outcome: off,
      presses: 0,
    });
  });

  unix(
    "another open connection keeps it on, is named, and is not cut",
    async () => {
      running();
      expect(
        await switching(table(listening() + MINE + OTHER), pressed),
      ).toEqual({
        outcome: { state: "in-use", by: ["other task (process 4711)"] },
        presses: 0,
      });
    },
  );

  unix(
    "a connection whose client the system hides counts as another's",
    async () => {
      running();
      const hidden = `ESTAB 0 0 127.0.0.1:${String(PORT)} 127.0.0.1:50003\n`;
      expect(
        (await switching(table(listening() + MINE + hidden), pressed)).outcome,
      ).toEqual({ state: "in-use", by: ["an unknown program"] });
    },
  );

  unix(
    "without an approved connection of its own it stays on and says so",
    async () => {
      running();
      const unconnected = {
        state: "on",
        reason: "no approved connection is open to switch it off with",
        unconnected: true,
      } as const;
      expect((await switching(table(listening() + MINE))).outcome).toEqual(
        unconnected,
      );
      expect(await switching(table(listening()), pressed)).toEqual({
        outcome: unconnected,
        presses: 0,
      });
    },
  );

  unix(
    "a socket list that fails, hangs or is missing leaves the setting alone and gives the tool's words",
    async () => {
      running();
      for (const [answer, reason] of [
        [
          { status: 1, out: "", err: "netlink refused" },
          "ss ended with 1: netlink refused",
        ],
        ["timeout", "ss did not end within 30s"],
        ["missing", "ss did not start: not found"],
      ] as const) {
        expect(await switching(answer, pressed)).toEqual({
          outcome: { state: "on", reason, unconnected: false },
          presses: 0,
        });
      }
    },
  );

  unix(
    "it is off once the file says so and the port refuses, whatever became of the press's own answer",
    async () => {
      const server = Bun.listen({
        hostname: "127.0.0.1",
        port: 0,
        socket: { data() {} },
      });
      const { port } = server;
      running(port);
      const own = MINE.replaceAll(String(PORT), String(port));
      const cut = Effect.gen(function* () {
        server.stop(true);
        yield* Effect.forkDetach(
          Effect.andThen(
            Effect.sleep("300 millis"),
            Effect.sync(() => {
              save(false);
            }),
          ),
        );
        return yield* new DebuggingError({ message: "connection closed" });
      });
      expect(
        await switching(table(listening(process.pid, port) + own), cut),
      ).toEqual({
        outcome: {
          state: "off",
          note: "read back as off, and the port refuses connections",
        },
        presses: 1,
      });
      expect(fs.readFileSync(path.join(root, "Local State"), "utf8")).toContain(
        '"user-enabled":false',
      );
    },
  );

  // Runs a press to the end of the read-back on a clock that skips the waiting.
  const readingBack = (port: number, press: Effect.Effect<string>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          switchOff({
            profile: { folder: root, where: "linux" },
            own: ({ pid }) => pid === 42,
            press,
          }),
        );
        while (fiber.pollUnsafe() === undefined) {
          yield* TestClock.adjust("1 second");
          yield* Effect.promise(() => Bun.sleep(1));
        }
        return yield* Fiber.join(fiber);
      }).pipe(
        Effect.provide([
          answering(
            table(
              listening(process.pid, port) +
                MINE.replaceAll(String(PORT), String(port)),
            ),
          ),
          TestClock.layer(),
        ]),
      ),
    );

  unix(
    "a press that changes nothing ends as still on, with what the read-back saw",
    async () => {
      running(1);
      const outcome = await readingBack(1, Effect.succeed("missing"));
      expect(outcome).toMatchObject({ state: "on", unconnected: false });
      expect(outcome.state === "on" && outcome.reason).toMatch(
        /^its settings show it on .*answered "missing"/,
      );
    },
  );

  unix(
    "a port that still accepts connections is not off, whatever the file says",
    async () => {
      const server = Bun.listen({
        hostname: "127.0.0.1",
        port: 0,
        socket: { data() {} },
      });
      try {
        running(server.port);
        expect(
          await readingBack(
            server.port,
            Effect.sync(() => {
              save(false);
              return "pressed";
            }),
          ),
        ).toEqual({
          state: "on",
          reason:
            'its settings show it off and the port accepts connections (Chrome\'s page answered "pressed")',
          unconnected: false,
        });
      } finally {
        server.stop(true);
      }
    },
  );

  unix("a port that another browser holds is not this Chrome's", async () => {
    running();
    save(false);
    expect(
      (await switching(table(listening(1) + OTHER), pressed)).outcome.state,
    ).toBe("off");
  });

  test("in a closed Chrome only the setting changes, and nothing else in the file", async () => {
    save(true);
    const file = path.join(root, "Local State");
    const before = fs.readFileSync(file, "utf8");
    expect((await switching("missing")).outcome.state).toBe("off");
    expect(fs.readFileSync(file, "utf8")).toBe(
      before.replace('"user-enabled":true', '"user-enabled":false'),
    );
    expect(fs.readdirSync(root)).toEqual(["Local State"]);
  });

  unix(
    "the file of a running Chrome is never edited, because Chrome would ignore it and write its own",
    async () => {
      running();
      const file = path.join(root, "Local State");
      const before = fs.readFileSync(file, "utf8");
      expect((await switching(table(""), pressed)).outcome).toEqual({
        state: "on",
        reason:
          "Chrome is running and has it saved as on, but answers on no port",
        unconnected: false,
      });
      expect(fs.readFileSync(file, "utf8")).toBe(before);
    },
  );

  test("settings it cannot read are never reported as off", async () => {
    fs.writeFileSync(path.join(root, "Local State"), "{");
    expect((await switching("missing", pressed)).outcome).toEqual({
      state: "on",
      reason: "Chrome's Local State is not the JSON it should be",
      unconnected: false,
    });
  });
});

describe("the socket lists of each system", () => {
  const expected = [
    { clientPort: 50001, pid: 4711, name: "other task" },
    { clientPort: 50002, pid: 42, name: "mine" },
  ];

  test("lsof on macOS, which can list one socket under two descriptors", () => {
    const text =
      "p1\ncGoogle Chrome\nf7\nn127.0.0.1:9222\nTST=LISTEN\nTQR=0\nf8\nn127.0.0.1:9222->127.0.0.1:50001\nTST=ESTABLISHED\nf9\nn127.0.0.1:9222->127.0.0.1:50002\nTST=ESTABLISHED\n" +
      "p4711\ncother task\nf6\nn127.0.0.1:50001->127.0.0.1:9222\nTST=ESTABLISHED\nf7\nn127.0.0.1:50001->127.0.0.1:9222\nTST=ESTABLISHED\n" +
      "p42\ncmine\nf6\nn127.0.0.1:50002->127.0.0.1:9222\nTST=ESTABLISHED\np43\ncgone\nf6\nn127.0.0.1:50009->127.0.0.1:9222\nTST=CLOSE_WAIT\n";
    expect(clients(parseLsof(text), PORT)).toEqual(expected);
    expect(parseLsof(text)[0]).toEqual({
      listening: true,
      localPort: PORT,
      remotePort: 0,
      pid: 1,
      name: "Google Chrome",
    });
  });

  test("ss on Linux", () => {
    expect(clients(parseSs(listening() + OTHER + MINE), PORT)).toEqual(
      expected,
    );
  });

  test("PowerShell on Windows, with the WSL end from ss", () => {
    const windows =
      "Listen 9222 0 1 chrome\r\nEstablished 9222 50001 1 chrome\r\nEstablished 9222 50002 1 chrome\r\nTimeWait 9222 50003 0 Idle\r\nEstablished 50001 9222 4711 other task\r\n";
    const wsl = parseSs(MINE).filter((socket) => socket.remotePort === PORT);
    expect(clients([...parsePowerShell(windows), ...wsl], PORT)).toEqual(
      expected,
    );
  });

  test("a profile on a Windows drive is Windows' Chrome", () => {
    expect(profileAt("/mnt/c/Users/x/User Data", "linux").where).toBe(
      "windows",
    );
    expect(profileAt("/home/x/.config/google-chrome", "linux").where).toBe(
      "linux",
    );
    expect(profileAt("/mnt/c/x", "darwin").where).toBe("darwin");
  });
});

test("the inspect page is opened behind the user's tab, and asked again until it has loaded", async () => {
  const asked: Array<readonly [string, unknown]> = [];
  const values = ["loading", "pressed"];
  const call: Call = (method, params, sessionId) =>
    Effect.sync(() => {
      asked.push([method, sessionId ?? params]);
      return method === "Runtime.evaluate"
        ? { result: { type: "string", value: values.shift() } }
        : { targetId: "t", sessionId: "s" };
    });
  expect(await Effect.runPromise(pressOver(call))).toBe("pressed");
  expect(asked).toEqual([
    [
      "Target.createTarget",
      { url: "chrome://inspect/#remote-debugging", background: true },
    ],
    ["Target.attachToTarget", { targetId: "t", flatten: true }],
    ["Runtime.evaluate", "s"],
    ["Runtime.evaluate", "s"],
  ]);
});

describe.skipIf(!LISTS_SOCKETS)("the script, on real sockets", () => {
  const script = async (command: string) => {
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", SCRIPT, command, "--profile", root],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [status, stdout] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
    ]);
    return { status, stdout: stdout.trim() };
  };

  test("off switches the setting off over a connection of its own, and status then exits 0", async () => {
    const chrome = standInChrome(root);
    expect((await script("status")).status).toBe(1);
    expect(await script("off")).toEqual({
      status: 0,
      stdout:
        "remote debugging is off: read back as off, and the port refuses connections",
    });
    expect(chrome.savedOn()).toBe(false);
    expect((await script("status")).status).toBe(0);
  });

  test("off opens no connection while another one is open, and exits 3", async () => {
    const chrome = standInChrome(root);
    const other = await chrome.connect();
    try {
      const done = await script("off");
      expect(done.status).toBe(3);
      expect(done.stdout).toContain(`(process ${String(process.pid)})`);
      expect(chrome.called).toEqual([]);
      expect(chrome.savedOn()).toBe(true);
    } finally {
      other.close();
      await chrome.stop();
    }
  });
});
