import * as fs from "node:fs";
import {
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Option,
  Predicate,
  Result,
  Schema,
} from "effect";
import { isWslMachine } from "@dotfiles/platform";
import { jsonText } from "@dotfiles/platform/json";
import { Stdio } from "../../lib/cli.ts";
import { failStart, findProgram, Processes } from "../../lib/processes.ts";
import { onSignals } from "../../lib/signals.ts";
import { startScript } from "../../lib/start.ts";
import type { Environment } from "../../lib/start.ts";
import {
  asBoolean,
  asString,
  connect,
  DBusErrorReply,
  sessionBusAddress,
  unvariant,
} from "../lib/dbus-connection.ts";
import type { DBusConnection } from "../lib/dbus-connection.ts";
import { Variant } from "../lib/dbus-wire.ts";

const SERVICE = "org.freedesktop.secrets";
const DEFAULT = "/org/freedesktop/secrets/aliases/default";
const SCRIPT = import.meta.path;
const invocation = `bun --no-env-file --config=/dev/null ${SCRIPT}`;
export const COMMAND = `${invocation} unlock`;
const CHECK_LIMIT = Duration.seconds(30);

const serviceAdvice =
  "Run `systemctl --user start wsl-keyring-unlock.service`, then " +
  `run \`${invocation} check\` even if the service failed. Start Chrome only after check exits 0. ` +
  "If it says that the keyring is still locked, ask the user for its password in a private card. Run " +
  "`wsl-keyring-unlock store --from-card < FILE` with the card's file, delete the file even when the command failed, " +
  `and check again. Without such a card, ask the user to run \`${COMMAND}\` in a terminal on this machine and type ` +
  "the password, then check again. When the check fails for another reason, tell the user what it says.";

export const USAGE = `Refuse to start Chrome on the user's own profile while the keyring that holds its cookie key is locked. Linux only.

  bun --no-env-file --config=/dev/null chrome_keyring.mjs check
                                      exit 0 when the default keyring is unlocked; otherwise exit 1 and say how
                                      to unlock it
  bun --no-env-file --config=/dev/null chrome_keyring.mjs unlock
                                      for the user: ask for the keyring's password in this terminal and unlock it

Chrome on Linux encrypts cookies with a key it keeps in the desktop's default Secret Service keyring. Started while
that keyring is locked, it asks for an unlock, and when nobody answers it can't decrypt those cookies. Chrome 157
then deletes them, with every other cookie of the same site, as LoadCookiesForDomains in
net/extras/sqlite/sqlite_persistent_cookie_store.cc does, which signs the user out of every site. On WSL on
18 November 2026 an agent started the user's Chrome while the keyring was locked, the unlock prompt couldn't open,
and afterwards the profile's cookie file held only the 13 cookies made after that start.

\`unlock\` exists because on WSL the keyring's own prompt then failed with "cannot open display", so the user had no
other way to unlock it. It sends the password to gnome-keyring over the session bus, which only the user's own
processes reach, and never prints or stores it.
`;

export class KeyringError extends Schema.TaggedError<
  KeyringError,
  { readonly brand: unique symbol }
>()("KeyringError", { message: Schema.String }) {}

// Ctrl+C while the password is typed.
export class Interrupted extends Schema.TaggedError<
  Interrupted,
  { readonly brand: unique symbol }
>()("Interrupted", {}) {}

// What the busctl run answered, or why it could not run.
export type Asked =
  | {
      readonly kind: "answered";
      readonly stdout: string;
      readonly stderr: string;
    }
  | { readonly kind: "failed"; readonly error: string };

const BUSCTL = [
  "busctl",
  "--user",
  "get-property",
  SERVICE,
  DEFAULT,
  "org.freedesktop.Secret.Collection",
  "Locked",
] as const;

// Runs busctl to its end, for 30 seconds at most.
export const askBusctl = Effect.fnUntraced(function* (
  command: ReadonlyArray<string>,
  environment: Environment,
) {
  const unanswered = (error: string): Asked => ({ kind: "failed", error });
  const program = command[0] ?? "";
  const found = yield* findProgram(program, environment);
  if (found === undefined) {
    return unanswered(
      `[Errno 2] No such file or directory: ${jsonText(program)}`,
    );
  }
  const processes = yield* Processes;
  const ran = yield* Effect.result(
    failStart(
      processes.run(
        { cmd: [found, ...command.slice(1)], env: environment, stdin: "" },
        CHECK_LIMIT,
      ),
    ),
  );
  if (Result.isFailure(ran)) {
    return unanswered(ran.failure.message);
  }
  if (Option.isNone(ran.success)) {
    return unanswered(
      `Command ${jsonText(command)} timed out after 30 seconds`,
    );
  }
  const { stdout, stderr } = ran.success.value;
  const text = new TextDecoder();
  return {
    kind: "answered",
    stdout: text.decode(stdout),
    stderr: text.decode(stderr),
  } satisfies Asked;
});

