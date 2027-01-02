import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Effect, Fiber, Layer } from "effect";
import type { FileSystem } from "effect";
import { TestClock } from "effect/testing";
import { recordingStdio } from "../src/lib/cli.ts";
import type { Stdio } from "../src/lib/cli.ts";
import { Processes } from "../src/lib/processes.ts";
import {
  askBusctl,
  main,
  refusal,
} from "../src/browser-and-computer-use/scripts/chrome_keyring.ts";
import type { Password } from "../src/browser-and-computer-use/scripts/chrome_keyring.ts";
import { Variant } from "../src/browser-and-computer-use/lib/dbus-wire.ts";
import { fakeBus } from "./dbus-fake-bus.ts";

const SCRIPT = path.resolve(
  import.meta.dir,
  "../src/browser-and-computer-use/scripts/chrome_keyring.ts",
);
const unix = process.platform === "win32" ? test.skip : test;

// Runs an effect on this machine's files and programs, and gives what it wrote too.
const run = async <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Processes | Stdio>,
) => {
  const stdio = recordingStdio();
  const result = await Effect.runPromise(
    effect.pipe(
      Effect.provide(
        Layer.mergeAll(stdio.layer, BunFileSystem.layer, Processes.layer),
      ),
    ),
  );
  return { result, out: stdio.text("out"), err: stdio.text("err") };
};

const answered = (stdout: string, stderr = "") =>
  ({ kind: "answered", stdout, stderr }) as const;

describe("refusal", () => {
  test("allows an unlocked keyring", () => {
    expect(refusal(answered("b false\n"))).toBe("");
  });

  test("refuses a locked keyring and says how to unlock it", () => {
    const reason = refusal(answered("b true\n"));
    expect(reason).toContain("is locked");
    expect(reason).toContain(`${path.basename(SCRIPT)} unlock`);
    expect(reason).toContain(
      `bun --no-env-file --config=/dev/null ${SCRIPT} unlock`,
    );
    expect(reason).toContain("Never unlock it yourself");
  });

  test("refuses when the keyring does not answer", () => {
    expect(
      refusal(answered("", "Failed to get property Locked: Unknown object\n")),
    ).toContain("Unknown object");
    expect(
      refusal({
        kind: "failed",
        error: '[Errno 2] No such file or directory: "busctl"',
      }),
    ).toContain("could not ask the keyring");
  });
});

let folder = "";
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "keyring-test-"));
});
afterEach(() => {
  fs.rmSync(folder, { recursive: true, force: true });
});

// A busctl on PATH that records its arguments and XDG_RUNTIME_DIR, and answers `answer`.
const fakeBusctl = (answer: string, code = 0) => {
  const bin = path.join(folder, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, "busctl"),
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${folder}/args'\necho "$XDG_RUNTIME_DIR" > '${folder}/runtime'\necho '${answer}'\nexit ${String(code)}\n`,
  );
  fs.chmodSync(path.join(bin, "busctl"), 0o755);
  return { PATH: `${bin}:${process.env["PATH"] ?? ""}` };
};

