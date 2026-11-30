import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Schema } from "effect";
import { CUA_WRAPPER } from "./configuration.ts";
import { DeviceRoots, isPlainRecord } from "./host-state.ts";
import {
  errorCodeOf,
  homeRelative,
  osErrorText,
  utcStamp,
  utf8,
  wallClockNanos,
} from "./portable.ts";
import { Files, contents, isFile } from "./sync-files.ts";
import { sameJsonValue } from "./windows-hooks.ts";

export const CUA_SWITCH = "config/cua-driver/mcp.toml";
const SERVER = "cua-driver";
const DRIVER_BIN = "CUA_DRIVER_BIN";
// Claude Code holds its lock for one read and one write, and counts a lock untouched for 10 seconds as abandoned.
const LOCK_TRIES = 25;
const LOCK_PAUSE_MS = 200;

export class CuaMcpError extends Schema.TaggedError<
  CuaMcpError,
  { readonly brand: unique symbol }
>()("CuaMcpError", {
  message: Schema.String,
}) {}

/** A server this leaves as it is, with the reason. */
class ServerLeft extends Schema.TaggedError<
  ServerLeft,
  { readonly brand: unique symbol }
>()("ServerLeft", {
  reason: Schema.String,
}) {}

export interface McpOutcome {
  readonly toWrapper: boolean;
  /** Pointed, or with apply off, waiting for that. */
  readonly changed: ReadonlyArray<string>;
  readonly left: ReadonlyArray<readonly [string, string]>;
}

export function mcpLines(outcome: McpOutcome, applied: boolean): Array<string> {
  const verb = `${applied ? "pointed" : "to point"}${outcome.toWrapper ? " at cua-driver-defaults" : " back at the driver"}`;
  return [
    ...outcome.changed.map(
      (where) => `MCP server ${verb}: ${SERVER} in ${where}`,
    ),
    ...outcome.left.map(
      ([where, reason]) =>
        `MCP server left as it is: ${SERVER} in ${where}: ${reason}`,
    ),
  ];
}

/** True for the wrapper, false for the driver, null when the private checkout leaves the servers alone. A server
 * pointed at a wrapper that is not there would not start, so a missing wrapper points it back. */
function wanted(privateRoot: string, home: string): boolean | null {
  const switchPath = path.join(privateRoot, ...CUA_SWITCH.split("/"));
  if (!isFile(switchPath)) {
    return null;
  }
  const table: unknown = Bun.TOML.parse(
    utf8(new Uint8Array(fs.readFileSync(switchPath))),
  );
  if (
    !isPlainRecord(table) ||
    Object.keys(table).join() !== "wrapper" ||
    typeof table["wrapper"] !== "boolean"
  ) {
    throw new CuaMcpError({
      message: `${CUA_SWITCH} must hold only wrapper = true or wrapper = false`,
    });
  }
  return table["wrapper"] && isFile(path.join(home, ...CUA_WRAPPER.split("/")));
}

/** The file Claude Code keeps its user-scope MCP servers in. */
function claudeConfig(
  home: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const directory = env["CLAUDE_CONFIG_DIR"];
  if (
    directory !== undefined &&
    directory !== "" &&
    path.resolve(home) === path.resolve(os.homedir())
  ) {
    return path.join(
      directory.replace(/^~(?=$|[/\\])/u, os.homedir()),
      ".claude.json",
    );
  }
  return path.join(home, ".claude.json");
}

interface Server {
  readonly command: string;
  readonly env: Readonly<Record<string, unknown>>;
  readonly shape: "driver" | "wrapper";
}

/** The server in one of the two shapes this moves it between, or null: the driver itself, a command whose file is
 * named cua-driver with the one argument mcp, and the wrapper with that command in CUA_DRIVER_BIN. */
