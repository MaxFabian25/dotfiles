import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  isPlainRecord,
  nativeCliEnvironment,
  readUtf8Strict,
} from "@dotfiles/core";
import { decodeJson } from "@dotfiles/platform";
import { Effect, Result, Schema } from "effect";
import type { CliIo } from "./stream-lines.ts";
import {
  AsyncLineReader,
  defaultCliIo,
  raceTimeout,
  resolveCodexCli,
  wrapWindowsCmd,
} from "./stream-lines.ts";

export const ACCOUNT_SKILL_EXITED = "Native app-server exited before replying";
export const ACCOUNT_SKILL_WITHHELD =
  "[withheld: the line may hold a credential]";
export const ACCOUNT_SKILL_EXIT_WAIT_MS = 5_000;
export const ACCOUNT_SKILL_SOURCE_WAIT_MS = 20_000;
export const ACCOUNT_SKILL_SOURCE_POLL_MS = 500;
export const ACCOUNT_SKILL_CALL_TIMEOUT_MS = 60_000;
export const ACCOUNT_SKILL_STDERR_LINES = 10;
export const ACCOUNT_SKILL_STDERR_WIDTH = 400;

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ST_C1 = String.fromCharCode(0x9c);

const SEQUENCE_RE = new RegExp(
  `${ESC}[\\]P_^X][^${BEL}${ESC}${ST_C1}]*(?:${BEL}|${ESC}\\\\)|${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}[ -/]+[0-~]`,
  "gu",
);
const CONTROL_RE = new RegExp(
  `[${String.fromCharCode(0x00)}-${String.fromCharCode(0x08)}${String.fromCharCode(0x0a)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}-${String.fromCharCode(0x9f)}]`,
  "gu",
);
const KEY_MARKER_RE = /-----(BEGIN|END) [A-Z ]*-----/gu;

const SECRET_NAME =
  "(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|authorization|cookie)";

const CREDENTIAL_PATTERNS: ReadonlyArray<RegExp> = [
  new RegExp(`${SECRET_NAME}[\\w.-]*["']?\\s*[:=]\\s*\\S`, "iu"),
  new RegExp(
    `(?<![\\w-])(?=[\\w-]*[_-])[\\w-]*${SECRET_NAME}[\\w-]*\\s+\\S`,
    "iu",
  ),
  new RegExp(
    `(?<![\\w-])[A-Z0-9_]*${SECRET_NAME.toUpperCase()}[A-Z0-9_]*\\s+\\S`,
    "u",
  ),
  /[a-z][\w+.-]*:\/\/[^\s/:@]*:[^\s/@]+@/iu,
  /bearer\s+\S/iu,
  /[bB][aA][sS][iI][cC]\s+(?=[A-Za-z0-9+/]*[A-Z0-9+/])[A-Za-z0-9+/]{8,}/u,
  /gh[pousr]_[A-Za-z0-9]{8,}|github_pat_\w{8,}/u,
  /(?:AKIA|ASIA)[0-9A-Z]{16}/u,
  /xox[abposr]-[A-Za-z0-9-]+/u,
  /sk-[\w-]{16,}/u,
  /eyJ[\w-]{8,}\.[\w-]{8,}/u,
];

const QUALIFIED_NAME_RE = /^[a-z0-9-]+:[a-z0-9-]+$/u;

export class AccountSkillError extends Schema.TaggedError<
  AccountSkillError,
  { readonly brand: unique symbol }
>()("AccountSkillError", {
  message: Schema.String,
  kind: Schema.Literals(["invalid_name", "runtime", "io"]),
}) {}

export interface AccountSkillEntry {
  readonly name: string;
  readonly pluginId?: string | null | undefined;
  readonly path?: string | undefined;
  readonly enabled?: boolean | undefined;
}

export interface AccountSkillClientOptions {
  readonly profile?: string | undefined;
  readonly codexCli?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly homeDir?: string | undefined;
  readonly callTimeoutMs?: number | undefined;
  readonly exitWaitMs?: number | undefined;
  readonly sourceWaitMs?: number | undefined;
  readonly sourcePollMs?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly sleepMs?: ((ms: number) => Promise<void>) | undefined;
}