describe("check", () => {
  unix("asks the default collection on the user bus", async () => {
    const environment = {
      ...fakeBusctl("b false"),
      XDG_RUNTIME_DIR: "/run/user/1000",
    };
    await run(
      askBusctl(
        [
          "busctl",
          "--user",
          "get-property",
          "org.freedesktop.secrets",
          "/org/freedesktop/secrets/aliases/default",
          "org.freedesktop.Secret.Collection",
          "Locked",
        ],
        environment,
      ),
    );
    const args = fs.readFileSync(path.join(folder, "args"), "utf8").split("\n");
    expect(args.slice(0, 3)).toEqual([
      "--user",
      "get-property",
      "org.freedesktop.secrets",
    ]);
    expect(args).toContain("/org/freedesktop/secrets/aliases/default");
    expect(fs.readFileSync(path.join(folder, "runtime"), "utf8")).toBe(
      "/run/user/1000\n",
    );
  });

  unix("exits 1 with the reason while locked", async () => {
    const done = await run(main(["check"], fakeBusctl("b true")));
    expect(done.result).toBe(1);
    expect(done.err).toContain("is locked");
    expect(done.err).toStartWith("chrome_keyring: the default keyring");
  });

  unix(
    "names the unlock service first and the user after it, only on WSL",
    async () => {
      const environment = { ...fakeBusctl("b true"), HOME: folder };
      const check = async (wsl: boolean) => {
        const done = await run(
          main(["check"], environment, undefined, Effect.succeed(wsl)),
        );
        expect(done.result).toBe(1);
        return done.err;
      };
      const byUser = await check(true);
      expect(byUser).toContain("Never unlock it yourself");

      const units = path.join(folder, ".config/systemd/user");
      fs.mkdirSync(units, { recursive: true });
      fs.writeFileSync(path.join(units, "wsl-keyring-unlock.service"), "");
      expect(await check(false)).toBe(byUser);

      const byService = await check(true);
      expect(byService).not.toContain("Never unlock it yourself");
      const order = [
        "`systemctl --user start wsl-keyring-unlock.service`",
        "check` even if the service failed",
        "still locked",
        "ask the user for its password in a private card",
        "`wsl-keyring-unlock store --from-card < FILE`",
        `${SCRIPT} unlock\` in a terminal`,
      ].map((part) => byService.indexOf(part));
      expect(order).not.toContain(-1);
      expect(order).toEqual(order.toSorted((a, b) => a - b));
    },
  );

  unix(
    "the installed check and help offer the unlock service only with its unit",
    () => {
      const env = { ...fakeBusctl("b true"), HOME: folder };
      const script = path.resolve(
        import.meta.dir,
        "../../../skills/browser-and-computer-use/scripts/chrome_keyring.mjs",
      );
      const runScript = (arg: string) => {
        const reply = Bun.spawnSync(
          [
            process.execPath,
            "--no-env-file",
            "--config=/dev/null",
            script,
            arg,
          ],
          { env },
        );
        expect(reply.exitCode).toBe(1);
        return reply.stderr.toString();
      };
      const start = "systemctl --user start wsl-keyring-unlock.service";
      expect(runScript("check")).toContain("Never unlock it yourself");
      expect(runScript("--help")).not.toContain(start);
      const units = path.join(folder, ".config/systemd/user");
      fs.mkdirSync(units, { recursive: true });
      fs.writeFileSync(path.join(units, "wsl-keyring-unlock.service"), "");
      if (
        !os.release().toLowerCase().includes("microsoft") ||
        fs.existsSync("/.dockerenv") ||
        fs.existsSync("/run/.containerenv")
      ) {
        expect(runScript("check")).toContain("Never unlock it yourself");
        expect(runScript("--help")).not.toContain(start);
        return;
      }
      for (const arg of ["check", "--help"]) {
        const reason = runScript(arg);
        expect(reason).toContain(start);
        expect(reason).toContain("wsl-keyring-unlock store");
        expect(reason).not.toContain("Never unlock it yourself");
      }
      expect(runScript("check")).toContain("chrome_keyring.mjs check");
      const unit = path.join(units, "wsl-keyring-unlock.service");
      fs.unlinkSync(unit);
      fs.symlinkSync(unit, unit);
      const unreadable = runScript("check");
      expect(unreadable).toContain("is locked");
      expect(unreadable).not.toContain(start);
      expect(unreadable).toContain("Could not check the unlock service");
    },
  );

  unix("exits 0 while unlocked", async () => {
    const done = await run(main(["check"], fakeBusctl("b false")));
    expect(done.result).toBe(0);
    expect(done.out).toBe("the default keyring is unlocked\n");
  });

  unix("a busctl that cannot start is a reason to refuse", async () => {
    const environment = fakeBusctl("b false");
    fs.writeFileSync(
      path.join(folder, "bin/busctl"),
      "#!/no-such-interpreter\n",
    );
    const done = await run(main(["check"], environment));
    expect(done.result).toBe(1);
    expect(done.err).toStartWith(
      "chrome_keyring: could not ask the keyring whether it is locked (ENOENT: no such file or directory",
    );
  });

  test("a missing busctl is named", async () => {
    const { result } = await run(
      askBusctl(["no-such-busctl-here"], { PATH: folder }),
    );
    expect(result).toEqual({
      kind: "failed",
      error: '[Errno 2] No such file or directory: "no-such-busctl-here"',
    });
  });

  test("other arguments print the usage and exit 1", async () => {
    const done = await run(main(["status"], {}));
    expect(done.result).toBe(1);
    expect(done.err).toStartWith("Refuse to start Chrome");
    expect(done.err).toEndWith("never prints or stores it.\n\n");
  });

  unix(
    "a busctl that times out fails closed instead of answering unlocked",
    async () => {
      const bin = path.join(folder, "bin-timeout");
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, "busctl"), "#!/bin/sh\nsleep 60\n");
      fs.chmodSync(path.join(bin, "busctl"), 0o755);
      const environment = { PATH: `${bin}:${process.env["PATH"] ?? ""}` };
      const { result: asked } = await run(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            askBusctl(["busctl", "--user", "get-property"], environment),
          );
          yield* Effect.yieldNow;
          yield* TestClock.adjust("31 seconds");
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(TestClock.layer())),
      );
      expect(asked.kind).toBe("failed");
      if (asked.kind === "failed") {
        expect(asked.error).toBe(
          'Command ["busctl","--user","get-property"] timed out after 30 seconds',
        );
      }
      expect(refusal(asked)).toContain("could not ask the keyring");
    },
  );
});