function shapeOf(server: unknown, wrapper: string): Server | null {
  // As Python's dict.get(key, default) reads them, a key that holds null is there, so it is no default.
  if (
    !isPlainRecord(server) ||
    !sameJsonValue(server["args"], ["mcp"]) ||
    ("type" in server ? server["type"] : "stdio") !== "stdio"
  ) {
    return null;
  }
  const command = server["command"];
  const env = "env" in server ? server["env"] : {};
  if (typeof command !== "string" || !isPlainRecord(env)) {
    return null;
  }
  if (path.posix.basename(command) === "cua-driver" && !(DRIVER_BIN in env)) {
    return { command, env, shape: "driver" };
  }
  const driver = env[DRIVER_BIN];
  if (
    command === wrapper &&
    typeof driver === "string" &&
    path.posix.basename(driver) === "cua-driver"
  ) {
    return { command, env, shape: "wrapper" };
  }
  return null;
}

const OTHER_SHAPE =
  "it is neither cua-driver run with the one argument mcp nor cua-driver-defaults with CUA_DRIVER_BIN";
const MORE_THAN_OURS =
  "rewriting it would change more than its command and CUA_DRIVER_BIN, so it stays as it is";

function tomlString(value: string): string {
  // oxlint-disable-next-line eslint/no-control-regex -- TOML basic strings must escape control characters
  const escaped = value.replace(/["\\\u0000-\u001f\u007f]/gu, (char) =>
    char === '"' || char === "\\"
      ? `\\${char}`
      : `\\u${(char.codePointAt(0) ?? 0).toString(16).padStart(4, "0").toUpperCase()}`,
  );
  return `"${escaped}"`;
}

/** A [table] or [[array]] header line: its bracketed text as written, and its dotted key, or null for any other line. */
function headerOf(
  line: string,
): { readonly inner: string; readonly path: ReadonlyArray<string> } | null {
  const match =
    /^\s*\[(?!\[)([^\]]*)\]\s*(?:#.*)?\s*$|^\s*\[\[([^\]]*)\]\]\s*(?:#.*)?\s*$/u.exec(
      line,
    );
  if (match === null) {
    return null;
  }
  const inner = match[1] ?? match[2] ?? "";
  const segments: Array<string> = [];
  for (const raw of inner.split(".")) {
    const segment = raw.trim();
    const quoted = /^"([^"\\]*)"$|^'([^']*)'$/u.exec(segment);
    if (quoted !== null) {
      segments.push(quoted[1] ?? quoted[2] ?? "");
    } else if (/^[A-Za-z0-9_-]+$/u.test(segment)) {
      segments.push(segment);
    } else {
      return null;
    }
  }
  return { inner, path: segments };
}

