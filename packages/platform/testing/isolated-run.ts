import { CString, dlopen, FFIType, read } from "bun:ffi";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Every test run gets a home folder of its own and only the variables listed here, so that it can neither change the
 * user's home folder nor see a secret of the session that starts it. Bun copies its environment when it starts:
 * os.homedir(), Bun.spawn() and workers ignore a later change to process.env. So the run starts again in a new process.
 *
 * As a preload (bunfig.toml), this file does that for a plain `bun test FILE`. A parallel run's workers can't start
 * again, and neither can a run on Windows, where Bun doesn't tell its own arguments. Those start with
 * `bun packages/platform/testing/isolated-run.ts test ...`, as `bun run test:paths FILE` does.
 */

const RUN_HOME = "TEST_RUN_HOME";

/** A variable that is missing here is missing in every test. Never add one that can hold a secret. */
export const ALLOWED = new Set([
  "CI",
  "COLORTERM",
  "FORCE_COLOR",
  "GITHUB_ACTIONS",
  "GITHUB_EVENT_NAME",
  "LANG",
  "LANGUAGE",
  "LOGNAME",
  "NO_COLOR",
  "PATH",
  "SHELL",
  "TERM",
  "TMPDIR",
  "TZ",
  "USER",
  // Windows
  "COMSPEC",
  "NUMBER_OF_PROCESSORS",
  "OS",
  "PATHEXT",
  "PROCESSOR_ARCHITECTURE",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "WINDIR",
]);

const allowed = (name: string) =>
  ALLOWED.has(process.platform === "win32" ? name.toUpperCase() : name) ||
  /^LC_[A-Z]+$/u.test(name);

type Env = Readonly<Record<string, string | undefined>>;

function isolatedEnv(session: Env, home: string): Env {
  const env = Object.fromEntries(
    Object.entries(session).filter(([name]) => allowed(name)),
  );
  // Windows spells it "Path".
  const PATH =
    Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  return {
    ...env,
    [PATH]: [path.join(home, ".vault-off"), env[PATH]].join(path.delimiter),
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    [RUN_HOME]: home,
    // Bun prints only failures to an agent, and the variables that tell it so are gone.
    ...(session["CLAUDECODE"] || session["AGENT"] ? { AGENT: "1" } : {}),
  };
}

const PREFIX = "dotfiles-test-home-";
const HOUR_MS = 3_600_000;

/** Removes what a run left behind when it was killed together with the process that cleans up after it. */
function sweep(tmp: string) {
  for (const name of fs.readdirSync(tmp)) {
    const pid = Number(new RegExp(`^${PREFIX}(\\d+)-`, "u").exec(name)?.[1]);
    if (!pid) continue;
    const dir = path.join(tmp, name);
    const made = fs.statSync(dir, { throwIfNoEntry: false })?.mtimeMs;
    if (made === undefined || Date.now() - made < HOUR_MS) continue;
    try {
      process.kill(pid, 0);
    } catch {
      remove(dir);
    }
  }
}

function remove(dir: string) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    process.stderr.write(
      `The run's home folder stays behind: ${String(error)}\n`,
    );
  }
}

/** Names another folder for what Bun translated. Only the tests of this file set it. */
const KEPT = "TEST_TRANSLATIONS";

/** A folder that only reads can still help, as long as it holds something. */
function isUseful(kept: string): boolean {
  try {
    fs.mkdirSync(kept, { recursive: true });
    fs.accessSync(kept, fs.constants.W_OK);
    return true;
  } catch {
    return fs.existsSync(kept) && fs.readdirSync(kept).length > 0;
  }
}

/**
 * Bun keeps translated TypeScript under the home folder, so each run would translate the same 300 files again. This
 * links that place to one folder for all runs. Bun finds an entry by the file's content and its own settings. The
 * folder isn't Bun's normal one, because a test could then change what an installed program runs. Without the link a
 * run is only slower, so an error here stops nothing. CI goes without: nothing empties the folder there.
 * The maintainer's nightly clean-up removes old entries.
 */