// A Secret Service on a stand-in session bus, whose default keyring opens with one password.
const keyring = (options: {
  locked: boolean;
  alias?: string;
  stayLocked?: boolean;
}) => {
  const sent: Array<string> = [];
  const state = { locked: options.locked, sent };
  const bus = fakeBus((call) => {
    switch (call.member) {
      case "ReadAlias":
        return {
          signature: "o",
          body: [options.alias ?? "/org/freedesktop/secrets/collection/login"],
        };
      case "Get":
        return call.body[1] === "Locked"
          ? { signature: "v", body: [new Variant("b", state.locked)] }
          : { signature: "v", body: [new Variant("s", "Login")] };
      case "OpenSession":
        return {
          signature: "vo",
          body: [new Variant("s", ""), "/org/freedesktop/secrets/session/s1"],
        };
      case "UnlockWithMasterPassword": {
        const secret = call.body[1];
        const given =
          Array.isArray(secret) && secret[2] instanceof Uint8Array
            ? new TextDecoder().decode(secret[2])
            : "";
        state.sent.push(given);
        if (given === "right") {
          if (!options.stayLocked) {
            state.locked = false;
          }
          return { signature: "", body: [] };
        }
        return {
          error: "org.freedesktop.DBus.Error.AccessDenied",
          message: "The password was invalid",
        };
      }
      default:
        return {
          error: "org.freedesktop.DBus.Error.UnknownMethod",
          message: call.member,
        };
    }
  });
  return { bus, state };
};

const typed = (text: string): Password => ({
  read: () => Effect.succeed(new TextEncoder().encode(text)),
});

const unlockWith = async (
  options: { locked: boolean; alias?: string; stayLocked?: boolean },
  password: string,
) => {
  const { bus, state } = keyring(options);
  try {
    const { result, ...written } = await run(
      main(
        ["unlock"],
        { DBUS_SESSION_BUS_ADDRESS: bus.address },
        typed(password),
      ),
    );
    return { status: result, ...written, state };
  } finally {
    bus.stop();
  }
};