function isHeaderLine(line: string): boolean {
  return /^\s*\[/u.test(line);
}

function keyOf(line: string): string | null {
  return /^\s*([A-Za-z0-9_-]+)\s*=/u.exec(line)?.[1] ?? null;
}

/** The lines of the table whose header names exactly this path: [start, end) after the header, or null. */
function tableSpan(
  lines: ReadonlyArray<string>,
  wantedPath: ReadonlyArray<string>,
): readonly [number, number] | null {
  const starts = lines.flatMap((line, at) => {
    const found = headerOf(line)?.path ?? null;
    return found !== null && sameJsonValue(found, wantedPath) ? [at] : [];
  });
  const start = starts[0];
  if (start === undefined || starts.length > 1) {
    return null;
  }
  let end = start + 1;
  while (end < lines.length && !isHeaderLine(lines[end] ?? "")) {
    end += 1;
  }
  return [start + 1, end];
}

function isBlank(line: string | undefined): boolean {
  return line !== undefined && /^\s*$/u.test(line);
}

/** The value as tomlkit writes a new string into a key that held a string of this kind: a literal string stays one
 * where the value can be one. */
function sameKindOfString(original: string, value: string): string {
  // oxlint-disable-next-line eslint/no-control-regex -- a TOML literal string holds no ' and no control character but tab
  const literal = !/['\u0000-\u0008\u000a-\u001f\u007f]/u.test(value);
  return original.startsWith("'") && literal ? `'${value}'` : tomlString(value);
}

/** config.toml with the server's command line and its CUA_DRIVER_BIN line changed and every other line as it was, or
 * null where the layout is not the plain one, such as dotted keys or an inline env table. The bytes are tomlkit's,
 * which Python's cua_mcp writes: a new line ends in \n, a new key takes the spaces that indent its table's header, a
 * new env table follows the server's last sub-table, after a blank line unless one is there, with none after it, and
 * takes the spaces that indent the server's header. */
function editCodexToml(
  text: string,
  server: Server,
  wrapper: string,
  toWrapper: boolean,
): string | null {
  const lines = text.split(/(?<=\n)/u);
  const own = tableSpan(lines, ["mcp_servers", SERVER]);
  if (own === null) {
    return null;
  }
  const [ownStart, ownEnd] = own;
  const commandLines = lines
    .slice(ownStart, ownEnd)
    .flatMap((line, at) => (keyOf(line) === "command" ? [ownStart + at] : []));
  const commandAt = commandLines[0];
  if (
    commandAt === undefined ||
    commandLines.length > 1 ||
    lines.slice(ownStart, ownEnd).some((line) => keyOf(line) === "env")
  ) {
    return null;
  }
  const commandLine =
    /^(\s*command\s*=\s*)("(?:[^"\\]|\\.)*"|'[^']*')(\s*(?:#.*)?)(\r?\n)?$/u.exec(
      lines[commandAt] ?? "",
    );
  if (commandLine === null) {
    return null;
  }
  const command = toWrapper ? wrapper : String(server.env[DRIVER_BIN]);
  const edited = [...lines];
  edited[commandAt] =
    `${commandLine[1] ?? ""}${sameKindOfString(commandLine[2] ?? "", command)}${commandLine[3] ?? ""}${commandLine[4] ?? ""}`;
  const envTable = tableSpan(lines, ["mcp_servers", SERVER, "env"]);
  if (!toWrapper) {
    if (envTable === null) {
      return null;
    }
    const binLines = lines
      .slice(envTable[0], envTable[1])
      .flatMap((line, at) =>
        keyOf(line) === DRIVER_BIN ? [envTable[0] + at] : [],
      );
    const binAt = binLines[0];
    if (binAt === undefined || binLines.length > 1) {
      return null;
    }
    edited.splice(binAt, 1);
    return edited.join("");
  }
  const binLine = `${DRIVER_BIN} = ${tomlString(server.command)}\n`;
  if (envTable !== null) {
    // After the table's last line that is not blank, a comment included.
    let at = envTable[1];
    while (at > envTable[0] && isBlank(lines[at - 1])) {
      at -= 1;
    }
    const before = edited[at - 1];
    if (before !== undefined && !before.endsWith("\n")) {
      edited[at - 1] = `${before}\n`;
    }
    edited.splice(at, 0, `${headerIndent(lines[envTable[0] - 1])}${binLine}`);
    return edited.join("");
  }
  // The server's sub-tables, such as [mcp_servers.cua-driver.tools.click], that follow it; tomlkit adds the env table
  // after the last of them, and does not keep the layout where one stands apart from the server.
  const within = (at: number) => {
    const found = headerOf(lines[at] ?? "")?.path ?? [];
    return (
      found.length > 2 && found[0] === "mcp_servers" && found[1] === SERVER
    );
  };
  let end = ownEnd;
  while (end < lines.length && within(end)) {
    end += 1;
    while (end < lines.length && !isHeaderLine(lines[end] ?? "")) {
      end += 1;
    }
  }
  if (lines.some((_, at) => (at < ownStart || at >= end) && within(at))) {
    return null;
  }
  const inner = headerOf(lines[ownStart - 1] ?? "")?.inner ?? "";
  const indent = headerIndent(lines[ownStart - 1]);
  edited.splice(
    end,
    0,
    `${isBlank(lines[end - 1]) ? "" : "\n"}${indent}[${inner}.env]\n`,
    `${indent}${binLine}`,
  );
  return edited.join("");
}

/** The spaces tomlkit indents a table's new header and keys with: the run of spaces in the indent of the header they
 * belong under, where a tab alone gives none. */