export interface ReadAccountSkillOptions extends AccountSkillClientOptions {
  readonly isWindows?: boolean | undefined;
  readonly isFile?: ((targetPath: string) => boolean) | undefined;
  readonly handoffScript?: string | undefined;
  readonly listSkills?:
    | ((
        wanted: ReadonlyArray<string>,
      ) => Effect.Effect<ReadonlyArray<AccountSkillEntry>, AccountSkillError>)
    | undefined;
}

export interface AccountSkillResult {
  readonly name: string;
  readonly sourcePath: string;
  readonly content: string;
}

/**
 * Clean ANSI escape sequences and control characters from raw stderr bytes,
 * keeping the last 10 non-empty lines, withholding credential-bearing lines
 * and PEM key blocks, and truncating lines longer than 400 characters.
 */
export function sanitizeStderrLines(bytes: Uint8Array): ReadonlyArray<string> {
  const decoder = new TextDecoder("utf-8");
  const rawText = decoder.decode(bytes);
  const rawLines = rawText.split("\n");
  const kept: Array<{ readonly text: string; readonly inKey: boolean }> = [];
  let inKey = false;

  for (const rawLine of rawLines) {
    const cleaned = rawLine
      .replace(SEQUENCE_RE, "")
      .replace(CONTROL_RE, " ")
      .trim();
    if (cleaned.length === 0) {
      continue;
    }
    const markers: Array<string> = [];
    for (const match of cleaned.matchAll(KEY_MARKER_RE)) {
      if (match[1] !== undefined) {
        markers.push(match[1]);
      }
    }
    kept.push({ text: cleaned, inKey: inKey || markers.length > 0 });
    if (kept.length > ACCOUNT_SKILL_STDERR_LINES) {
      kept.shift();
    }
    if (markers.length > 0) {
      inKey = markers[markers.length - 1] === "BEGIN";
    }
  }

  return kept.map(({ text, inKey: lineInKey }) => {
    if (
      lineInKey ||
      CREDENTIAL_PATTERNS.some((pattern) => pattern.test(text))
    ) {
      return ACCOUNT_SKILL_WITHHELD;
    }
    return text.length > ACCOUNT_SKILL_STDERR_WIDTH
      ? `${text.slice(0, ACCOUNT_SKILL_STDERR_WIDTH)}...`
      : text;
  });
}

export function checkAccountSkillName(
  name: string,
): Effect.Effect<string, AccountSkillError> {
  if (!QUALIFIED_NAME_RE.test(name)) {
    return Effect.fail(
      new AccountSkillError({
        kind: "invalid_name",
        message: "Expected a qualified account skill name: plugin:skill",
      }),
    );
  }
  return Effect.succeed(name);
}

/**
 * Filter skills to those named `name` supplied by the account's curated remote
 * plugin `<plugin>@openai-curated-remote`.
 */
export function publisherSkills(
  skills: ReadonlyArray<AccountSkillEntry>,
  name: string,
): ReadonlyArray<AccountSkillEntry> {
  const colon = name.indexOf(":");
  const pluginPrefix = colon >= 0 ? name.slice(0, colon) : name;
  const expectedPlugin = `${pluginPrefix}@openai-curated-remote`;
  return skills.filter(
    (skill) => skill.name === name && skill.pluginId === expectedPlugin,
  );
}

export const selectAccountSkillSource = Effect.fn("selectAccountSkillSource")(
  function* (skills: ReadonlyArray<AccountSkillEntry>, name: string) {
    yield* checkAccountSkillName(name);
    const matches = publisherSkills(skills, name);
    const firstMatch = matches[0];
    if (matches.length !== 1 || firstMatch === undefined) {
      return yield* new AccountSkillError({
        kind: "runtime",
        message: `Expected one installed publisher skill for ${name}; found ${String(matches.length)}`,
      });
    }
    const skillPath = firstMatch.path;
    const isAbs =
      typeof skillPath === "string" &&
      (path.isAbsolute(skillPath) || /^[A-Za-z]:[\\/]/u.test(skillPath));
    const baseName =
      typeof skillPath === "string"
        ? path.posix.basename(skillPath.replaceAll("\\", "/"))
        : "";
    if (!isAbs || baseName !== "SKILL.md" || skillPath === undefined) {
      return yield* new AccountSkillError({
        kind: "runtime",
        message: `Native inventory returned an invalid skill path for ${name}`,
      });
    }
    return skillPath;
  },
);