function linkTranslations(home: string) {
  if (process.platform === "win32" || process.env["CI"]) return;
  try {
    // plant.mjs starts runs with an empty HOME, and the account still names the real one.
    const kept =
      process.env[KEPT] ||
      path.join(os.userInfo().homedir, ".cache/test-translations/@t@");
    if (!isUseful(kept)) return;
    const places = [".bun/install/cache"];
    if (process.platform === "darwin") places.push("Library/Caches/bun");
    for (const place of places) {
      fs.mkdirSync(path.join(home, place), { recursive: true });
      fs.symlinkSync(kept, path.join(home, place, "@t@"));
    }
  } catch {
    // Bun then translates into the run's own home folder.
  }
}

function makeHome(): string {
  const tmp = fs.realpathSync(os.tmpdir());
  sweep(tmp);
  const home = fs.mkdtempSync(
    path.join(tmp, `${PREFIX}${String(process.pid)}-`),
  );
  const off = path.join(home, ".vault-off");
  fs.mkdirSync(off);
  for (const name of ["agent-op", "op"]) {
    fs.writeFileSync(
      path.join(off, name),
      `#!/bin/sh\necho "${name} is off in a test run. Give the test a stand-in." >&2\nexit 97\n`,
      { mode: 0o755 },
    );
  }
  linkTranslations(home);
  return home;
}

const NOTE =
  "\nThis run had a temporary home folder and only the variables in packages/platform/testing/isolated-run.ts. " +
  "A test that needs a file there writes it into os.homedir(), and gives a program that needs a key a stand-in.\n";

/** Runs Bun with these arguments, removes the home folder afterwards, and returns the exit status. */
async function run(args: ReadonlyArray<string>): Promise<number> {
  const inside = process.env[RUN_HOME] !== undefined;
  const home = inside ? undefined : makeHome();
  try {
    const child = Bun.spawn([process.execPath, "--no-env-file", ...args], {
      env: home === undefined ? process.env : isolatedEnv(process.env, home),
      stdio: ["inherit", "inherit", "inherit"],
    });
    for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
      process.on(signal, () => {
        child.kill(signal);
      });
    }
    // Bun adds 128 to the number of a signal that ended the child.
    const status = await child.exited;
    if (home !== undefined && status !== 0) process.stderr.write(NOTE);
    return status;
  } finally {
    if (home !== undefined) remove(home);
  }
}

/** The arguments that Bun itself got. process.argv in a test names only the test file. */
function ownArguments(): Array<string> | undefined {
  if (process.platform === "linux") {
    return fs
      .readFileSync("/proc/self/cmdline", "utf8")
      .split("\0")
      .slice(1, -1);
  }
  if (process.platform === "darwin") {
    const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
      _NSGetArgc: { returns: FFIType.ptr },
      _NSGetArgv: { returns: FFIType.ptr },
    });
    const argc = symbols._NSGetArgc();
    const argv = symbols._NSGetArgv();
    if (argc === null || argv === null) return undefined;
    const words = read.ptr(argv);
    return Array.from({ length: read.i32(argc) }, (_, index) =>
      new CString(read.ptr(words, index * 8)).toString(),
    ).slice(1);
  }
  return undefined;
}

/** Bun is already in the folder that --cwd names, and a relative one doesn't lead there a second time. */
function inThisFolder(args: ReadonlyArray<string>): Array<string> {
  let option: string | undefined;
  return args.map((arg) => {
    const before = option;
    // The word after these is a value, also when it looks like an option.
    option =
      before === undefined && /^(?:--cwd|-t|--test-name-pattern)$/u.test(arg)
        ? arg
        : undefined;
    if (before === "--cwd") return process.cwd();
    return before === undefined && arg.startsWith("--cwd=")
      ? `--cwd=${process.cwd()}`
      : arg;
  });
}

if (import.meta.main) {
  process.exit(await run(process.argv.slice(2)));
} else if (process.env[RUN_HOME] === undefined) {
  const args = ownArguments();
  if (args === undefined || args.includes("--test-worker")) {
    throw new Error(
      "This run would see your home folder and your session's secrets. Start it with: " +
        "bun run test:paths FILE...",
    );
  }
  process.exit(await run(inThisFolder(args)));
}