function headerIndent(header: string | undefined): string {
  const lead = /^\s*/u.exec(header ?? "")?.[0] ?? "";
  return /^[^ ]*( +)/u.exec(lead)?.[1] ?? "";
}

/** The file with its server pointed as wanted, or null when it needs no change. Fails with ServerLeft for a server
 * in a shape this does not move. */
function rewritten(
  data: Uint8Array,
  syntax: "json" | "toml",
  wrapper: string,
  toWrapper: boolean,
): Uint8Array | null {
  const text = utf8(data);
  let document: unknown;
  if (syntax === "json") {
    document = text.trim() === "" ? {} : JSON.parse(text);
  } else {
    document = Bun.TOML.parse(text);
  }
  const servers = isPlainRecord(document)
    ? document[syntax === "json" ? "mcpServers" : "mcp_servers"]
    : undefined;
  const raw = isPlainRecord(servers) ? servers[SERVER] : undefined;
  if (raw === undefined || raw === null) {
    return null;
  }
  const server = shapeOf(raw, wrapper);
  if (server === null) {
    throw new ServerLeft({ reason: OTHER_SHAPE });
  }
  if ((server.shape === "wrapper") === toWrapper) {
    return null;
  }
  const environment: Record<string, unknown> = { ...server.env };
  let command: string;
  if (toWrapper) {
    environment[DRIVER_BIN] = server.command;
    command = wrapper;
  } else {
    command = String(environment[DRIVER_BIN]);
    delete environment[DRIVER_BIN];
  }
  if (syntax === "json" && isPlainRecord(raw)) {
    // Claude Code writes the file as JSON.stringify(config, null, 2) does, so only the changed lines differ.
    raw["env"] = environment;
    raw["command"] = command;
    return new TextEncoder().encode(
      `${JSON.stringify(document, null, 2)}${text.endsWith("\n") ? "\n" : ""}`,
    );
  }
  const after = editCodexToml(text, server, wrapper, toWrapper);
  const expected =
    isPlainRecord(document) && isPlainRecord(servers) && isPlainRecord(raw)
      ? {
          ...document,
          mcp_servers: {
            ...servers,
            [SERVER]: { ...raw, command, env: environment },
          },
        }
      : null;
  let reread: unknown = null;
  try {
    reread = after === null ? null : Bun.TOML.parse(after);
  } catch {
    reread = null;
  }
  if (after === null || expected === null || !sameJsonValue(reread, expected)) {
    throw new ServerLeft({ reason: MORE_THAN_OURS });
  }
  return new TextEncoder().encode(after);
}

/** Claude Code's own lock on its config file: a folder beside the file, which Claude Code creates to take the lock and
 * removes to give it back. held() says whether the lock is still this one. */
const claudeLock = (file: string, pauseMs: number) => {
  const lock = `${file}.lock`;
  return Effect.acquireRelease(
    Effect.gen(function* () {
      for (let attempt = 0; attempt < LOCK_TRIES; attempt += 1) {
        const taken = yield* Effect.try({
          try: () => {
            try {
              fs.mkdirSync(lock);
            } catch (error) {
              if (errorCodeOf(error) === "EEXIST") {
                return null;
              }
              throw error;
            }
            return fs.statSync(lock, { bigint: true }).mtimeNs;
          },
          catch: (error) => new CuaMcpError({ message: osErrorText(error) }),
        });
        if (taken !== null) {
          return () => fs.statSync(lock, { bigint: true }).mtimeNs === taken;
        }
        yield* Effect.sleep(pauseMs);
      }
      return yield* new ServerLeft({
        reason:
          "a Claude Code process held its lock on the file, so the next pull tries again",
      });
    }),
    () =>
      Effect.sync(() => {
        try {
          fs.rmdirSync(lock);
        } catch {
          // Another process removed the folder, which leaves nothing to give back.
        }
      }),
  );
};