const manualAdvice =
  "Ask the user to unlock the keyring by running " +
  `\`${COMMAND}\` in a terminal on this machine and typing its password, then run this again. Never unlock it ` +
  "yourself.";

export const refusal = (asked: Asked, advice = "") => {
  let state: string;
  if (asked.kind === "failed") {
    state = `could not ask the keyring whether it is locked (${asked.error})`;
  } else {
    const answer = asked.stdout.trim();
    if (answer === "b false") {
      return "";
    }
    state =
      answer === "b true"
        ? "the default keyring, which holds Chrome's cookie key, is locked"
        : `the keyring did not say whether it is locked (${(asked.stderr === "" ? asked.stdout : asked.stderr).trim().slice(-200)})`;
  }
  return (
    `${state}. Chrome started on the user's own profile now would delete every cookie it can't decrypt and ` +
    "sign the user out of every site, so it was not started. " +
    (advice || manualAdvice)
  );
};

// Reads one line from the terminal with echo off, as Python's getpass did, or from stdin with a warning when there
// is no terminal. The line comes back as bytes without its newline.
export interface Password {
  readonly read: (
    prompt: string,
  ) => Effect.Effect<Uint8Array, KeyringError | Interrupted, Stdio>;
}

const TERMINAL = "/dev/tty";

const stty = (...args: ReadonlyArray<string>) =>
  Effect.try({
    try: () =>
      Bun.spawnSync(["stty", ...args], {
        stdin: Bun.file(TERMINAL),
        stdout: "pipe",
        stderr: "ignore",
      })
        .stdout.toString()
        .trim(),
    catch: (cause) =>
      new KeyringError({ message: `stty could not start: ${String(cause)}` }),
  });

const failed = (cause: unknown) =>
  new KeyringError({
    message: cause instanceof Error ? cause.message : String(cause),
  });

// A terminal is opened, read and written without the FileSystem service, which names a position in the file each time.
// macOS refuses that for a terminal, with ENXIO. It stays open until the program ends, because Ctrl+C leaves a read
// behind, and on macOS closing the terminal waits for that read.
const opened = (file: string, flags: "r" | "r+") =>
  Effect.try({ try: () => fs.openSync(file, flags), catch: failed });

const readInto = (part: Uint8Array, fd: number) =>
  Effect.callback<number, KeyringError>((resume) => {
    fs.read(fd, part, 0, part.length, null, (error, count) => {
      resume(
        error === null ? Effect.succeed(count) : Effect.fail(failed(error)),
      );
    });
  });

const write = (text: string, fd: number) =>
  Effect.try({ try: () => fs.writeSync(fd, text), catch: failed });

// Reads one byte at a time, so that nothing after the line is taken, and wipes what it read.
const readLine = (from: number) =>
  Effect.suspend(() => {
    const parts: Array<Uint8Array> = [];
    return Effect.gen(function* () {
      for (;;) {
        const part = new Uint8Array(1);
        const count = yield* readInto(part, from);
        if (count === 0 && parts.length === 0) {
          return yield* new KeyringError({ message: "no password was given" });
        }
        if (count === 0 || part[0] === 0x0a) {
          return Uint8Array.from(parts, ([byte = 0]) => byte);
        }
        parts.push(part);
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          for (const part of parts) {
            part.fill(0);
          }
        }),
      ),
    );
  });

export const terminalPassword: Password = {
  read: (prompt) =>
    Effect.gen(function* () {
      const stdio = yield* Stdio;
      const tty = yield* Effect.option(opened(TERMINAL, "r+"));
      if (Option.isNone(tty)) {
        yield* stdio.err(`Warning: Password input may be echoed.\n${prompt}`);
        return yield* opened("/dev/fd/0", "r").pipe(
          Effect.flatMap(readLine),
          Effect.ensuring(stdio.err("\n")),
        );
      }
      const terminal = tty.value;
      // Ctrl+C while the password is typed puts the terminal's echo back before the command ends.
      const interrupted = yield* Deferred.make<never, Interrupted>();
      yield* onSignals(["SIGINT"], () => {
        Deferred.doneUnsafe(interrupted, Effect.fail(new Interrupted()));
      });
      yield* Effect.acquireRelease(
        Effect.tap(stty("-g"), () => stty("-echo")),
        (saved) =>
          stty(saved === "" ? "echo" : saved).pipe(
            Effect.andThen(write("\n", terminal)),
            Effect.ignore,
          ),
      );
      yield* write(prompt, terminal);
      return yield* Effect.raceFirst(
        readLine(terminal),
        Deferred.await(interrupted),
      );
    }).pipe(Effect.scoped),
};

const collectionLocked = (bus: DBusConnection, collection: string) =>
  Effect.gen(function* () {
    const [value] = yield* bus.call({
      destination: SERVICE,
      path: collection,
      interface: "org.freedesktop.DBus.Properties",
      member: "Get",
      signature: "ss",
      body: ["org.freedesktop.Secret.Collection", "Locked"],
    });
    return yield* asBoolean(yield* unvariant(value));
  });

