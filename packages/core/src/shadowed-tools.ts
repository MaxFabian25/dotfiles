import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runTree } from "@dotfiles/platform";
import type { TreeResult } from "@dotfiles/platform";
import { Effect, Option, Schema } from "effect";
import { osErrorText } from "./portable.ts";
import { which } from "./which.ts";

class ShadowCheckError extends Schema.TaggedError<
  ShadowCheckError,
  { readonly brand: unique symbol }
>()("ShadowCheckError", {
  message: Schema.String,
}) {}

type Env = Readonly<Record<string, string | undefined>>;

const LOGIN_SHELL_SECONDS = 20;
const MISE_SECONDS = 20;
const VERSION_SECONDS = 10;
const TOOLS_SECONDS = 90;
/** What a login starts with, so that a pull from a timer and one from a terminal with mise's folders find the same. */
const SYSTEM_PATH = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
/** Printed before the environment, because a startup file can print lines of its own. */
const MARK = "dotfiles-login-environment";
/** This check only reads, but a mise shim or a rustup program that it or a startup file runs would install a missing
 * version. */
const NO_INSTALL = { MISE_AUTO_INSTALL: "false", RUSTUP_AUTO_INSTALL: "0" };

export interface ShadowCheckOptions {
  readonly home: string;
  readonly platform: NodeJS.Platform;
  readonly env: Env;
  /** The account's login shell, unless a test names another. */
  readonly loginShell?: string | undefined;
  readonly loginShellTimeoutSeconds?: number | undefined;
  readonly toolsTimeoutSeconds?: number | undefined;
}

interface ToolReport {
  readonly programs: ReadonlyArray<string>;
  readonly unchecked: ReadonlyArray<string>;
}

interface Copy {
  readonly name: string;
  /** What the device runs. */
  readonly runs: string;
  /** What the mise config chose. */
  readonly chosen: string;
  readonly by: "a new login shell" | "Docker";
  /** Why the path alone doesn't explain the difference. */
  readonly why?: string;
}

const decodeMiseEnv = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
  { onExcessProperty: "error" },
);
// oxlint-disable-next-line anti-slop/require-excess-property-error -- Docker's other settings, such as its logins, stay unread.
const decodeDockerConfig = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      cliPluginsExtraDirs: Schema.optional(
        Schema.NullOr(Schema.Array(Schema.String)),
      ),
    }),
  ),
  { onExcessProperty: "ignore" },
);

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

const errorText = (result: TreeResult) =>
  text(result.stderr).trim() || `exited ${String(result.exitCode)}`;

