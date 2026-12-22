import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readUtf8Strict, withCodex } from "@dotfiles/core";
import { skillsList } from "@dotfiles/platform/codex";
import type { Codex, CodexGone, CodexRefused } from "@dotfiles/platform/codex";
import { Clock, Effect, Match, Result, Schema } from "effect";
import type { CliIo } from "./stream-lines.ts";
import {
  defaultCliIo,
  resolveCodexCli,
  runTool,
  stopChild,
} from "./stream-lines.ts";

const SOURCE_WAIT_MS = 20_000;
const SOURCE_POLL_MS = 500;
const ANSWER_LIMIT = "60 seconds";
const STOP_WAIT_MS = 5_000;
const HANDOFF_LIMIT_MS = 120_000;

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

const unavailable = (message: string) =>
  new AccountSkillError({ kind: "runtime", message });

/** Codex's own error lines tell why it ended, such as a missing profile, so all that were kept are shown. */
const explain = Match.typeTags<CodexGone | CodexRefused>()({
  CodexRefused: ({ message }) => unavailable(message),
  CodexGone: ({ reason, errorLines }) =>
    unavailable(
      [reason, ...errorLines.map((line) => `app-server stderr: ${line}`)].join(
        "\n",
      ),
    ),
});

const waitForPublisherSkills = Effect.fnUntraced(function* (
  codex: Codex,
  homeDir: string,
  wanted: ReadonlyArray<string>,
) {
  const deadline = (yield* Clock.currentTimeMillis) + SOURCE_WAIT_MS;
  for (;;) {
    const { data } = yield* codex.ask(skillsList([homeDir]));
    if (data.some(({ errors }) => errors.length > 0)) {
      return yield* unavailable("Native skill discovery reported errors");
    }
    const skills = data.flatMap((group) => group.skills);
    if (
      wanted.every((name) => publisherSkills(skills, name).length > 0) ||
      (yield* Clock.currentTimeMillis) >= deadline
    ) {
      return skills;
    }
    yield* Effect.sleep(SOURCE_POLL_MS);
  }
});

/** The skills Codex finds for a profile, once the wanted publisher skills are among them or the wait for them is over. */
export const listAccountSkills = (
  options: AccountSkillClientOptions,
  wanted: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<AccountSkillEntry>, AccountSkillError> =>
  Effect.suspend(() => {
    const env = options.env ?? process.env;
    const homeDir = options.homeDir ?? os.homedir();
    const cli = resolveCodexCli(options.codexCli, env);
    if (cli === undefined) {
      return Effect.fail(
        unavailable("codex CLI not found; install it or set CODEX_CLI"),
      );
    }
    return withCodex(
      {
        cli: [cli],
        codexHome: options.profile || undefined,
        env: { ...env, CODEX_SQLITE_HOME: undefined },
        cwd: homeDir,
        clientName: "dotfiles-account-skills",
        experimentalApi: true,
        limit: ANSWER_LIMIT,
      },
      (codex) => waitForPublisherSkills(codex, homeDir, wanted),
    ).pipe(
      Effect.catchTag(["CodexGone", "CodexRefused"], (error) =>
        Effect.fail(explain(error)),
      ),
    );
  });

export const readAccountSkill = Effect.fn("readAccountSkill")(function* (
  name: string,
  options: ReadAccountSkillOptions = {},
) {
  yield* checkAccountSkillName(name);
  const skills =
    options.listSkills !== undefined
      ? yield* options.listSkills([name])
      : yield* listAccountSkills(options, [name]);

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

/** Run the Windows program on this tool's own streams, and give its exit status. */
const runHandoff = (command: ReadonlyArray<string>) =>
  Effect.acquireRelease(
    Effect.try({
      try: () =>
        Bun.spawn([...command], { stdio: ["inherit", "inherit", "inherit"] }),
      catch: (error) =>
        unavailable(error instanceof Error ? error.message : String(error)),
    }),
    (proc) => stopChild(proc, STOP_WAIT_MS),
  ).pipe(
    Effect.flatMap((proc) => Effect.promise(() => proc.exited)),
    Effect.timeoutOrElse({
      duration: HANDOFF_LIMIT_MS,
      orElse: () =>
        Effect.fail(
          unavailable(
            `The Windows program did not answer within ${String(HANDOFF_LIMIT_MS / 1000)} seconds`,
          ),
        ),
    }),
    Effect.scoped,
  );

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
      const ran = yield* Effect.result(runHandoff(handoffCmd));
      if (Result.isFailure(ran)) {
        io.stderr(`Account skill unavailable: ${ran.failure.message}\n`);
        return 1;
      }
      return ran.success;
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
  await runTool(runReadAccountSkillCli(process.argv.slice(2)));
}