const reconcileFile = Effect.fn("reconcileFile")(function* (
  file: string,
  syntax: "json" | "toml",
  wrapper: string,
  toWrapper: boolean,
  apply: boolean,
  files: Files,
  pauseMs: number,
) {
  const attempt = <A>(run: () => A) =>
    Effect.try({
      try: run,
      catch: (error) =>
        error instanceof ServerLeft
          ? error
          : new CuaMcpError({
              message:
                error instanceof Error ? osErrorText(error) : String(error),
            }),
    });
  const data = yield* contents(file);
  if (
    data === null ||
    (yield* attempt(() => rewritten(data, syntax, wrapper, toWrapper))) === null
  ) {
    return false;
  }
  if (!apply) {
    return true;
  }
  const write = (held: () => boolean) =>
    Effect.gen(function* () {
      const before = yield* contents(file);
      const after =
        before === null
          ? null
          : yield* attempt(() => rewritten(before, syntax, wrapper, toWrapper));
      if (after === null) {
        return false;
      }
      if (!(yield* attempt(held))) {
        return yield* new ServerLeft({
          reason:
            "Claude Code took its lock back before the write, so the next pull tries again",
        });
      }
      yield* files.write(file, after, before);
      return true;
    });
  return syntax === "json"
    ? yield* Effect.scoped(Effect.flatMap(claudeLock(file, pauseMs), write))
    : yield* write(() => true);
});

export interface McpOptions {
  readonly apply: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** How long to wait between tries for Claude Code's lock. */
  readonly lockPauseMs?: number | undefined;
}

/** Point the cua-driver MCP server of Claude Code and Codex at cua-driver-defaults, the private dotfiles' wrapper, or
 * back at the driver, as the private checkout's config/cua-driver/mcp.toml says. A pull owns only the command and
 * CUA_DRIVER_BIN, and moves a server only between the driver and the wrapper; a server in any other shape is left as it
 * is and named. Null when the private checkout has no switch. */
export const reconcileMcpServers = Effect.fn("reconcileMcpServers")(function* (
  privateRoot: string,
  home: string,
  state: string,
  options: McpOptions,
) {
  const env = options.env;
  const toWrapper = yield* Effect.try({
    try: () => wanted(privateRoot, home),
    catch: (error) =>
      error instanceof CuaMcpError
        ? error
        : new CuaMcpError({
            message:
              error instanceof Error ? osErrorText(error) : String(error),
          }),
  });
  if (toWrapper === null) {
    return null;
  }
  const wrapper = path.join(home, ...CUA_WRAPPER.split("/"));
  const files = new Files(
    path.join(state, "mcp-server-backups", utcStamp(yield* wallClockNanos)),
  );
  const changed: Array<string> = [];
  const left: Array<readonly [string, string]> = [];
  const targets: ReadonlyArray<readonly [string, "json" | "toml"]> = [
    [claudeConfig(home, env), "json"],
    [
      path.join(DeviceRoots.current({ home, env }).codexHome, "config.toml"),
      "toml",
    ],
  ];
  for (const [file, syntax] of targets) {
    const where = homeRelative(home, file);
    const reason = yield* reconcileFile(
      file,
      syntax,
      wrapper,
      toWrapper,
      options.apply,
      files,
      options.lockPauseMs ?? LOCK_PAUSE_MS,
    ).pipe(
      Effect.map((moved) => {
        if (moved) {
          changed.push(where);
        }
        return null;
      }),
      Effect.catchTags({
        ServerLeft: (error: ServerLeft) => Effect.succeed(error.reason),
        ChangedDuringWriteError: () =>
          Effect.succeed(
            "it changed while the pull wrote it, so the next pull tries again",
          ),
        FilesError: (error) =>
          Effect.succeed(`it could not be read or written: ${error.message}`),
        CuaMcpError: (error: CuaMcpError) =>
          Effect.succeed(`it could not be read or written: ${error.message}`),
      }),
    );
    if (reason !== null) {
      left.push([where, reason]);
    }
  }
  return { toWrapper, changed, left } satisfies McpOutcome;
});
