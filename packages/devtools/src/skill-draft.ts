import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CString, FFIType, dlopen, ptr, read } from "bun:ffi";
import { which } from "@dotfiles/core";
import { Effect, Result, Schema } from "effect";
import type { CliIo } from "./stream-lines.ts";
import { defaultCliIo } from "./stream-lines.ts";

const MS_RDONLY = 1n;
const MS_NOSUID = 2n;
const MS_NODEV = 4n;
const MS_NOEXEC = 8n;
const MS_REMOUNT = 32n;
const MS_BIND = 4096n;

const CLONE_NEWNS = 0x00020000;
const CLONE_NEWUSER = 0x10000000;
const O_PATH = 0x00200000; // Linux x86_64 & aarch64 O_PATH
const PR_CAP_AMBIENT = 47;
const PR_CAP_AMBIENT_CLEAR_ALL = 4;

export class SkillDraftError extends Schema.TaggedError<
  SkillDraftError,
  { readonly brand: unique symbol }
>()("SkillDraftError", {
  message: Schema.String,
  exitCode: Schema.Finite,
}) {}

export interface SkillDraftArgs {
  readonly draft: string;
  readonly installed: ReadonlyArray<string>;
  readonly isNew: boolean;
  readonly command: ReadonlyArray<string>;
  readonly inNamespace: boolean;
}

export interface SkillDraftCopies {
  readonly copies: ReadonlyArray<string>;
  readonly searched: ReadonlyArray<string>;
}

/**
 * Extract the top-level `name:` field from a SKILL.md frontmatter block.
 * Returns `""` when frontmatter is absent or `name:` is missing or repeated.
 */