export const unlock = (environment: Environment, password: Password) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    const outcome = yield* Effect.result(
      Effect.gen(function* () {
        const bus = yield* connect(yield* sessionBusAddress(environment));
        const service = {
          destination: SERVICE,
          path: "/org/freedesktop/secrets",
          interface: "org.freedesktop.Secret.Service",
        };
        const [alias] = yield* bus.call({
          ...service,
          member: "ReadAlias",
          signature: "s",
          body: ["default"],
        });
        const collection = yield* asString(alias);
        if (collection === "/") {
          return "chrome_keyring: there is no default keyring to unlock";
        }
        if (!(yield* collectionLocked(bus, collection))) {
          yield* stdio.out("the default keyring is already unlocked\n");
          return 0;
        }
        const [labelValue] = yield* bus.call({
          destination: SERVICE,
          path: collection,
          interface: "org.freedesktop.DBus.Properties",
          member: "Get",
          signature: "ss",
          body: ["org.freedesktop.Secret.Collection", "Label"],
        });
        const label = yield* asString(yield* unvariant(labelValue));
        const opened = yield* bus.call({
          ...service,
          member: "OpenSession",
          signature: "sv",
          body: ["plain", new Variant("s", "")],
        });
        const session = yield* asString(opened[1]);
        const secret = yield* password.read(
          `Password of the keyring "${label}": `,
        );
        const sent = yield* Effect.result(
          bus.call({
            destination: SERVICE,
            path: "/org/freedesktop/secrets",
            interface:
              "org.gnome.keyring.InternalUnsupportedGuiltRiddenInterface",
            member: "UnlockWithMasterPassword",
            signature: "o(oayays)",
            body: [
              collection,
              [session, new Uint8Array(0), secret, "text/plain"],
            ],
          }),
        ).pipe(Effect.ensuring(Effect.sync(() => secret.fill(0))));
        if (Result.isFailure(sent)) {
          const error = sent.failure;
          if (error instanceof DBusErrorReply) {
            return `chrome_keyring: the keyring stayed locked (${error.errorName}); check the password and run this again`;
          }
          return yield* error;
        }
        if (yield* collectionLocked(bus, collection)) {
          return "chrome_keyring: the keyring is still locked; was the password right?";
        }
        yield* stdio.out(`unlocked the keyring "${label}"\n`);
        return 0;
      }).pipe(Effect.scoped),
    );
    if (Result.isFailure(outcome)) {
      const error = outcome.failure;
      if (error instanceof Interrupted) {
        return 130;
      }
      return `chrome_keyring: ${"errorName" in error ? `${error.errorName}: ` : ""}${error.message}`;
    }
    return outcome.success;
  });

const recovery = Effect.fnUntraced(function* (
  environment: Environment,
  onWsl: Effect.Effect<boolean>,
) {
  const home = environment["HOME"];
  // A shared home can contain the unit on Linux hosts where its WSL condition fails.
  if (!home || !(yield* onWsl)) return "";
  const files = yield* FileSystem.FileSystem;
  const unit = `${home}/.config/systemd/user/wsl-keyring-unlock.service`;
  return yield* files.stat(unit).pipe(
    Effect.timeout(CHECK_LIMIT),
    Effect.match({
      onSuccess: (info) => (info.type === "File" ? serviceAdvice : ""),
      onFailure: (error) =>
        Predicate.isTagged(error, "PlatformError") &&
        Predicate.isTagged(error.reason, "NotFound")
          ? ""
          : `Could not check the unlock service (${error.message}). Check again before starting Chrome.`,
    }),
  );
});

// The program's exit: a status, or a message for stderr that exits 1, as Python's sys.exit(main()) took either.
export const main = (
  argv: ReadonlyArray<string>,
  environment: Environment,
  password: Password = terminalPassword,
  onWsl: Effect.Effect<boolean> = isWslMachine,
) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    let result: number | string;
    if (argv.length === 1 && argv[0] === "check") {
      const asked = yield* askBusctl(BUSCTL, environment);
      const reason = refusal(asked, yield* recovery(environment, onWsl));
      if (reason === "") {
        yield* stdio.out("the default keyring is unlocked\n");
        result = 0;
      } else {
        yield* stdio.err(`chrome_keyring: ${reason}\n`);
        result = 1;
      }
    } else if (argv.length === 1 && argv[0] === "unlock") {
      result = yield* unlock(environment, password);
    } else {
      const advice = yield* recovery(environment, onWsl);
      result = advice ? USAGE + "\nBefore starting Chrome: " + advice : USAGE;
    }
    if (typeof result === "string") {
      yield* stdio.err(`${result}\n`);
      return 1;
    }
    return result;
  });

if (import.meta.main) {
  startScript((argv, environment) => main(argv, environment));
}