/**
 * Translate a Windows desktop profile path when invoked from WSL so the
 * Windows Codex runtime handles its own account skill inventory.
 */
export const windowsAccountSkillHandoff = Effect.fn(
  "windowsAccountSkillHandoff",
)(function* (
  profile: string | undefined,
  script = "packages/devtools/src/read-account-skill.ts",
  options: Pick<ReadAccountSkillOptions, "isWindows" | "isFile" | "env"> = {},
) {
  const isWindows = options.isWindows ?? process.platform === "win32";
  if (isWindows || profile === undefined || profile.length === 0) {
    return null;
  }
  let value = profile.replaceAll("\\", "/");
  const driveMatch = /^([A-Za-z]):\//u.exec(value);
  if (driveMatch !== null && driveMatch[1] !== undefined) {
    value = `/mnt/${driveMatch[1].toLowerCase()}${value.slice(2)}`;
  }
  const mntMatch = /^\/mnt\/([a-z])\/Users\/([^/]+)(?:\/|$)/u.exec(value);
  if (
    mntMatch === null ||
    mntMatch[1] === undefined ||
    mntMatch[2] === undefined
  ) {
    return null;
  }
  const drive = mntMatch[1];
  const user = mntMatch[2];
  const home = `/mnt/${drive}/Users/${user}`;
  const windowsScript = `${home}/dotfiles/${script}`;
  const isFile =
    options.isFile ??
    ((target: string) =>
      fs.statSync(target, { throwIfNoEntry: false })?.isFile() === true);
  const bun = yield* Effect.try({
    try: () => {
      if (!isFile(windowsScript)) {
        return null;
      }
      return (
        [
          `${home}/.local/lib/agent/runtime/bun.exe`,
          `${home}/.bun/bin/bun.exe`,
        ].find(isFile) ??
        Bun.which("bun.exe", {
          PATH: (options.env ?? process.env)["PATH"] ?? "",
        })
      );
    },
    catch: (error) =>
      new AccountSkillError({
        kind: "io",
        message: error instanceof Error ? error.message : String(error),
      }),
  });
  if (bun === null) {
    return yield* new AccountSkillError({
      kind: "runtime",
      message:
        "Set up the Windows dotfiles checkout and install Bun before invoking this Windows skill",
    });
  }
  const prefix = `/mnt/${drive}/`;
  const toNative = (p: string): string =>
    `${drive.toUpperCase()}:/${p.startsWith(prefix) ? p.slice(prefix.length) : p}`;
  const command: ReadonlyArray<string> = [
    bun,
    "--no-env-file",
    toNative(windowsScript),
    "--profile",
    toNative(value),
  ];
  return command;
});

export class AccountSkillClient {
  private readonly proc: Bun.Subprocess<"pipe", "pipe", Bun.BunFile>;
  private readonly lineReader: AsyncLineReader;
  private readonly encoder = new TextEncoder();
  private readonly stderrDir: string;
  private readonly stderrPath: string;
  private readonly homeDir: string;
  private readonly callTimeoutMs: number;
  private readonly exitWaitMs: number;
  private readonly sourceWaitMs: number;
  private readonly sourcePollMs: number;
  private readonly nowMs: () => number;
  private readonly sleepMs: (ms: number) => Promise<void>;
  private nextId = 0;
  private closed = false;

