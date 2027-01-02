import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { runInNewContext } from "node:vm";
import { CdpClient } from "@dotfiles/platform";
import { makeTempDir, removeTempDir } from "@dotfiles/platform/testing";
import { Deferred, Effect, Fiber, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import {
  clients,
  DebuggingError,
  defaultProfile,
  finish,
  inTurn,
  parseLsof,
  parsePowerShell,
  parseSs,
  PRESS,
  pressOver,
  profileAt,
  switchOff,
} from "../src/browser-and-computer-use/lib/remote-debugging.ts";
import type {
  Call,
  Connection,
  SwitchOff,
} from "../src/browser-and-computer-use/lib/remote-debugging.ts";
import { main } from "../src/browser-and-computer-use/scripts/remote_debugging.ts";
import { recordingStdio } from "../src/lib/cli.ts";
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

// Programs that end well, each with the output given for its command.
const listing = (output: (cmd: ReadonlyArray<string>) => string) =>
  Layer.mock(Processes, {
    run: ({ cmd }) =>
      Effect.sync(() =>
        Option.some({
          status: 0,
          stdout: new TextEncoder().encode(output(cmd)),
          stderr: new Uint8Array(),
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
    fs.writeFileSync(path.join(root, "Local State"), "{}");
    expect((await switching("missing", pressed)).outcome).toEqual(off);
    save(false);
    expect(await switching("missing", pressed)).toEqual({
      outcome: off,
      presses: 0,
    });
  });

  test("a folder that holds no settings of Chrome's is never called off", async () => {
    expect((await switching("missing", pressed)).outcome).toEqual({
      state: "unknown",
      reason: "no Local State was found, so nothing was read",
    });
  });

  unix(
    "a setting that Chrome has not saved yet is not off while its port is open",
    async () => {
      running();
      save(false);
      expect((await switching(table(listening()))).outcome).toMatchObject({
        state: "on",
        unconnected: true,
      });
    },
  );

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

  unix("settings that are gone during the read-back are not off", async () => {
    running(1);
    const outcome = await readingBack(
      1,
      Effect.sync(() => {
        fs.rmSync(path.join(root, "Local State"));
        return "pressed";
      }),
    );
    expect(outcome.state === "on" && outcome.reason).toStartWith(
      "its settings show it on",
    );
  });

  test("settings that are gone after the edit of a closed Chrome are not off", async () => {
    save(true);
    const renaming = spyOn(fs, "renameSync").mockImplementation((from) => {
      fs.rmSync(from);
      fs.rmSync(path.join(root, "Local State"));
    });
    try {
      expect((await switching("missing")).outcome.state).toBe("on");
      expect(renaming).toHaveBeenCalled();
    } finally {
      renaming.mockRestore();
    }
  });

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

  unix(
    "a port that neither takes nor refuses a connection is not off",
    async () => {
      running();
      const hanging = spyOn(net, "createConnection").mockImplementation(
        () => new net.Socket(),
      );
      try {
        const outcome = await readingBack(
          PORT,
          Effect.sync(() => {
            save(false);
            return "pressed";
          }),
        );
        expect(outcome.state === "on" && outcome.reason).toStartWith(
          "its settings show it off and the port accepts connections",
        );
        expect(hanging).toHaveBeenCalled();
      } finally {
        hanging.mockRestore();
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

  test("a settings file that shows the setting in two places is left as it is", async () => {
    const file = path.join(root, "Local State");
    const setting = '"remote_debugging":{"user-enabled":true}';
    const before = `{"devtools":{${setting}},"other":{${setting}}}`;
    fs.writeFileSync(file, before);
    expect((await switching("missing")).outcome.state).toBe("on");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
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

  test.skipIf(process.platform === "win32")(
    "a closed Chrome's settings file keeps its mode",
    async () => {
      save(true);
      const file = path.join(root, "Local State");
      fs.chmodSync(file, 0o600);
      expect((await switching("missing")).outcome.state).toBe("off");
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    },
  );

  // A Chrome that starts during the edit reads the file before or after it, and later writes its own setting.
  for (const [moment, call, edited] of [
    ["before the new file is in place", "writeFileSync", false],
    ["as the new file is put in place", "renameSync", true],
  ] as const) {
    unix(`a Chrome that starts ${moment} is not called off`, async () => {
      save(true);
      const file = path.join(root, "Local State");
      const lock = path.join(root, "SingletonLock");
      const real: (...args: ReadonlyArray<never>) => void = fs[call];
      const starting = spyOn(fs, call).mockImplementation(
        (...args: ReadonlyArray<unknown>) => {
          Reflect.apply(real, fs, args);
          if (!fs.existsSync(lock)) {
            fs.symlinkSync(`host-${String(process.pid)}`, lock);
          }
        },
      );
      try {
        const { outcome } = await switching("missing");
        expect(outcome.state).toBe("on");
        expect(outcome.state === "on" && outcome.reason).toContain(
          "Chrome started meanwhile",
        );
        expect(
          fs.readFileSync(file, "utf8").includes('"user-enabled":false'),
        ).toBe(edited);
      } finally {
        starting.mockRestore();
      }
    });
  }

  unix(
    "a page that says off is not believed while the settings say on",
    async () => {
      running();
      expect(
        (await switching(table(listening() + MINE), Effect.succeed("off")))
          .outcome,
      ).toEqual({
        state: "on",
        reason: "Chrome's page shows it off and its settings show it on",
        unconnected: false,
      });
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

describe("switching on", () => {
  const file = () => path.join(root, "Local State");
  const switchingOn = async (
    answer: Answer | "missing" = "missing",
    ...more: ReadonlyArray<string>
  ) => {
    const stdio = recordingStdio();
    const status = await Effect.runPromise(
      main(["--profile", root, "on", ...more], {}).pipe(
        Effect.provide([stdio.layer, CdpClient.layer, answering(answer)]),
      ),
    );
    return { status, out: stdio.text("out"), err: stdio.text("err") };
  };

  test("in a closed Chrome only the setting changes, off puts the file back, and on twice is fine", async () => {
    save(false);
    const before = fs.readFileSync(file(), "utf8");
    for (let turn = 0; turn < 2; turn += 1) {
      const done = await switchingOn();
      expect(done.status).toBe(0);
      expect(done.out).toContain("which takes it over as it starts");
      expect(fs.readFileSync(file(), "utf8")).toBe(
        before.replace('"user-enabled":false', '"user-enabled":true'),
      );
    }
    expect((await switching("missing")).outcome.state).toBe("off");
    expect(fs.readFileSync(file(), "utf8")).toBe(before);
  });

  unix(
    "a running Chrome without an open port is left alone, and the page with the box is named",
    async () => {
      running();
      save(false);
      const before = fs.readFileSync(file(), "utf8");
      const done = await switchingOn(table(""));
      expect([done.status, done.out]).toEqual([1, ""]);
      expect(done.err).toContain("chrome://inspect/#remote-debugging");
      expect(fs.readFileSync(file(), "utf8")).toBe(before);
    },
  );

  unix("a running Chrome that takes connections is ready", async () => {
    running();
    const done = await switchingOn(
      table(
        process.platform === "darwin"
          ? `p${String(process.pid)}\ncchrome\nf7\nn127.0.0.1:${String(PORT)}\nTST=LISTEN\n`
          : listening(),
      ),
    );
    expect(done.status).toBe(0);
    expect(done.out).toContain("takes connections already");
  });

  test("a second word after the command is refused, and nothing changes", async () => {
    save(false);
    const before = fs.readFileSync(file(), "utf8");
    const done = await switchingOn("missing", "off");
    expect([done.status, done.out]).toEqual([2, ""]);
    expect(fs.readFileSync(file(), "utf8")).toBe(before);
  });

  test("a folder without the setting or without settings is not called on", async () => {
    const none = await switchingOn();
    expect([none.status, none.out]).toEqual([1, ""]);
    expect(none.err).toContain("no Local State was found");
    fs.writeFileSync(file(), "{}");
    const unset = await switchingOn();
    expect([unset.status, unset.out]).toEqual([1, ""]);
    expect(fs.readFileSync(file(), "utf8")).toBe("{}");
  });
});

describe("the Windows Chrome, from WSL", () => {
  const windowsChrome = (windows: string, wsl: string) => {
    save(true);
    fs.writeFileSync(path.join(root, "lockfile"), ""); // Chrome on Windows holds this file while it runs
    fs.writeFileSync(
      path.join(root, "DevToolsActivePort"),
      `${String(PORT)}\n/devtools/browser/x`,
    );
    return Effect.runPromise(
      switchOff({
        profile: { folder: root, where: "windows" },
        own: ({ pid }) => pid === 42,
        press: Effect.die("another task's connection would be cut"),
      }).pipe(
        Effect.provide(listing(([tool]) => (tool === "ss" ? wsl : windows))),
      ),
    );
  };
  const LISTENING = "Listen 127.0.0.1:9222 0.0.0.0:0 1 chrome\r\n";

  test("a running one is not edited as if it were closed, and a Windows program keeps it on", async () => {
    expect(
      await windowsChrome(
        `${LISTENING}Established 127.0.0.1:9222 127.0.0.1:50001 1 chrome\r\nEstablished 127.0.0.1:50001 127.0.0.1:9222 4711 other task\r\n`,
        "",
      ),
    ).toEqual({ state: "in-use", by: ["other task (process 4711)"] });
    expect(fs.readFileSync(path.join(root, "Local State"), "utf8")).toContain(
      '"user-enabled":true',
    );
  });

  test("a WSL program that only WSL lists keeps it on too", async () => {
    expect(await windowsChrome(LISTENING, OTHER)).toEqual({
      state: "in-use",
      by: ["other task (process 4711)"],
    });
  });

  test("it is off once Windows lists no listener, although the closed port never answers WSL", async () => {
    save(true);
    fs.writeFileSync(path.join(root, "lockfile"), "");
    fs.writeFileSync(
      path.join(root, "DevToolsActivePort"),
      `${String(PORT)}\n/devtools/browser/x`,
    );
    let open = true;
    const hanging = spyOn(net, "createConnection").mockImplementation(
      () => new net.Socket(),
    );
    try {
      const outcome = await Effect.runPromise(
        switchOff({
          profile: { folder: root, where: "windows" },
          own: ({ pid }) => pid === 42,
          press: Effect.sync(() => {
            open = false;
            save(false);
            return "pressed";
          }),
        }).pipe(
          Effect.provide(
            listing(([tool]) =>
              !open ? "" : tool === "ss" ? MINE : LISTENING,
            ),
          ),
        ),
      );
      expect(outcome).toEqual({
        state: "off",
        note: "read back as off, and the port refuses connections",
      });
    } finally {
      hanging.mockRestore();
    }
  });

  test("a program that listens on the same port number at another address is not taken for Chrome", async () => {
    expect(
      await windowsChrome(
        `Listen ::1:9222 :::0 99 other server\r\n${LISTENING}`,
        OTHER,
      ),
    ).toEqual({ state: "in-use", by: ["other task (process 4711)"] });
  });

  test("a client at another of the addresses that Chrome listens on keeps it on", async () => {
    expect(
      await windowsChrome(
        "Listen 0.0.0.0:9222 0.0.0.0:0 1 chrome\r\nEstablished 10.0.0.2:9222 10.0.0.3:50001 1 chrome\r\n",
        "",
      ),
    ).toEqual({ state: "in-use", by: ["an unknown program"] });
  });

  test("--windows reads the folder that Windows names", async () => {
    const folder = path.join(root, "Google/Chrome/User Data");
    fs.mkdirSync(folder, { recursive: true });
    save(true);
    fs.renameSync(
      path.join(root, "Local State"),
      path.join(folder, "Local State"),
    );
    const asked: Array<string> = [];
    const stdio = recordingStdio();
    const status = await Effect.runPromise(
      main(["--windows", "status"], {}).pipe(
        Effect.provide([
          stdio.layer,
          CdpClient.layer,
          listing((cmd) => {
            asked.push(cmd.at(-1) ?? "");
            return cmd[0] === "wslpath" ? `${root}\n` : "C:\\Local\r\n";
          }),
        ]),
      ),
    );
    expect(asked).toEqual(["echo %LOCALAPPDATA%", "C:\\Local"]);
    expect([status, stdio.text("out")]).toEqual([
      1,
      '{"saved":"on","chrome":"closed","port":"refuses connections","connections":[]}\n',
    ]);
  });
});

test("Google Chrome's folder on each system", () => {
  expect(defaultProfile("/home/x", {}, "darwin")).toEqual({
    folder: path.join("/home/x", "Library/Application Support/Google/Chrome"),
    where: "darwin",
  });
  expect(defaultProfile("/home/x", {}, "linux")).toEqual({
    folder: path.join("/home/x", ".config/google-chrome"),
    where: "linux",
  });
  expect(
    defaultProfile("/home/x", { XDG_CONFIG_HOME: "/config" }, "linux").folder,
  ).toBe(path.join("/config", "google-chrome"));
});

describe("one script at a time", () => {
  const own = ({ pid }: Connection) => pid === 42;
  const profile = () => ({ folder: root, where: "linux" }) as const;

  unix(
    "a script that leaves the setting on is not done until its own connection is gone",
    async () => {
      running();
      // The system lists the connection for two more looks after it was closed.
      const mine = [MINE, MINE, MINE];
      let gone = false;
      const outcome = await Effect.runPromise(
        finish({
          profile: profile(),
          own,
          press: pressed,
          end: Effect.void,
        }).pipe(
          Effect.provide(
            listing(() => {
              gone = mine.length === 0;
              return listening() + (mine.pop() ?? "") + OTHER;
            }),
          ),
        ),
      );
      expect(outcome.state).toBe("in-use");
      expect(gone).toBe(true);
    },
  );

  unix(
    "a connection that nobody approved ends first, so that it does not count as another task's",
    async () => {
      running();
      let open = true;
      const waiting = `ESTAB 0 0 127.0.0.1:${String(PORT)} 127.0.0.1:50003\n`;
      const outcome = await Effect.runPromise(
        finish({
          profile: profile(),
          own,
          end: Effect.sync(() => {
            open = false;
          }),
        }).pipe(
          Effect.provide(listing(() => listening() + (open ? waiting : ""))),
        ),
      );
      expect(outcome).toMatchObject({ state: "on", unconnected: true });
    },
  );

  test("a script whose turn does not come stops waiting after a minute, says so, and still ends its connection", async () => {
    save(true);
    let ends = 0;
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const taken = yield* Deferred.make<void>();
        const other = yield* Effect.forkChild(
          inTurn(
            profile(),
            Effect.andThen(Deferred.succeed(taken, undefined), Effect.never),
          ),
        );
        yield* Deferred.await(taken);
        const fiber = yield* Effect.forkChild(
          finish({
            profile: profile(),
            own,
            press: pressed,
            end: Effect.sync(() => {
              ends += 1;
            }),
          }),
        );
        while (fiber.pollUnsafe() === undefined) {
          yield* TestClock.adjust("5 seconds");
          yield* Effect.promise(() => Bun.sleep(1));
        }
        yield* Fiber.interrupt(other);
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide([answering("missing"), TestClock.layer()])),
    );
    expect(outcome).toEqual({
      state: "on",
      reason:
        "another script has been switching it off in this Chrome for 1m and is not done, so this one did not wait longer",
      unconnected: false,
    });
    expect(ends).toBe(1);
  });

  test("a system without that browser gets no folder for it", async () => {
    const folder = path.join(root, "none");
    const outcome = await Effect.runPromise(
      finish({
        profile: { folder, where: "linux" },
        own,
        end: Effect.void,
      }).pipe(Effect.provide(answering("missing"))),
    );
    expect(outcome.state).toBe("unknown");
    expect(fs.existsSync(folder)).toBe(false);
  });
});

describe("the socket lists of each system", () => {
  const CHROME = { host: "127.0.0.1", port: PORT };
  const expected = [
    { clientPort: 50001, pid: 4711, name: "other task" },
    { clientPort: 50002, pid: 42, name: "mine" },
  ];

  test("lsof on macOS, which can list one socket under two descriptors", () => {
    const text =
      "p1\ncGoogle Chrome\nf7\nn127.0.0.1:9222\nTST=LISTEN\nTQR=0\nf8\nn127.0.0.1:9222->127.0.0.1:50001\nTST=ESTABLISHED\nf9\nn127.0.0.1:9222->127.0.0.1:50002\nTST=ESTABLISHED\n" +
      "p4711\ncother task\nf6\nn127.0.0.1:50001->127.0.0.1:9222\nTST=ESTABLISHED\nf7\nn127.0.0.1:50001->127.0.0.1:9222\nTST=ESTABLISHED\n" +
      "p42\ncmine\nf6\nn127.0.0.1:50002->127.0.0.1:9222\nTST=ESTABLISHED\np43\ncgone\nf6\nn127.0.0.1:50009->127.0.0.1:9222\nTST=CLOSE_WAIT\n";
    expect(clients(parseLsof(text), CHROME)).toEqual(expected);
    expect(parseLsof(text)[0]).toEqual({
      listening: true,
      local: CHROME,
      remote: { host: "", port: 0 },
      pid: 1,
      name: "Google Chrome",
    });
  });

  test("ss on Linux", () => {
    expect(clients(parseSs(listening() + OTHER + MINE), CHROME)).toEqual(
      expected,
    );
    const mapped = OTHER.replaceAll("127.0.0.1", "[::ffff:127.0.0.1]");
    expect(clients(parseSs(mapped + MINE), CHROME)).toEqual(expected);
  });

  test("an address with its network interface", () => {
    for (const [text, host] of [
      ["[::]%lo", "::"],
      ["[::1%lo]", "::1"],
      ["127.0.0.1%lo", "127.0.0.1"],
    ] as const) {
      const [socket] = parseSs(`LISTEN 0 10 ${text}:9222 *:*\n`);
      expect(socket?.local).toEqual({ host, port: PORT });
    }
  });

  test.each([
    ["to that port of another computer", "10.0.0.2:50009", "10.0.0.3:9222"],
    ["from that port at another address", "10.0.0.2:9222", "10.0.0.3:22"],
  ])("a connection %s is not Chrome's", (_what, from, to) => {
    const other = `ESTAB 0 0 ${from} ${to} users:(("ssh",pid=7,fd=3))\n`;
    expect(clients(parseSs(other + MINE), CHROME)).toEqual(expected.slice(1));
  });

  test("a Chrome that listens at every address counts the clients of each", () => {
    const remote =
      'ESTAB 0 0 10.0.0.2:9222 10.0.0.3:50001 users:(("chrome",pid=1,fd=8))\n';
    for (const host of ["0.0.0.0", "*", "::"]) {
      expect(clients(parseSs(remote), { host, port: PORT })).toEqual([
        { clientPort: 50001, pid: undefined, name: "an unknown program" },
      ]);
    }
  });

  test("PowerShell on Windows, with the WSL end from ss", () => {
    const windows =
      "Listen 127.0.0.1:9222 0.0.0.0:0 1 chrome\r\nEstablished 127.0.0.1:9222 127.0.0.1:50001 1 chrome\r\nEstablished 127.0.0.1:9222 127.0.0.1:50002 1 chrome\r\nTimeWait 127.0.0.1:9222 127.0.0.1:50003 0 Idle\r\nEstablished 127.0.0.1:50001 127.0.0.1:9222 4711 other task\r\n";
    const wsl = parseSs(MINE).filter((socket) => socket.remote.port === PORT);
    expect(clients([...parsePowerShell(windows), ...wsl], CHROME)).toEqual(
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

test("a tab whose page never loads is closed again", async () => {
  const asked: Array<string> = [];
  const call: Call = (method, params) =>
    Effect.sync(() => {
      asked.push(method);
      if (method === "Target.closeTarget") {
        expect(params).toEqual({ targetId: "t" });
      }
      return method === "Runtime.evaluate"
        ? { result: { type: "string", value: "loading" } }
        : { targetId: "t", sessionId: "s" };
    });
  const answer = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(pressOver(call));
      while (fiber.pollUnsafe() === undefined) {
        yield* TestClock.adjust("1 second");
      }
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(answer).toBe("loading");
  expect(asked.at(-1)).toBe("Target.closeTarget");
});

describe("what runs in Chrome's page", () => {
  // Runs PRESS on a page whose box looks as `box` says after that many timers, and gives its answer, how often it
  // clicked and whether it closed the tab.
  const page = async (
    box: (ticks: number) => { checked: boolean; disabled?: boolean } | null,
    href = "chrome://inspect/#remote-debugging",
  ) => {
    let ticks = 0;
    let clicks = 0;
    let closed = false;
    const answer: unknown = await runInNewContext(PRESS, {
      location: { href },
      document: {
        querySelector: () => {
          const found = box(ticks);
          return found === null
            ? null
            : {
                ...found,
                click: () => {
                  clicks += 1;
                },
              };
        },
      },
      window: {
        close: () => {
          closed = true;
        },
      },
      setTimeout: (done: () => void) => {
        ticks += 1;
        queueMicrotask(done);
      },
    });
    return { answer, clicks, closed };
  };

  test("a ticked box is pressed once, also when Chrome ticks it a little late, and the tab closes itself", async () => {
    const done = { answer: "pressed", clicks: 1, closed: true };
    expect(await page(() => ({ checked: true }))).toEqual(done);
    expect(await page((ticks) => ({ checked: ticks > 20 }))).toEqual(done);
  });

  test("a box that stays unticked is off, and one that a policy holds is not pressed", async () => {
    const closed = { clicks: 0, closed: true };
    expect(await page(() => ({ checked: false }))).toEqual({
      answer: "off",
      ...closed,
    });
    expect(await page(() => ({ checked: true, disabled: true }))).toEqual({
      answer: "locked",
      ...closed,
    });
    expect(await page(() => null)).toEqual({ answer: "missing", ...closed });
  });

  test("another page is left alone", async () => {
    expect(await page(() => ({ checked: true }), "about:blank")).toEqual({
      answer: "loading",
      clicks: 0,
      closed: false,
    });
  });
});

describe.skipIf(!LISTS_SOCKETS)("the script, on real sockets", () => {
  const start = (file: string, ...args: ReadonlyArray<string>) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        path.join(path.dirname(SCRIPT), file),
        "--profile",
        root,
        ...args,
      ],
      { stdin: new Blob(["text"]), stdout: "pipe", stderr: "pipe" },
    );
    const done = Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]).then(([status, stdout, stderr]) => ({
      status,
      stdout: stdout.trim(),
      stderr,
    }));
    return { child, done };
  };
  const run = (...args: Parameters<typeof start>) => start(...args).done;
  const script = async (command: string) => {
    const { status, stdout } = await run("remote_debugging.ts", command);
    return { status, stdout };
  };

  type Command = readonly [string, ...Array<string>];
  const OFF: Command = ["remote_debugging.ts", "off"];
  const INSERT: Command = [
    "cdp_insert_text.ts",
    "--url-prefix",
    "https://example.com/",
    "--field",
    "x",
  ];

  test("off never says off for a folder without Chrome's settings, and names it", async () => {
    expect(await script("off")).toEqual({
      status: 1,
      stdout: `remote debugging may still be on in ${root}: no Local State was found, so nothing was read`,
    });
    const { status, stdout } = await script("status");
    expect(status).toBe(1);
    expect(stdout).toStartWith('{"saved":"unknown",');
  });

  test.each([
    ["off", "SIGTERM"],
    ["off", "SIGINT"],
    ["off", "SIGHUP"],
    ["a text", "SIGTERM"],
    ["a text", "SIGINT"],
    ["a text", "SIGHUP"],
  ] as const)(
    "%s stopped at the prompt by %s says that the setting is still on",
    async (what, signal) => {
      const command = what === "off" ? OFF : INSERT;
      const chrome = standInChrome(root, undefined, "unanswered");
      try {
        const { child, done } = start(...command);
        while (chrome.prompts() === 0) {
          await Bun.sleep(20);
        }
        child.kill(signal);
        const { status, stdout, stderr } = await done;
        expect(status).toBe(1);
        expect(stdout + stderr).toContain(`stopped by ${signal}`);
        expect(stdout + stderr).toContain("remote debugging is STILL ON");
        expect(chrome.savedOn()).toBe(true);
      } finally {
        await chrome.stop();
      }
    },
  );

  test("off reads the setting again when the user switched it off by hand at the prompt", async () => {
    const chrome = standInChrome(root, undefined, "unanswered");
    const { done } = start(...OFF);
    while (chrome.prompts() === 0) {
      await Bun.sleep(20);
    }
    save(false);
    await chrome.stop();
    const { status, stdout } = await done;
    expect(status).toBe(0);
    expect(stdout).toStartWith("remote debugging is off");
  });

  test("a text that is stopped once its connection was allowed still ends with the setting off", async () => {
    const chrome = standInChrome(root);
    chrome.silent.add("Target.getTargets");
    const { child, done } = start(...INSERT);
    while (!chrome.called.includes("Target.getTargets")) {
      await Bun.sleep(20);
    }
    child.kill("SIGTERM");
    const { status, stderr } = await done;
    expect(status).toBe(1);
    expect(stderr).toBe(
      `cdp_insert_text: remote debugging is off in ${root}: read back as off, and the port refuses connections\n` +
        "cdp_insert_text: signal: stopped by SIGTERM\n",
    );
    expect(chrome.savedOn()).toBe(false);
  });

  test("a text that is stopped once it was sent says that it may be in the field", async () => {
    const chrome = standInChrome(root, ["focused", "pressed"]);
    chrome.tabs.push({
      type: "page",
      url: "https://example.com/",
      targetId: "tab",
    });
    chrome.silent.add("Input.insertText");
    const { child, done } = start(...INSERT);
    while (!chrome.called.includes("Input.insertText")) {
      await Bun.sleep(20);
    }
    child.kill("SIGTERM");
    const { status, stderr } = await done;
    expect(status).toBe(1);
    expect(stderr).toContain("remote debugging is off");
    expect(stderr).toEndWith(
      "cdp_insert_text: the text may be in the field already, so read the field before you put it in again\n",
    );
  });

  test("a text whose reader has gone still ends with the setting off", async () => {
    const chrome = standInChrome(root);
    const child = Bun.spawn(
      [
        "/bin/sh",
        "-c",
        '"$@" | true',
        "sh",
        process.execPath,
        "--no-env-file",
        path.join(path.dirname(SCRIPT), INSERT[0]),
        "--profile",
        root,
        ...INSERT.slice(1),
      ],
      { stdin: new Blob(["text"]), stdout: "ignore", stderr: "pipe" },
    );
    expect(await new Response(child.stderr).text()).toBe(
      `cdp_insert_text: remote debugging is off in ${root}: read back as off, and the port refuses connections\n`,
    );
    expect(chrome.savedOn()).toBe(false);
  });

  test("off whose reader has gone still switches it off", async () => {
    const chrome = standInChrome(root);
    const child = Bun.spawn(
      [
        "/bin/sh",
        "-c",
        '"$@" 2>&1 | true',
        "sh",
        process.execPath,
        "--no-env-file",
        path.join(path.dirname(SCRIPT), OFF[0]),
        "--profile",
        root,
        ...OFF.slice(1),
      ],
      { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
    );
    await child.exited;
    expect(chrome.savedOn()).toBe(false);
  });

  test("signals that come while off switches the setting off don't end it", async () => {
    const chrome = standInChrome(root);
    const { child, done } = start(...OFF);
    while (!chrome.called.includes("Runtime.evaluate")) {
      await Bun.sleep(5);
    }
    child.kill("SIGTERM");
    await Bun.sleep(50);
    child.kill("SIGTERM");
    const { status, stdout } = await done;
    expect([status, stdout]).toEqual([
      0,
      `remote debugging is off in ${root}: read back as off, and the port refuses connections`,
    ]);
  });

  test("two of them at once raise one prompt and both end with it off", async () => {
    const chrome = standInChrome(root);
    const both = await Promise.all([script("off"), script("off")]);
    expect(both.map(({ status }) => status)).toEqual([0, 0]);
    expect(chrome.savedOn()).toBe(false);
    expect(chrome.prompts()).toBe(1);
  });

  test("two texts put in at once end with it off", async () => {
    const chrome = standInChrome(root);
    const both = await Promise.all([run(...INSERT), run(...INSERT)]);
    expect(both.map(({ stderr }) => stderr).join("")).toContain(
      `remote debugging is off in ${root}: read back as off`,
    );
    expect(chrome.savedOn()).toBe(false);
  });

  test("a script that was killed during its turn keeps nobody waiting", async () => {
    const chrome = standInChrome(root);
    const platform = path.resolve(import.meta.dir, "../../platform/src");
    const holder = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `import { Effect } from "effect";
import { inTurn } from ${JSON.stringify(path.resolve(path.dirname(SCRIPT), "../lib/remote-debugging.ts"))};
await Effect.runPromise(inTurn({ folder: ${JSON.stringify(root)}, where: "linux" }, Effect.andThen(Effect.sync(() => console.log("held")), Effect.sleep("1 minute"))));`,
      ],
      { cwd: platform, stdout: "pipe", stderr: "inherit" },
    );
    await holder.stdout.getReader().read();
    holder.kill("SIGKILL");
    await holder.exited;
    expect((await script("off")).status).toBe(0);
    expect(chrome.savedOn()).toBe(false);
  });

  test("off gives up after a Cancel, and asks once", async () => {
    const chrome = standInChrome(root, undefined, "cancelled");
    try {
      const done = await script("off");
      expect(done.status).toBe(1);
      expect(done.stdout).toContain("STILL ON");
      expect(chrome.prompts()).toBe(1);
    } finally {
      await chrome.stop();
    }
  });

  test("off switches the setting off over a connection of its own, and status then exits 0", async () => {
    const chrome = standInChrome(root);
    expect((await script("status")).status).toBe(1);
    expect(await script("off")).toEqual({
      status: 0,
      stdout: `remote debugging is off in ${root}: read back as off, and the port refuses connections`,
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