export function extractSkillName(text: string): string {
  const lines = text.split(/\r?\n/u);
  if (lines[0] !== "---") {
    return "";
  }
  const end = lines.indexOf("---", 1);
  if (end < 0) {
    return "";
  }
  const names: Array<string> = [];
  for (const line of lines.slice(1, end)) {
    if (line.startsWith("name:")) {
      names.push(line.slice("name:".length));
    }
  }
  const onlyName = names[0];
  if (names.length !== 1 || onlyName === undefined) {
    return "";
  }
  return onlyName.trim().replace(/^['"]+|['"]+$/gu, "");
}

/**
 * Return the three default installed SKILL.md locations for `name`:
 * Claude (`$CLAUDE_CONFIG_DIR` or `~/.claude`), `~/.agents`, and Codex (`$CODEX_HOME` or `~/.codex`).
 */
export function defaultDraftCopies(
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  homeDir: string = os.homedir(),
): ReadonlyArray<string> {
  const claude =
    env["CLAUDE_CONFIG_DIR"] !== undefined && env["CLAUDE_CONFIG_DIR"] !== ""
      ? env["CLAUDE_CONFIG_DIR"]
      : path.join(homeDir, ".claude");
  const codex =
    env["CODEX_HOME"] !== undefined && env["CODEX_HOME"] !== ""
      ? env["CODEX_HOME"]
      : path.join(homeDir, ".codex");
  return [claude, path.join(homeDir, ".agents"), codex].map((root) =>
    path.join(root, "skills", name, "SKILL.md"),
  );
}

function isFileSafe(targetPath: string): boolean {
  try {
    return fs.statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

function isDirSafe(targetPath: string): boolean {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function lexistsSafe(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function sameFile(a: string, b: string): boolean {
  try {
    const statA = fs.statSync(a);
    const statB = fs.statSync(b);
    return statA.dev === statB.dev && statA.ino === statB.ino;
  } catch {
    return false;
  }
}

export function resolveDraftCopies(
  args: Pick<SkillDraftArgs, "draft" | "installed" | "isNew">,
  draftBytes: Uint8Array,
  env: Readonly<Record<string, string | undefined>> = process.env,
  homeDir: string = os.homedir(),
): Effect.Effect<SkillDraftCopies, SkillDraftError> {
  if (args.installed.length > 0) {
    const missing = args.installed.filter((p) => !isFileSafe(p));
    if (missing.length > 0) {
      return Effect.fail(
        new SkillDraftError({
          exitCode: 1,
          message: `--installed names no file at ${missing.join(", ")}`,
        }),
      );
    }
    return Effect.succeed({ copies: args.installed, searched: [] });
  }

  const decoded = new TextDecoder("utf-8").decode(draftBytes);
  const name = extractSkillName(decoded);
  if (
    name.length === 0 ||
    name.includes("/") ||
    name.includes("\0") ||
    name === "." ||
    name === ".."
  ) {
    return Effect.fail(
      new SkillDraftError({
        exitCode: 1,
        message: `The draft ${args.draft} needs a name: line in its frontmatter that names a skill folder.`,
      }),
    );
  }

  const searched = defaultDraftCopies(name, env, homeDir);
  const existing = searched.filter((p) => isFileSafe(p));

  if (args.isNew) {
    if (existing.length > 0) {
      return Effect.fail(
        new SkillDraftError({
          exitCode: 1,
          message: `The skill ${name} is installed at ${existing.join(", ")}. Drop --new to measure the draft in place of the installed copies.`,
        }),
      );
    }
    // Not <codex home>/skills, because Codex reads ~/.agents/skills too and would list the skill twice.
    const candidateRoots = searched.slice(0, 2);
    const copies = candidateRoots.filter((p) =>
      isDirSafe(path.dirname(path.dirname(p))),
    );
    if (copies.length === 0) {
      const folders = candidateRoots
        .map((p) => path.dirname(path.dirname(p)))
        .join(" and ");
      return Effect.fail(
        new SkillDraftError({
          exitCode: 1,
          message: `--new adds the skill to ${folders}, and neither folder exists.`,
        }),
      );
    }
    const taken = copies
      .map((p) => path.dirname(p))
      .filter((dir) => lexistsSafe(dir));
    if (taken.length > 0) {
      return Effect.fail(
        new SkillDraftError({
          exitCode: 1,
          message: `${taken.join(", ")} exists without a SKILL.md, so --new cannot add the skill ${name} there.`,
        }),
      );
    }
    return Effect.succeed({ copies, searched });
  }

  if (existing.length === 0) {
    return Effect.fail(
      new SkillDraftError({
        exitCode: 1,
        message: `The skill ${name} is installed at none of ${searched.join(", ")}. A plugin's copy needs --installed PATH, and a skill that is not installed yet needs --new.`,
      }),
    );
  }
  return Effect.succeed({ copies: existing, searched });
}

export function draftDifference(
  targetPath: string,
  draftBytes: Uint8Array,
): string {
  try {
    const actual = fs.readFileSync(targetPath);
    if (Buffer.compare(actual, draftBytes) === 0) {
      return "";
    }
    return "held other text";
  } catch (error) {
    return `could not be read (${error instanceof Error ? error.message : String(error)})`;
  }
}

export function parseSkillDraftArgs(
  argv: ReadonlyArray<string>,
): SkillDraftArgs | { readonly error: string } {
  const splitIndex = argv.indexOf("--");
  const head = splitIndex >= 0 ? argv.slice(0, splitIndex) : argv;
  const command = splitIndex >= 0 ? argv.slice(splitIndex + 1) : [];

  const positionals: Array<string> = [];
  const installed: Array<string> = [];
  let isNew = false;
  let inNamespace = false;

  for (let i = 0; i < head.length; i += 1) {
    const arg = head[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--installed") {
      const raw = head[i + 1];
      if (raw === undefined) {
        return {
          error:
            "usage: skill-draft DRAFT_SKILL.md [--installed PATH ... | --new] -- COMMAND [ARG ...]\n--installed requires a path",
        };
      }
      installed.push(raw);
      i += 1;
    } else if (arg.startsWith("--installed=")) {
      installed.push(arg.slice("--installed=".length));
    } else if (arg === "--new") {
      isNew = true;
    } else if (arg === "--__in-namespace") {
      inNamespace = true;
    } else if (arg.startsWith("-")) {
      return {
        error: `usage: skill-draft DRAFT_SKILL.md [--installed PATH ... | --new] -- COMMAND [ARG ...]\nUnknown option: ${arg}`,
      };
    } else {
      positionals.push(arg);
    }
  }

  if (installed.length > 0 && isNew) {
    return {
      error:
        "usage: skill-draft DRAFT_SKILL.md [--installed PATH ... | --new] -- COMMAND [ARG ...]\nargument --new: not allowed with argument --installed",
    };
  }
  const draft = positionals[0];
  if (positionals.length !== 1 || draft === undefined) {
    return {
      error:
        "usage: skill-draft DRAFT_SKILL.md [--installed PATH ... | --new] -- COMMAND [ARG ...]",
    };
  }
  if (command.length === 0) {
    return {
      error:
        "usage: skill-draft DRAFT_SKILL.md [--installed PATH ... | --new] -- COMMAND [ARG ...]\nput -- and the command to run after the draft",
    };
  }
  return {
    draft,
    installed,
    isNew,
    command,
    inNamespace,
  };
}

interface LinuxLibc {
  readonly unshare: (flags: number) => number;
  readonly mount: (
    source: Buffer | null,
    target: Buffer,
    fstype: Buffer | null,
    flags: bigint,
    data: Buffer | null,
  ) => number;
  readonly statvfsFlags: (target: string) => bigint;
  readonly openPath: (target: string) => number;
  readonly closeFd: (fd: number) => number;
  readonly clearAmbientCaps: () => void;
  readonly errno: () => number;
  readonly strerror: (errnum: number) => string;
}

function loadLinuxLibc(): LinuxLibc {
  const lib = dlopen("libc.so.6", {
    unshare: { args: [FFIType.i32], returns: FFIType.i32 },
    mount: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr],
      returns: FFIType.i32,
    },
    statvfs: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    open: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
    prctl: {
      args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
      returns: FFIType.i32,
    },
    __errno_location: { args: [], returns: FFIType.ptr },
    strerror: { args: [FFIType.i32], returns: FFIType.ptr },
  });

  const getErrno = (): number => {
    const loc = lib.symbols.__errno_location();
    return loc === null ? 0 : read.i32(loc, 0);
  };

  const getStrerror = (errnum: number): string => {
    const strPtr = lib.symbols.strerror(errnum);
    return strPtr === null
      ? `errno ${String(errnum)}`
      : new CString(strPtr).toString();
  };

  return {
    unshare: (flags) => lib.symbols.unshare(flags),
    mount: (source, target, fstype, flags, data) =>
      lib.symbols.mount(
        source === null ? null : ptr(source),
        ptr(target),
        fstype === null ? null : ptr(fstype),
        flags,
        data === null ? null : ptr(data),
      ),
    statvfsFlags: (target) => {
      const buf = new BigUint64Array(16);
      const targetBuf = Buffer.from(`${target}\0`);
      const rc = lib.symbols.statvfs(ptr(targetBuf), ptr(buf));
      if (rc !== 0) {
        const err = getErrno();
        throw new SkillDraftError({
          exitCode: 1,
          message: `statvfs(${target}) failed: ${getStrerror(err)}`,
        });
      }
      // On 64-bit Linux (x86_64 & aarch64), struct statvfs.f_flag is at index 9 (byte offset 72).
      return buf[9] ?? 0n;
    },
    openPath: (target) => {
      const targetBuf = Buffer.from(`${target}\0`);
      const fd = lib.symbols.open(ptr(targetBuf), O_PATH);
      if (fd < 0) {
        const err = getErrno();
        throw new SkillDraftError({
          exitCode: 1,
          message: `open(${target}) failed: ${getStrerror(err)}`,
        });
      }
      return fd;
    },
    closeFd: (fd) => lib.symbols.close(fd),
    clearAmbientCaps: () => {
      lib.symbols.prctl(
        PR_CAP_AMBIENT,
        BigInt(PR_CAP_AMBIENT_CLEAR_ALL),
        0n,
        0n,
        0n,
      );
    },
    errno: getErrno,
    strerror: getStrerror,
  };
}

function cstr(value: string): Buffer {
  return Buffer.from(`${value}\0`);
}

function linuxMount(
  libc: LinuxLibc,
  step: string,
  target: string,
  source: string | null,
  fstype: string | null,
  flags: bigint,
  data: string | null,
): void {
  const rc = libc.mount(
    source === null ? null : cstr(source),
    cstr(target),
    fstype === null ? null : cstr(fstype),
    flags,
    data === null ? null : cstr(data),
  );
  if (rc !== 0) {
    const err = libc.errno();
    throw new SkillDraftError({
      exitCode: 1,
      message: `The kernel refused ${step}: ${libc.strerror(err)}`,
    });
  }
}

function bindReadOnly(
  libc: LinuxLibc,
  draftPath: string,
  targetPath: string,
): void {
  linuxMount(
    libc,
    `to bind ${draftPath} over ${targetPath}`,
    targetPath,
    draftPath,
    null,
    MS_BIND,
    null,
  );
  const kept =
    libc.statvfsFlags(targetPath) & (MS_NOSUID | MS_NODEV | MS_NOEXEC);
  linuxMount(
    libc,
    `to make the bind over ${targetPath} read-only`,
    targetPath,
    null,
    null,
    MS_REMOUNT | MS_BIND | MS_RDONLY | kept,
    null,
  );
}

function addEmptyFileWithOverlay(libc: LinuxLibc, targetPath: string): void {
  const folder = path.dirname(path.dirname(targetPath));
  const lowerFd = libc.openPath(folder);
  try {
    linuxMount(
      libc,
      `to mount a tmpfs on ${folder}`,
      folder,
      "tmpfs",
      "tmpfs",
      0n,
      null,
    );
    fs.mkdirSync(path.join(folder, "upper"));
    fs.mkdirSync(path.join(folder, "work"));
    const options = `lowerdir=/proc/self/fd/${String(lowerFd)},upperdir=${folder}/upper,workdir=${folder}/work`;
    linuxMount(
      libc,
      `to mount an overlay on ${folder}`,
      folder,
      "overlay",
      "overlay",
      0n,
      options,
    );
    try {
      fs.mkdirSync(path.dirname(targetPath));
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? error.code
          : undefined;
      if (code === "EEXIST") {
        throw new SkillDraftError({
          exitCode: 1,
          message: `${path.dirname(targetPath)} exists, though the checks did not find it, so --new cannot add the skill there. Run the tool again, without --new if the skill is installed now.`,
        });
      }
      throw error;
    }
    fs.writeFileSync(targetPath, "");
  } finally {
    libc.closeFd(lowerFd);
  }
}

const SIGNAL_NUMBERS: Readonly<Record<string, number>> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGKILL: 9,
  SIGTERM: 15,
};

function signalCodeToExit(
  sig: string | number | null,
  fallback: number,
): number {
  if (sig === null) {
    return fallback;
  }
  if (typeof sig === "number") {
    return 128 + sig;
  }
  return 128 + (SIGNAL_NUMBERS[sig] ?? 15);
}

function enterNamespaceInProcess(libc: LinuxLibc): string | null {
  const uid = process.getuid ? process.getuid() : 0;
  const gid = process.getgid ? process.getgid() : 0;
  const rc = libc.unshare(CLONE_NEWUSER | CLONE_NEWNS);
  if (rc !== 0) {
    const err = libc.errno();
    return `The kernel refused a private user and mount namespace: ${libc.strerror(err)}`;
  }
  try {
    fs.writeFileSync("/proc/self/setgroups", "deny");
    fs.writeFileSync("/proc/self/uid_map", `${String(uid)} ${String(uid)} 1`);
    fs.writeFileSync("/proc/self/gid_map", `${String(gid)} ${String(gid)} 1`);
    return null;
  } catch (error) {
    return `The kernel refused a private user and mount namespace: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function applyMountsInProcess(
  libc: LinuxLibc,
  draftPath: string,
  copies: ReadonlyArray<string>,
  isNew: boolean,
): string | null {
  try {
    const overlaid = new Set<string>();
    for (const copyPath of copies) {
      const folder = fs.realpathSync(path.dirname(path.dirname(copyPath)));
      if (isNew && !overlaid.has(folder)) {
        addEmptyFileWithOverlay(libc, copyPath);
        overlaid.add(folder);
      }
      bindReadOnly(libc, draftPath, copyPath);
    }
    if (isNew) {
      process.chdir(process.cwd());
    }
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function runWithForwardedSignals(
  command: ReadonlyArray<string>,
  beforeSpawn?: () => void,
): Promise<{ readonly status: number } | { readonly spawnError: string }> {
  const earlySignals: Array<NodeJS.Signals> = [];
  let childProc: Bun.Subprocess<"inherit", "inherit", "inherit"> | null = null;
  const onTerm = (): void => {
    if (childProc !== null) {
      try {
        childProc.kill("SIGTERM");
      } catch {
        // already exited
      }
    } else {
      earlySignals.push("SIGTERM");
    }
  };
  const onHup = (): void => {
    if (childProc !== null) {
      try {
        childProc.kill("SIGHUP");
      } catch {
        // already exited
      }
    } else {
      earlySignals.push("SIGHUP");
    }
  };
  const onInt = (): void => {};

  process.on("SIGTERM", onTerm);
  process.on("SIGHUP", onHup);
  process.on("SIGINT", onInt);

  try {
    beforeSpawn?.();
    let spawned: Bun.Subprocess<"inherit", "inherit", "inherit">;
    try {
      spawned = Bun.spawn([...command], {
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      });
      childProc = spawned;
    } catch (error) {
      return {
        spawnError: error instanceof Error ? error.message : String(error),
      };
    }
    for (const sig of earlySignals) {
      try {
        spawned.kill(sig);
      } catch {
        // already exited
      }
    }
    const exitCode = await spawned.exited;
    return { status: signalCodeToExit(spawned.signalCode, exitCode) };
  } finally {
    process.off("SIGTERM", onTerm);
    process.off("SIGHUP", onHup);
    process.off("SIGINT", onInt);
  }
}

export const runSkillDraftCli = Effect.fn("runSkillDraftCli")(function* (
  argv: ReadonlyArray<string>,
  io: CliIo = defaultCliIo,
  env: Readonly<Record<string, string | undefined>> = process.env,
  homeDir: string = os.homedir(),
) {
  const parsed = parseSkillDraftArgs(argv);
  if ("error" in parsed) {
    io.stderr(`${parsed.error}\n`);
    return 2;
  }

  const readDraft = yield* Effect.try({
    try: () => fs.readFileSync(parsed.draft),
    catch: (error) =>
      new SkillDraftError({
        exitCode: 1,
        message: `Cannot read the draft ${parsed.draft}: ${error instanceof Error ? error.message : String(error)}`,
      }),
  }).pipe(Effect.result);
  if (Result.isFailure(readDraft)) {
    io.stderr(`${readDraft.failure.message}\n`);
    return readDraft.failure.exitCode;
  }
  const draftBytes = readDraft.success;

  const resolved = yield* Effect.result(
    resolveDraftCopies(parsed, draftBytes, env, homeDir),
  );
  if (Result.isFailure(resolved)) {
    io.stderr(`${resolved.failure.message}\n`);
    return resolved.failure.exitCode;
  }
  const { copies, searched } = resolved.success;

  if (!parsed.isNew && copies.some((copy) => sameFile(copy, parsed.draft))) {
    io.stderr(
      `The draft ${parsed.draft} is an installed copy itself, so the run would measure the installed description. Edit a copy of it and pass that as the draft.\n`,
    );
    return 1;
  }

  if (process.platform !== "linux") {
    io.stderr(
      "skill-draft needs Linux user and mount namespaces. WSL counts.\n",
    );
    return 1;
  }

  // Enter a private user+mount namespace via util-linux `unshare --keep-caps`
  // because Bun's runtime threads cause in-process unshare(CLONE_NEWUSER) to return EINVAL.
  if (!parsed.inNamespace) {
    const unshareBin = which("unshare");
    if (unshareBin !== null) {
      const selfScript = path.resolve(import.meta.filename);
      const reexecArgs = [
        unshareBin,
        "--user",
        "--map-current-user",
        "--keep-caps",
        "--mount",
        "--",
        process.execPath,
        selfScript,
        "--__in-namespace",
        ...argv,
      ];
      const reexec = yield* Effect.promise(() =>
        runWithForwardedSignals(reexecArgs),
      );
      if ("spawnError" in reexec) {
        io.stderr(`Cannot run ${unshareBin}: ${reexec.spawnError}\n`);
        return 1;
      }
      return reexec.status;
    }
  }

  const libc = loadLinuxLibc();
  if (!parsed.inNamespace) {
    const nsError = enterNamespaceInProcess(libc);
    if (nsError !== null) {
      io.stderr(`${nsError}\n`);
      return 1;
    }
  }

  const mountError = applyMountsInProcess(
    libc,
    parsed.draft,
    copies,
    parsed.isNew,
  );
  if (mountError !== null) {
    io.stderr(`${mountError}\n`);
    return 1;
  }

  const lost: Array<string> = [];
  for (const copyPath of copies) {
    const problem = draftDifference(copyPath, draftBytes);
    if (problem.length > 0) {
      lost.push(`${copyPath} ${problem}`);
    }
  }
  if (lost.length > 0) {
    io.stderr(
      `${lost.join(", ")} once the draft was placed there, so the command was not started.${parsed.isNew ? " One cause is a skills folder that lies inside the other." : ""}\n`,
    );
    return 1;
  }

  for (const copyPath of copies) {
    const where = parsed.isNew
      ? `as ${copyPath}, a skill added for the command only`
      : `in place of ${copyPath}`;
    io.stderr(`The command's sessions read ${parsed.draft} ${where}\n`);
  }

  const childRun = yield* Effect.promise(() =>
    runWithForwardedSignals(parsed.command, () => {
      // Drop ambient caps before execing the user's command so it runs unprivileged.
      libc.clearAmbientCaps();
    }),
  );
  if ("spawnError" in childRun) {
    io.stderr(
      `Cannot run ${parsed.command[0] ?? ""}: ${childRun.spawnError}\n`,
    );
    return 1;
  }
  const status = childRun.status;

  const problems = new Map<string, string>();
  for (const target of [parsed.draft, ...copies]) {
    const problem = draftDifference(target, draftBytes);
    if (problem.length > 0) {
      problems.set(target, problem);
    }
  }
  const copySet = new Set(copies);
  for (const candidate of searched) {
    if (!copySet.has(candidate) && isFileSafe(candidate)) {
      problems.set(candidate, "was installed during the run");
    }
  }

  for (const [target, problem] of problems.entries()) {
    io.stderr(
      `${target} ${problem} when the command ended, so some sessions may have read another description than the draft the run started with. Measure again.\n`,
    );
  }

  return problems.size > 0 ? status || 1 : status;
});

if (import.meta.main) {
  const code = await Effect.runPromise(runSkillDraftCli(process.argv.slice(2)));
  process.exit(code);
}