  private constructor(
    proc: Bun.Subprocess<"pipe", "pipe", Bun.BunFile>,
    stderrDir: string,
    stderrPath: string,
    homeDir: string,
    options: AccountSkillClientOptions,
  ) {
    this.proc = proc;
    this.lineReader = new AsyncLineReader(proc.stdout);
    this.stderrDir = stderrDir;
    this.stderrPath = stderrPath;
    this.homeDir = homeDir;
    this.callTimeoutMs = options.callTimeoutMs ?? ACCOUNT_SKILL_CALL_TIMEOUT_MS;
    this.exitWaitMs = options.exitWaitMs ?? ACCOUNT_SKILL_EXIT_WAIT_MS;
    this.sourceWaitMs = options.sourceWaitMs ?? ACCOUNT_SKILL_SOURCE_WAIT_MS;
    this.sourcePollMs = options.sourcePollMs ?? ACCOUNT_SKILL_SOURCE_POLL_MS;
    this.nowMs = options.nowMs ?? (() => performance.now());
    this.sleepMs = options.sleepMs ?? ((ms) => Bun.sleep(ms));
  }

  static async open(
    options: AccountSkillClientOptions = {},
  ): Promise<AccountSkillClient> {
    const baseEnv = options.env ?? process.env;
    const env = nativeCliEnvironment(baseEnv);
    if (options.profile !== undefined && options.profile.length > 0) {
      env["CODEX_HOME"] = options.profile;
    }
    delete env["CODEX_SQLITE_HOME"];

    const homeDir = options.homeDir ?? os.homedir();
    const cli = resolveCodexCli(options.codexCli, baseEnv);
    if (cli === undefined) {
      throw new AccountSkillError({
        kind: "runtime",
        message: "codex CLI not found; install it or set CODEX_CLI",
      });
    }

    const stderrDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "account-skill-err-"),
    );
    const stderrPath = path.join(stderrDir, "stderr.log");
    fs.writeFileSync(stderrPath, "");

    const { command, isWindowsCmd } = wrapWindowsCmd(
      [cli, "app-server", "--stdio"],
      env,
    );

    let proc: Bun.Subprocess<"pipe", "pipe", Bun.BunFile>;
    try {
      proc = Bun.spawn(command, {
        cwd: homeDir,
        env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: Bun.file(stderrPath),
        ...(isWindowsCmd ? { windowsVerbatimArguments: true } : {}),
      });
    } catch (error) {
      fs.rmSync(stderrDir, { recursive: true, force: true });
      throw new AccountSkillError({
        kind: "io",
        message: error instanceof Error ? error.message : String(error),
      });
    }

    const client = new AccountSkillClient(
      proc,
      stderrDir,
      stderrPath,
      homeDir,
      options,
    );
    try {
      await client.call("initialize", {
        clientInfo: { name: "dotfiles-account-skills", version: "1.0" },
        capabilities: { experimentalApi: true },
      });
      await client.send({ method: "initialized" });
      return client;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  private async exitedError(): Promise<AccountSkillError> {
    const raced = await raceTimeout(this.proc.exited, this.exitWaitMs);
    if (raced.timedOut) {
      return new AccountSkillError({
        kind: "runtime",
        message: ACCOUNT_SKILL_EXITED,
      });
    }
    let lines: ReadonlyArray<string>;
    try {
      const bytes = fs.readFileSync(this.stderrPath);
      lines = sanitizeStderrLines(bytes);
    } catch (error) {
      lines = [
        `could not be read: ${error instanceof Error ? error.message : String(error)}`,
      ];
    }
    const body = [
      ACCOUNT_SKILL_EXITED,
      ...lines.map((line) => `app-server stderr: ${line}`),
    ].join("\n");
    return new AccountSkillError({
      kind: "runtime",
      message: body,
    });
  }

  private async send(payload: unknown): Promise<void> {
    try {
      await this.proc.stdin.write(
        this.encoder.encode(`${JSON.stringify(payload)}\n`),
      );
      await this.proc.stdin.flush();
    } catch {
      throw await this.exitedError();
    }
  }

  async call(
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    this.nextId += 1;
    const id = this.nextId;
    await this.send({ id, method, params });
    const deadline = this.nowMs() + this.callTimeoutMs;

    while (true) {
      const remaining = deadline - this.nowMs();
      if (remaining <= 0) {
        throw new AccountSkillError({
          kind: "runtime",
          message: `Native app-server timed out: ${method}`,
        });
      }
      const next = await this.lineReader.nextLine(remaining);
      if (next.kind === "timeout") {
        throw new AccountSkillError({
          kind: "runtime",
          message: `Native app-server timed out: ${method}`,
        });
      }
      if (next.kind === "eof") {
        throw await this.exitedError();
      }
      const trimmed = next.value.trim();
      if (trimmed.length === 0) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = decodeJson(trimmed);
      } catch {
        continue;
      }
      if (!isPlainRecord(parsed) || parsed["id"] !== id) {
        continue;
      }
      if ("error" in parsed) {
        throw new AccountSkillError({
          kind: "runtime",
          message: `${method}: ${JSON.stringify(parsed["error"])}`,
        });
      }
      return parsed["result"];
    }
  }

  async skills(
    wanted: ReadonlyArray<string> = [],
  ): Promise<ReadonlyArray<AccountSkillEntry>> {
    const deadline = this.nowMs() + this.sourceWaitMs;
    while (true) {
      const listing = await this.call("skills/list", {
        cwds: [this.homeDir],
        forceReload: true,
      });
      if (!isPlainRecord(listing) || !Array.isArray(listing["data"])) {
        throw new AccountSkillError({
          kind: "runtime",
          message: "Native skill discovery returned an unexpected payload",
        });
      }
      const groups = listing["data"];
      const collected: Array<AccountSkillEntry> = [];
      for (const group of groups) {
        if (!isPlainRecord(group)) {
          continue;
        }
        const errors = group["errors"];
        if (Array.isArray(errors) && errors.length > 0) {
          throw new AccountSkillError({
            kind: "runtime",
            message: "Native skill discovery reported errors",
          });
        }
        const groupSkills = group["skills"];
        if (Array.isArray(groupSkills)) {
          for (const item of groupSkills) {
            if (isPlainRecord(item) && typeof item["name"] === "string") {
              collected.push({
                name: item["name"],
                pluginId:
                  typeof item["pluginId"] === "string" ||
                  item["pluginId"] === null
                    ? item["pluginId"]
                    : undefined,
                path:
                  typeof item["path"] === "string" ? item["path"] : undefined,
                enabled:
                  typeof item["enabled"] === "boolean"
                    ? item["enabled"]
                    : undefined,
              });
            }
          }
        }
      }

      const allFound = wanted.every(
        (name) => publisherSkills(collected, name).length > 0,
      );
      if (allFound || this.nowMs() >= deadline) {
        return collected;
      }
      await this.sleepMs(this.sourcePollMs);
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    try {
      await this.proc.stdin.end();
    } catch {
      // ignore closed pipe
    }
    const graceful = await raceTimeout(this.proc.exited, 5_000);
    if (graceful.timedOut) {
      try {
        this.proc.kill("SIGTERM");
      } catch {
        // already exited
      }
      const terminated = await raceTimeout(this.proc.exited, 5_000);
      if (terminated.timedOut) {
        try {
          this.proc.kill("SIGKILL");
        } catch {
          // already exited
        }
        await this.proc.exited;
      }
    }
    await this.lineReader.close();
    fs.rmSync(this.stderrDir, { recursive: true, force: true });
  }
}