function realPath(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

/** The path, and where it leads when it is a link. */
function shown(file: string): string {
  const real = realPath(file);
  return real === file ? file : `${file} -> ${real}`;
}

function namesIn(folder: string): ReadonlyArray<string> {
  try {
    return fs.readdirSync(folder).sort();
  } catch {
    return [];
  }
}

function identical(a: string, b: string): boolean {
  try {
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
}

const run = (
  what: string,
  cmd: ReadonlyArray<string>,
  cwd: string,
  env: Env,
  timeoutSeconds: number,
) =>
  runTree({ cmd, cwd, env, timeoutSeconds, stopWithCaller: true }).pipe(
    Effect.catchTags({
      TreeTimeoutError: () =>
        new ShadowCheckError({
          message: `${what} did not finish within ${String(timeoutSeconds)} seconds, or a program that it left in the background still held its output`,
        }),
      TreeSpawnError: (error) =>
        new ShadowCheckError({
          message: `${what} did not start: ${error.message}`,
        }),
    }),
  );

/** Git reads both files and lets ~/.gitconfig win. */
function shadowedGitConfig(home: string): ReadonlyArray<string> {
  const first = path.join(home, ".gitconfig");
  const managed = path.join(home, ".config", "git", "config");
  return fs.existsSync(first) &&
    fs.existsSync(managed) &&
    realPath(first) !== realPath(managed)
    ? [
        `Git reads ${first} after ${managed}, so its settings win, and git config --global writes there. Move the settings you want to keep to the end of ${managed}, so that they still win. Change relative include paths among them, because Git reads those from the file's own folder. Then delete ${first}`,
      ]
    : [];
}

const loginEnvironment = Effect.fnUntraced(function* (
  options: ShadowCheckOptions,
  base: Env,
  shell: string,
) {
  const result = yield* run(
    `the login shell ${shell}`,
    [shell, "-l", "-c", `echo ${MARK}; env -0`],
    options.home,
    base,
    options.loginShellTimeoutSeconds ?? LOGIN_SHELL_SECONDS,
  );
  const output = text(result.stdout);
  const at = output.lastIndexOf(`${MARK}\n`);
  const env = Object.fromEntries(
    output
      .slice(at + MARK.length + 1)
      .split("\0")
      .flatMap((entry) => {
        const equals = entry.indexOf("=");
        return equals > 0
          ? [[entry.slice(0, equals), entry.slice(equals + 1)] as const]
          : [];
      }),
  );
  if (at === -1 || env["PATH"] === undefined) {
    return yield* new ShadowCheckError({
      message: `the login shell ${shell} gave no PATH: ${errorText(result)}`,
    });
  }
  return { ...env, PATH: env["PATH"] };
});

/** The environment that mise itself sets in the home folder. Its PATH order decides between two tools that offer the
 * same program, such as Node and npm. */
const miseEnvironment = Effect.fnUntraced(function* (
  mise: string,
  home: string,
  base: Env,
) {
  const result = yield* run(
    "mise env",
    [mise, "--cd", home, "env", "--json"],
    home,
    base,
    MISE_SECONDS,
  );
  const decoded = decodeMiseEnv(text(result.stdout));
  if (result.exitCode !== 0 || Option.isNone(decoded)) {
    return yield* new ShadowCheckError({
      message: `mise env: ${errorText(result)}`,
    });
  }
  return decoded.value;
});

/** Each program that the chosen tools offer, where mise finds it, and how many of them offer it. */
function chosenPrograms(searchPath: string) {
  const system = new Set(SYSTEM_PATH.split(":"));
  const programs = new Map<string, { file: string; offers: number }>();
  for (const folder of searchPath.split(":")) {
    if (folder === "" || system.has(folder)) {
      continue;
    }
    for (const name of namesIn(folder)) {
      const file = path.join(folder, name);
      const known = programs.get(name);
      if (which(file) === null) {
        continue;
      }
      if (known === undefined) {
        programs.set(name, { file, offers: 1 });
      } else {
        known.offers += 1;
      }
    }
  }
  return programs;
}

const dockerPluginFolders = Effect.fnUntraced(function* (home: string) {
  const config = path.join(home, ".docker", "config.json");
  const own = path.join(home, ".docker", "cli-plugins");
  const source = yield* Effect.try({
    try: () => (fs.existsSync(config) ? fs.readFileSync(config, "utf8") : "{}"),
    catch: (error) => new ShadowCheckError({ message: osErrorText(error) }),
  }).pipe(Effect.catch((error) => Effect.succeed(error)));
  const decoded =
    typeof source === "string" ? decodeDockerConfig(source) : Option.none();
  return Option.isSome(decoded)
    ? {
        folders: [...(decoded.value.cliPluginsExtraDirs ?? []), own],
        unchecked: [],
      }
    : {
        folders: [own],
        // The parser's own message could quote a login from the file.
        unchecked: [
          `the folders that ${config} names for Docker's plugins: ${typeof source === "string" ? "it holds no valid settings" : source.message}`,
        ],
      };
});

/** What the program answers to --version. Null when it fails or names no version. */
const versionOf = Effect.fnUntraced(function* (
  name: string,
  file: string,
  home: string,
  env: Env,
) {
  const result = yield* run(
    file,
    [file, name === "go" ? "version" : "--version"],
    home,
    // A startup file can have set these again.
    { ...env, ...NO_INSTALL },
    VERSION_SECONDS,
  ).pipe(Effect.option);
  if (Option.isNone(result) || result.value.exitCode !== 0) {
    return null;
  }
  const { stdout, stderr } = result.value;
  return (
    /\d+(?:\.\d+)+(?:[-+][\w.+-]+)?/u.exec(
      `${text(stdout)}\n${text(stderr)}`,
    )?.[0] ?? null
  );
});

const checkTools = Effect.fnUntraced(function* (options: ShadowCheckOptions) {
  const { home } = options;
  const { username, shell } = os.userInfo();
  const loginShell = options.loginShell ?? shell ?? "/bin/sh";
  const base = {
    HOME: home,
    USER: username,
    LOGNAME: username,
    SHELL: loginShell,
    TERM: "dumb",
    PATH: SYSTEM_PATH,
    ...NO_INSTALL,
  };
  const login = yield* loginEnvironment(options, base, loginShell);
  const find = (name: string, env: Env) =>
    which(name, { env, includeCurrentDirectory: false });
  const mise = find("mise", login) ?? find("mise", options.env);
  if (mise === null) {
    return yield* new ShadowCheckError({ message: "mise is not on PATH" });
  }
  const miseEnv = yield* miseEnvironment(mise, home, base);
  const chosenByName = chosenPrograms(miseEnv["PATH"] ?? "");
  const docker = yield* dockerPluginFolders(home);
  const unchecked: Array<string> = [...docker.unchecked];
  const programs: Array<string> = [];
  const copies: Array<Copy> = [];
  for (const [name, { file: chosen, offers }] of chosenByName) {
    const runs = find(name, login);
    if (runs === null) {
      continue;
    }
    const real = realPath(runs);
    const copy = { name, runs, chosen, by: "a new login shell" } as const;
    if (real === realPath(mise)) {
      // A shim runs what mise chose, but of two tools that offer a program it can run the other one's.
      if (offers > 1) {
        copies.push({ ...copy, why: "mise's shim takes another tool's copy" });
      }
    } else if (path.basename(real) === "rustup") {
      copies.push({
        ...copy,
        why: "rustup takes the version from RUSTUP_TOOLCHAIN or its default",
      });
    } else if (real !== realPath(chosen)) {
      copies.push(copy);
    }
  }
  // Docker takes the first copy of a plugin that exists, also when it can't run it, so a later one is unused.
  const taken = new Set<string>();
  for (const folder of docker.folders) {
    for (const name of namesIn(folder)) {
      const chosen = chosenByName.get(name)?.file;
      const runs = path.join(folder, name);
      if (chosen === undefined) {
        continue;
      }
      if (!fs.existsSync(runs)) {
        yield* Effect.try({
          try: () => fs.readlinkSync(runs),
          catch: (error) =>
            new ShadowCheckError({ message: osErrorText(error) }),
        }).pipe(
          Effect.match({
            onSuccess: (target) =>
              programs.push(
                `Docker's plugin ${runs} leads to ${target}, which is gone. The chosen copy is ${chosen}`,
              ),
            onFailure: ({ message }) =>
              unchecked.push(`Docker's plugin ${runs}: ${message}`),
          }),
        );
      } else if (!taken.has(name)) {
        taken.add(name);
        if (which(runs) === null) {
          programs.push(
            `Docker takes its plugin ${shown(runs)} first, but can't run it. The chosen copy is ${chosen}`,
          );
        } else if (
          ![realPath(mise), realPath(chosen)].includes(realPath(runs))
        ) {
          copies.push({ name, runs, chosen, by: "Docker" });
        }
      }
    }
  }
  const versions = yield* Effect.forEach(
    copies,
    (copy) =>
      Effect.all(
        {
          copy: Effect.succeed(copy),
          runs: versionOf(copy.name, copy.runs, home, login),
          chosen: versionOf(copy.name, copy.chosen, home, {
            ...login,
            ...miseEnv,
            PATH: `${miseEnv["PATH"] ?? ""}:${login.PATH}`,
          }),
        },
        { concurrency: 1 },
      ),
    { concurrency: 4 },
  );
  // One tool's programs come from one folder, so they share a line.
  const groups = Map.groupBy(versions, ({ copy }) =>
    [copy.by, path.dirname(copy.runs), path.dirname(copy.chosen)].join("\0"),
  );
  for (const group of groups.values()) {
    const readable = group.filter(
      ({ runs, chosen }) => runs !== null && chosen !== null,
    );
    const different = (readable.length > 0 ? readable : group).filter(
      ({ copy, runs, chosen }) =>
        runs !== chosen ||
        (runs === null && !identical(copy.runs, copy.chosen)),
    );
    const lead =
      different.find(
        ({ copy, chosen }) => chosen !== null && copy.chosen.includes(chosen),
      ) ?? different[0];
    if (lead === undefined) {
      continue;
    }
    const others = different
      .filter((other) => other !== lead)
      .map(({ copy }) => copy.name);
    const { copy } = lead;
    programs.push(
      `${copy.by} runs ${copy.name} ${lead.runs ?? "(version unknown)"} from ${shown(copy.runs)}, but the chosen version is ${lead.chosen ?? "(version unknown)"} at ${copy.chosen}${copy.why === undefined ? "" : ` (${copy.why})`}${others.length > 0 ? `. The same goes for ${others.join(", ")}` : ""}`,
    );
  }
  return { programs, unchecked } satisfies ToolReport;
});

/** What comes before the choices of a release on this device: a program that a new login shell or Docker runs in place of
 * the version in the mise config, and a ~/.gitconfig beside the managed Git config. It only reads. A tool that the
 * device turns off in ~/.config/mise/config.local.toml counts as not chosen. */
export const findShadowed = Effect.fn("findShadowed")(function* (
  options: ShadowCheckOptions,
) {
  const settings = shadowedGitConfig(options.home);
  if (
    options.platform === "win32" ||
    !fs.existsSync(path.join(options.home, ".config", "mise", "config.toml"))
  ) {
    return { settings, programs: [], unchecked: [] };
  }
  const notChecked = (reason: string): ToolReport => ({
    programs: [],
    unchecked: [reason],
  });
  const seconds = options.toolsTimeoutSeconds ?? TOOLS_SECONDS;
  const tools = yield* checkTools(options).pipe(
    Effect.timeoutOption(seconds * 1000),
    Effect.map(
      Option.getOrElse(() =>
        notChecked(`it took more than ${String(seconds)} seconds`),
      ),
    ),
    Effect.catch((error) => Effect.succeed(notChecked(error.message))),
    // A fault of the check itself must not stop the update.
    Effect.catchDefect((defect) =>
      Effect.succeed(notChecked(osErrorText(defect))),
    ),
  );
  return { settings, ...tools };
});