// The stand-in bus listens on a Unix socket, and D-Bus is a Linux and macOS route.
describe.skipIf(process.platform === "win32")("unlock", () => {
  test("unlocks the default keyring with the typed password", async () => {
    const done = await unlockWith({ locked: true }, "right");
    expect(done).toMatchObject({
      status: 0,
      out: 'unlocked the keyring "Login"\n',
      err: "",
    });
    expect(done.state.sent).toEqual(["right"]);
  });

  test("a wrong password leaves it locked and says so", async () => {
    const done = await unlockWith({ locked: true }, "wrong");
    expect(done.status).toBe(1);
    expect(done.err).toBe(
      "chrome_keyring: the keyring stayed locked (org.freedesktop.DBus.Error.AccessDenied); check the password and run this again\n",
    );
  });

  test("unlock wipes the password buffer after the unlock call", async () => {
    for (const word of ["right", "wrong"]) {
      const { bus } = keyring({ locked: true });
      const buffer = new TextEncoder().encode(word);
      try {
        await run(
          main(
            ["unlock"],
            { DBUS_SESSION_BUS_ADDRESS: bus.address },
            { read: () => Effect.succeed(buffer) },
          ),
        );
        expect([...buffer]).toEqual(
          Array.from({ length: buffer.length }, () => 0),
        );
      } finally {
        bus.stop();
      }
    }
  });

  test("unlock re-reads Locked and fails when the keyring stayed locked", async () => {
    const done = await unlockWith({ locked: true, stayLocked: true }, "right");
    expect(done.status).toBe(1);
    expect(done.out).toBe("");
    expect(done.err).toBe(
      "chrome_keyring: the keyring is still locked; was the password right?\n",
    );
  });

  test("an unlocked keyring and a missing one ask for nothing", async () => {
    const open = await unlockWith({ locked: false }, "unused");
    expect(open).toMatchObject({
      status: 0,
      out: "the default keyring is already unlocked\n",
    });
    expect(open.state.sent).toEqual([]);
    const none = await unlockWith({ locked: true, alias: "/" }, "unused");
    expect(none.status).toBe(1);
    expect(none.err).toBe(
      "chrome_keyring: there is no default keyring to unlock\n",
    );
  });

  unix(
    "without a terminal it warns and reads the password from stdin",
    async () => {
      const { bus, state } = keyring({ locked: true });
      try {
        // A new session has no controlling terminal, so /dev/tty cannot open.
        const child = Bun.spawn(
          [process.execPath, "--no-env-file", SCRIPT, "unlock"],
          {
            env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: bus.address },
            stdin: new TextEncoder().encode("right\nnext line\n"),
            stdout: "pipe",
            stderr: "pipe",
            detached: true,
          },
        );
        const [out, err, status] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        expect({ out, err, status }).toEqual({
          out: 'unlocked the keyring "Login"\n',
          err: 'Warning: Password input may be echoed.\nPassword of the keyring "Login": \n',
          status: 0,
        });
        expect(state.sent).toEqual(["right"]);
      } finally {
        bus.stop();
      }
    },
  );

  // A made-up password typed into the script on a terminal of its own, whose settings are printed after it ended. The
  // script's own streams go elsewhere, because Bun puts back the settings of a terminal that it has as a stream.
  unix.each([
    { title: "Enter", keys: "right\n", status: 0, sent: ["right"] },
    { title: "Ctrl+C", keys: "rig\x03", status: 130, sent: [] },
  ])(
    "on a terminal the password isn't shown, and $title ends with the echo back on",
    async ({ keys, status, sent }) => {
      const { bus, state } = keyring({ locked: true });
      let shown = "";
      const after = async (text: string) => {
        while (!shown.includes(text)) {
          await Bun.sleep(20);
        }
      };
      try {
        const child = Bun.spawn(
          [
            "/bin/sh",
            "-c",
            'trap : INT; "$@" < /dev/null > /dev/null 2>&1; echo "status $?"; stty -a < /dev/tty; echo ended',
            "sh",
            process.execPath,
            "--no-env-file",
            SCRIPT,
            "unlock",
          ],
          {
            env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: bus.address },
            terminal: {
              data: (_terminal, bytes) => {
                shown += new TextDecoder().decode(bytes);
              },
            },
          },
        );
        await after('Password of the keyring "Login": ');
        child.terminal?.write(keys);
        await after("ended");
        await child.exited;
      } finally {
        bus.stop();
      }
      expect(shown).toContain(`status ${String(status)}\r\n`);
      expect(shown).not.toContain("rig");
      expect(shown).toMatch(/ echo /);
      expect(state.sent).toEqual([...sent]);
    },
  );
});