export const readAccountSkill = Effect.fn("readAccountSkill")(function* (
  name: string,
  options: ReadAccountSkillOptions = {},
) {
  yield* checkAccountSkillName(name);
  const skills =
    options.listSkills !== undefined
      ? yield* options.listSkills([name])
      : yield* Effect.tryPromise({
          try: async (signal) => {
            const client = await AccountSkillClient.open(options);
            const onAbort = (): void => {
              void client.close();
            };
            signal.addEventListener("abort", onAbort, { once: true });
            try {
              return await client.skills([name]);
            } finally {
              signal.removeEventListener("abort", onAbort);
              await client.close();
            }
          },
          catch: (error) =>
            error instanceof AccountSkillError
              ? error
              : new AccountSkillError({
                  kind: "runtime",
                  message:
                    error instanceof Error ? error.message : String(error),
                }),
        });

  const sourcePath = yield* selectAccountSkillSource(skills, name);
  const content = yield* Effect.try({
    try: () => readUtf8Strict(sourcePath),
    catch: (error) =>
      new AccountSkillError({
        kind: "io",
        message: error instanceof Error ? error.message : String(error),
      }),
  });
  return { name, sourcePath, content } satisfies AccountSkillResult;
});

export function formatAccountSkillOutput(result: AccountSkillResult): string {
  return (
    `Publisher skill: ${result.name}\nSource: ${result.sourcePath}\n` +
    `Resolve all relative references and resources against this source path.\n\n${result.content}\n`
  );
}

