import * as fs from "node:fs";
import * as path from "node:path";
import { decodeJson } from "@dotfiles/platform";
import { Effect, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { isPlainRecord } from "./host-state.ts";
import { deliverHomeFiles, HomeFilesError } from "./home-files.ts";
import type { Delivery } from "./home-files.ts";
import { osErrorText, utcStamp, utf8, wallClockNanos } from "./portable.ts";
import { Files, contents, isFile, lstatOrAbsent } from "./sync-files.ts";

export const WINDOWS_HOOKS_SOURCE = "config/agent-env/windows-hooks.json";
const SCRIPT = /\.claude[/\\]bin[/\\]([\p{L}\p{N}_.-]+\.py)/gu;
const TARGETS = {
  claude: ".claude/settings.json",
  codex: ".codex/hooks.json",
} as const;

const HookDocument = Schema.Struct({
  hooks: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Array(
        Schema.Struct({
          hooks: Schema.Array(
            Schema.Struct({ command: Schema.optional(Schema.String) }),
          ),
        }),
      ),
    ),
  ),
});
/** A settings or hooks file whose hooks are event to groups, each with a list of hooks whose command is text. */
const shaped = Schema.is(HookDocument);

const Manifest = Schema.Struct({
  files: Schema.Record(Schema.String, Schema.String),
  registrations: Schema.Record(Schema.String, Schema.Unknown),
  replaces: Schema.optional(
    Schema.Record(Schema.String, Schema.Array(Schema.String)),
  ),
  requiresAgentBundle: Schema.optional(Schema.Boolean),
});
// oxlint-disable-next-line anti-slop/require-excess-property-error -- Python reads only "files" and "registrations", so another key is ignored
const decodeManifest = Schema.decodeUnknownSync(Manifest, {
  onExcessProperty: "ignore",
});

type Json = unknown;
interface Group {
  readonly hooks: ReadonlyArray<Json>;
}

/** Equality as Python's == has it for JSON values: objects regardless of key order, arrays in order. */
export function sameJsonValue(a: Json, b: Json): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, at) => sameJsonValue(item, b[at]))
    );
  }
  if (isPlainRecord(a) && isPlainRecord(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((name) => name in b && sameJsonValue(a[name], b[name]))
    );
  }
  return a === b;
}

function relative(text: string): string {
  const parts = text.split("/");
  if (
    text === "" ||
    text.startsWith("/") ||
    parts.includes("..") ||
    text.includes("\\") ||
    text.includes(":")
  ) {
    throw new HomeFilesError({
      message: `Windows hook path must be relative: ${jsonText(text)}`,
    });
  }
  return path.posix.normalize(text);
}

