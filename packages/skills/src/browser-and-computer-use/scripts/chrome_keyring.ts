import * as fs from "node:fs";
import { Duration, Effect, Option, Result, Schema } from "effect";
import { runScript, Stdio } from "../../lib/cli.ts";
import { repr, strip, tail } from "../../lib/py.ts";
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
export const COMMAND = `bun --no-env-file --config=/dev/null ${SCRIPT} unlock`;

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

const BUSCTL_LIMIT = Duration.seconds(30);

export class KeyringError extends Schema.TaggedError<
  KeyringError,
  { readonly brand: unique symbol }
>()("KeyringError", { message: Schema.String }) {}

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

// Runs busctl as Python's subprocess.run(timeout=30) did, with errors worded as Python's.
export const askBusctl = (
  command: ReadonlyArray<string>,
  environment: Readonly<Record<string, string | undefined>> | undefined,
): Effect.Effect<Asked> =>
  Effect.gen(function* () {
    const program = command[0] ?? "";
    const found =
      environment === undefined
        ? Bun.which(program)
        : Bun.which(program, { PATH: environment["PATH"] ?? "" });
    if (found === null) {
      return {
        kind: "failed",
        error: `[Errno 2] No such file or directory: ${repr(program)}`,
      } as const;
    }
    const started = Result.try(() =>
      Bun.spawn([found, ...command.slice(1)], {
        ...(environment === undefined ? {} : { env: environment }),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    if (Result.isFailure(started)) {
      const cause = started.failure;
      return {
        kind: "failed",
        error: cause instanceof Error ? cause.message : String(cause),
      } as const;
    }
    const child = started.success;
    const output = Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const exited = yield* Effect.timeoutOption(
      Effect.promise(() => child.exited),
      BUSCTL_LIMIT,
    );
    if (Option.isNone(exited)) {
      child.kill("SIGKILL");
      yield* Effect.promise(() => child.exited);
      return {
        kind: "failed",
        error: `Command ${repr([...command])} timed out after 30 seconds`,
      } as const;
    }
    const [stdout, stderr] = yield* Effect.promise(() => output);
    return { kind: "answered", stdout, stderr } as const;
  });

// "" when the default keyring is unlocked, else why Chrome must not start on the user's profile and the fix.
export const refusal = (asked: Asked) => {
  let state: string;
  if (asked.kind === "failed") {
    state = `could not ask the keyring whether it is locked (${asked.error})`;
  } else {
    const answer = strip(asked.stdout);
    if (answer === "b false") {
      return "";
    }
    state =
      answer === "b true"
        ? "the default keyring, which holds Chrome's cookie key, is locked"
        : `the keyring did not say whether it is locked (${tail(strip(asked.stderr === "" ? asked.stdout : asked.stderr), 200)})`;
  }
  return (
    `${state}. Chrome started on the user's own profile now would delete every cookie it can't decrypt and ` +
    "sign the user out of every site, so it was not started. Ask the user to unlock the keyring by running " +
    `\`${COMMAND}\` in a terminal on this machine and typing its password, then run this again. Never unlock it ` +
    "yourself."
  );
};

// Reads one line from the terminal with echo off, as Python's getpass did, or from stdin with a warning when there
// is no terminal. The line comes back as bytes without its newline.
export interface Password {
  readonly read: (prompt: string) => Effect.Effect<Uint8Array, KeyringError>;
}

const stty = (fd: number, ...args: ReadonlyArray<string>) =>
  Bun.spawnSync(["stty", ...args], {
    stdin: fd,
    stdout: "pipe",
    stderr: "ignore",
  });

const readLine = (fd: number) =>
  Effect.tryPromise({
    try: async (signal) => {
      const handle = await fs.promises.open(`/dev/fd/${String(fd)}`, "r");
      const parts: Array<Uint8Array> = [];
      try {
        for (;;) {
          signal.throwIfAborted();
          const chunk = new Uint8Array(1);
          const { bytesRead } = await handle.read(chunk, 0, 1, null);
          if (bytesRead === 0 || chunk[0] === 0x0a) {
            if (bytesRead === 0 && parts.length === 0) {
              throw new Error("no password was given");
            }
            break;
          }
          parts.push(chunk);
        }
      } finally {
        await handle.close();
      }
      const line = new Uint8Array(parts.length);
      parts.forEach((part, index) => {
        line[index] = part[0] ?? 0;
        part.fill(0);
      });
      return line;
    },
    catch: (error) =>
      new KeyringError({
        message: error instanceof Error ? error.message : String(error),
      }),
  });

export const terminalPassword: Password = {
  read: (prompt) =>
    Effect.gen(function* () {
      const tty = Result.try(() => fs.openSync("/dev/tty", "r+"));
      if (Result.isFailure(tty)) {
        fs.writeSync(2, `Warning: Password input may be echoed.\n${prompt}`);
        return yield* readLine(0).pipe(
          Effect.ensuring(Effect.sync(() => fs.writeSync(2, "\n"))),
        );
      }
      const fd = tty.success;
      const saved = stty(fd, "-g").stdout.toString().trim();
      const restore = () => {
        stty(fd, saved === "" ? "echo" : saved);
        fs.writeSync(fd, "\n");
      };
      // Ctrl+C while the password is typed puts the terminal's echo back before the command ends.
      const interrupted = () => {
        restore();
        process.exit(130);
      };
      process.once("SIGINT", interrupted);
      stty(fd, "-echo");
      fs.writeSync(fd, prompt);
      return yield* readLine(fd).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            process.removeListener("SIGINT", interrupted);
            restore();
            fs.closeSync(fd);
          }),
        ),
      );
    }),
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

export const unlock = (
  environment: Readonly<Record<string, string | undefined>>,
  password: Password,
) =>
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
      return `chrome_keyring: ${"errorName" in error ? `${error.errorName}: ` : ""}${error.message}`;
    }
    return outcome.success;
  });

// The program's exit: a status, or a message for stderr that exits 1, as Python's sys.exit(main()) took either.
export const main = (
  argv: ReadonlyArray<string>,
  environment: Readonly<Record<string, string | undefined>>,
  password: Password = terminalPassword,
) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio;
    let result: number | string;
    if (argv.length === 1 && argv[0] === "check") {
      const reason = refusal(yield* askBusctl(BUSCTL, environment));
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
      result = USAGE;
    }
    if (typeof result === "string") {
      yield* stdio.err(`${result}\n`);
      return 1;
    }
    return result;
  });

if (import.meta.main) {
  runScript(main(process.argv.slice(2), process.env));
}