export interface ReadAccountSkillCliArgs {
  readonly name: string;
  readonly profile: string | undefined;
}

export function parseReadAccountSkillArgs(
  argv: ReadonlyArray<string>,
): ReadAccountSkillCliArgs | { readonly error: string } {
  const positionals: Array<string> = [];
  let profile: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--profile") {
      const raw = argv[i + 1];
      if (raw === undefined) {
        return { error: "--profile requires a path" };
      }
      profile = raw;
      i += 1;
    } else if (arg.startsWith("--profile=")) {
      profile = arg.slice("--profile=".length);
    } else if (arg.startsWith("-")) {
      return { error: `Unknown option: ${arg}` };
    } else {
      positionals.push(arg);
    }
  }

  const name = positionals[0];
  if (positionals.length !== 1 || name === undefined) {
    return { error: "usage: read-account-skill NAME [--profile PATH]" };
  }
  return { name, profile };
}

export const runReadAccountSkillCli = Effect.fn("runReadAccountSkillCli")(
  function* (
    argv: ReadonlyArray<string>,
    io: CliIo = defaultCliIo,
    options: ReadAccountSkillOptions = {},
  ) {
    const parsed = parseReadAccountSkillArgs(argv);
    if ("error" in parsed) {
      io.stderr(`${parsed.error}\n`);
      return 2;
    }
    const baseEnv = options.env ?? process.env;
    const profile = parsed.profile ?? baseEnv["CODEX_HOME"];

    const nameCheck = yield* Effect.result(checkAccountSkillName(parsed.name));
    if (Result.isFailure(nameCheck)) {
      io.stderr(`Account skill unavailable: ${nameCheck.failure.message}\n`);
      return 1;
    }

    const handoffResult = yield* Effect.result(
      windowsAccountSkillHandoff(profile, options.handoffScript, options),
    );
    if (Result.isFailure(handoffResult)) {
      io.stderr(
        `Account skill unavailable: ${handoffResult.failure.message}\n`,
      );
      return 1;
    }
    if (handoffResult.success !== null) {
      const handoffCmd = [...handoffResult.success, parsed.name];
      const ran = yield* Effect.try({
        try: () =>
          Bun.spawnSync(handoffCmd, {
            stdin: "inherit",
            stdout: "inherit",
            stderr: "inherit",
            timeout: 120_000,
          }),
        catch: (error) =>
          new AccountSkillError({
            kind: "runtime",
            message: error instanceof Error ? error.message : String(error),
          }),
      }).pipe(Effect.result);
      if (Result.isFailure(ran)) {
        io.stderr(`Account skill unavailable: ${ran.failure.message}\n`);
        return 1;
      }
      return ran.success.exitCode;
    }

    const readResult = yield* Effect.result(
      readAccountSkill(parsed.name, { ...options, profile }),
    );
    if (Result.isFailure(readResult)) {
      io.stderr(`Account skill unavailable: ${readResult.failure.message}\n`);
      return 1;
    }
    io.stdout(formatAccountSkillOutput(readResult.success));
    return 0;
  },
);

if (import.meta.main) {
  const code = await Effect.runPromise(
    runReadAccountSkillCli(process.argv.slice(2)),
  );
  process.exit(code);
}