/** The manifest's registrations with {home} as the Windows home in forward slashes and {wsl_home} as WSL sees it. */
export function renderRegistrations(source: Json, home: string): Json {
  const native = home.replaceAll("\\", "/");
  if (/["'%!$`\r\n\0]/u.test(native)) {
    throw new HomeFilesError({
      message: "Windows hook home contains shell-sensitive characters",
    });
  }
  const drive = /^([A-Za-z]):\/*(.*)$/u.exec(native);
  const wsl =
    drive === null
      ? native
      : `/mnt/${(drive[1] ?? "").toLowerCase()}/${(drive[2] ?? "").replace(/\/+$/u, "")}`;
  const parsed: unknown = decodeJson(
    JSON.stringify(source)
      .replaceAll("{home}", native)
      .replaceAll("{wsl_home}", wsl),
  );
  return parsed;
}

function scripts(command: Json): ReadonlyArray<string> {
  return typeof command === "string"
    ? [...command.matchAll(SCRIPT)].map((match) => match[1] ?? "")
    : [];
}

function commandOf(hook: Json): Json {
  return isPlainRecord(hook) ? (hook["command"] ?? "") : "";
}

/** The settings with each wanted group present once, and every other hook that runs one of the wanted scripts gone,
 * so that an older registration of the same script does not run beside the new one. */
export function mergeHooks(
  current: Readonly<Record<string, Json>>,
  wanted: Readonly<Record<string, ReadonlyArray<Group>>>,
  replacedCommands: ReadonlySet<string> = new Set(),
): Record<string, Json> {
  const result: Record<string, Json> = structuredClone({ ...current });
  const existing = isPlainRecord(result["hooks"]) ? result["hooks"] : {};
  result["hooks"] = existing;
  for (const [event, groups] of Object.entries(wanted)) {
    const owned = new Set(
      groups.flatMap((group) =>
        group.hooks.flatMap((hook) => scripts(commandOf(hook))),
      ),
    );
    const kept: Array<Json> = [];
    const present = existing[event];
    for (const group of Array.isArray(present) ? present : []) {
      if (!isPlainRecord(group) || !Array.isArray(group["hooks"])) {
        kept.push(group);
        continue;
      }
      if (groups.some((wantedGroup) => sameJsonValue(wantedGroup, group))) {
        if (!kept.some((item) => sameJsonValue(item, group))) {
          kept.push(group);
        }
        continue;
      }
      const hooks: ReadonlyArray<Json> = group["hooks"];
      const others = hooks.filter((hook) => {
        const command = commandOf(hook);
        return (
          !(typeof command === "string" && replacedCommands.has(command)) &&
          !scripts(command).some((name) => owned.has(name))
        );
      });
      if (others.length === hooks.length) {
        kept.push(group);
      } else if (others.length > 0) {
        kept.push({ ...group, hooks: others });
      }
    }
    existing[event] = [
      ...kept,
      ...groups.filter(
        (group) => !kept.some((item) => sameJsonValue(item, group)),
      ),
    ];
  }
  return result;
}

function parseJson(text: string, where: string): Json {
  try {
    const parsed: unknown = decodeJson(text);
    return parsed;
  } catch (error) {
    throw new HomeFilesError({
      message: `${where}: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

function verifyAgentBundle(home: string): void {
  const libDir = path.join(home, ".local", "lib", "agent");
  const runtime = path.join(libDir, "runtime", "bun.exe");
  const config = path.join(libDir, "runtime", "bunfig.toml");
  const bundle = path.join(libDir, "current", "agent.js");
  for (const file of [runtime, config, bundle]) {
    if (!isFile(file))
      throw new HomeFilesError({
        message: `Missing ${file}; deliver the Windows agent bundle before changing hook registrations`,
      });
  }
  if (
    fs
      .readFileSync(config, "utf8")
      .split(/\r?\n/u)
      .some((line) => line.trim() && !line.trimStart().startsWith("#"))
  ) {
    throw new HomeFilesError({
      message: `The Windows agent Bun config must hold only comments: ${config}`,
    });
  }
  const proc = Bun.spawnSync(
    [runtime, "--no-env-file", `--config=${config}`, bundle, "self-test"],
    {
      cwd: libDir,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    },
  );
  if (proc.exitCode !== 0 || proc.signalCode)
    throw new HomeFilesError({
      message: `Windows agent self-test failed: ${proc.stderr.toString().trim() || proc.signalCode || proc.exitCode}`,
    });
  const result = parseJson(proc.stdout.toString(), "Windows agent self-test");
  if (
    !isPlainRecord(result) ||
    result["ok"] !== true ||
    result["securityGuardChecked"] !== true
  )
    throw new HomeFilesError({
      message: "Windows agent self-test did not verify the security guard",
    });
}

/** Deliver the Windows selection of the private checkout's home files, which windows-hooks.json names, and register
 * their hooks in Claude Code's settings and Codex's hooks.json. A release without the manifest delivers nothing. */
export const deliverWindowsHooks = Effect.fn("deliverWindowsHooks")(function* (
  privateRoot: string,
  home: string,
  state: string,
  options: { readonly apply: boolean },
) {
  const manifestPath = path.join(privateRoot, WINDOWS_HOOKS_SOURCE);
  const io = <A>(run: () => A) =>
    Effect.try({
      try: run,
      catch: (error) =>
        error instanceof HomeFilesError
          ? error
          : new HomeFilesError({ message: osErrorText(error) }),
    });
  const planned = yield* io(() => {
    if (!isFile(manifestPath)) {
      return null;
    }
    let manifest: typeof Manifest.Type;
    try {
      manifest = decodeManifest(
        parseJson(
          utf8(new Uint8Array(fs.readFileSync(manifestPath))),
          manifestPath,
        ),
      );
    } catch (error) {
      throw error instanceof HomeFilesError
        ? error
        : new HomeFilesError({
            message: `${manifestPath}: invalid Windows hook manifest`,
          });
    }
    const sources = Object.fromEntries(
      Object.entries(manifest.files).map(([target, origin]) => [
        relative(target),
        path.join(privateRoot, ...relative(origin).split("/")),
      ]),
    );
    const registrations = renderRegistrations(manifest.registrations, home);
    const replaces = Object.fromEntries(
      Object.entries(manifest.replaces ?? {}).map(([host, commands]) => [
        host,
        new Set(
          commands
            .map((command) => renderRegistrations(command, home))
            .filter(
              (command): command is string => typeof command === "string",
            ),
        ),
      ]),
    );
    if (
      !isPlainRecord(registrations) ||
      Object.keys(registrations).some(
        (host) => !Object.hasOwn(TARGETS, host),
      ) ||
      Object.keys(replaces).some(
        (host) => !Object.hasOwn(registrations, host),
      ) ||
      !Object.values(registrations).every(
        (document) => isPlainRecord(document) && shaped(document),
      )
    ) {
      throw new HomeFilesError({
        message: `${manifestPath}: invalid Windows hook registrations`,
      });
    }
    for (const [target, origin] of Object.entries(sources)) {
      if (!isFile(origin)) {
        throw new HomeFilesError({
          message: `${manifestPath}: missing Windows hook source for ${target}`,
        });
      }
    }
    if (manifest.requiresAgentBundle) verifyAgentBundle(home);
    return { sources, registrations, replaces };
  });
  if (planned === null) {
    return { written: [], edited: [], left: [] } satisfies Delivery;
  }
  const delivery = yield* deliverHomeFiles(privateRoot, home, state, {
    apply: options.apply,
    sources: planned.sources,
  });
  if (delivery.left.length > 0) {
    return {
      written: delivery.written,
      edited: delivery.edited,
      left: [
        ...delivery.left,
        [
          WINDOWS_HOOKS_SOURCE,
          "hook registrations wait for the selected files",
        ],
      ],
    } satisfies Delivery;
  }
  const written = [...delivery.written];
  // A backup folder of its own, numbered from 0001, as Python's second Files writer makes one after the delivery.
  const files = new Files(
    path.join(state, "home-file-backups", utcStamp(yield* wallClockNanos)),
  );
  const pending: Array<{
    readonly target: string;
    readonly before: Uint8Array | null;
    readonly after: Uint8Array;
  }> = [];
  for (const [host, wanted] of Object.entries(planned.registrations)) {
    const relativeTarget = host === "claude" ? TARGETS.claude : TARGETS.codex;
    const target = path.join(home, ...relativeTarget.split("/"));
    const before = yield* io(() => {
      const kind = lstatOrAbsent(target);
      if (kind !== undefined && (kind.isSymbolicLink() || !kind.isFile())) {
        throw new HomeFilesError({
          message: `${target}: Windows hook settings are not a plain file`,
        });
      }
      return null;
    }).pipe(Effect.andThen(contents(target)));
    const current =
      before === null ? {} : yield* io(() => parseJson(utf8(before), target));
    if (!isPlainRecord(current) || !shaped(current) || !shaped(wanted)) {
      return yield* new HomeFilesError({
        message: `${target}: invalid Windows hook settings`,
      });
    }
    const after = mergeHooks(
      current,
      wanted.hooks ?? {},
      planned.replaces[host],
    );
    if (!sameJsonValue(after, current)) {
      pending.push({
        target,
        before,
        after: new TextEncoder().encode(`${JSON.stringify(after, null, 2)}\n`),
      });
      written.push(relativeTarget);
    }
  }
  if (options.apply) {
    for (const { target, before, after } of pending) {
      yield* files.write(target, after, before);
    }
  }
  return {
    written,
    edited: delivery.edited,
    left: delivery.left,
  } satisfies Delivery;
});
