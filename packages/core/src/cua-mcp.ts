import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { decodeJson } from "@dotfiles/platform";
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
import type { TomlDocument } from "./toml-edit.ts";
import { TomlEditError, editToml } from "./toml-edit.ts";
import { sameJsonValue } from "./windows-hooks.ts";

export const CUA_SWITCH = "config/cua-driver/mcp.toml";
export const CUA_FILTERS = "config/mcp-tool-filters/filters.json";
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
  /** Null when the servers are taken out. */
  readonly toWrapper: boolean | null;
  /** Pointed, or with apply off, waiting for that. */
  readonly changed: ReadonlyArray<string>;
  /** Where the server was taken out, or with apply off, still stands. */
  readonly removed: ReadonlyArray<string>;
  /** Where Codex's list of disabled tools gained names, or with apply off, lacks them. */
  readonly hidden: ReadonlyArray<string>;
  readonly left: ReadonlyArray<readonly [string, string]>;
}

export function mcpLines(outcome: McpOutcome, applied: boolean): Array<string> {
  const verb = `${applied ? "pointed" : "to point"}${outcome.toWrapper ? " at cua-driver-defaults" : " back at the driver"}`;
  return [
    ...outcome.removed.map(
      (where) =>
        `MCP server ${applied ? "removed" : "to remove"}: ${SERVER} in ${where}`,
    ),
    ...outcome.changed.map(
      (where) => `MCP server ${verb}: ${SERVER} in ${where}`,
    ),
    ...outcome.hidden.map(
      (where) =>
        `MCP server ${applied ? "now hides" : "to hide"} every tool that ${CUA_FILTERS} names: ${SERVER} in ${where}`,
    ),
    ...outcome.left.map(
      ([where, reason]) =>
        `MCP server left as it is: ${SERVER} in ${where}: ${reason}`,
    ),
  ];
}

/** Whether the servers run the wrapper, with null for no server at all, or null when the private checkout leaves them
 * alone. A server pointed at a wrapper that is not there would not start, so a missing wrapper points it back. Agents
 * without a server need the wrapper too, so the server stays until it is there. */
function wanted(
  privateRoot: string,
  home: string,
): { readonly toWrapper: boolean | null } | null {
  const switchPath = path.join(privateRoot, ...CUA_SWITCH.split("/"));
  if (!isFile(switchPath)) {
    return null;
  }
  const table: unknown = Bun.TOML.parse(
    utf8(new Uint8Array(fs.readFileSync(switchPath))),
  );
  if (
    !isPlainRecord(table) ||
    Object.keys(table).some((key) => key !== "wrapper" && key !== "server") ||
    typeof table["wrapper"] !== "boolean" ||
    ("server" in table && typeof table["server"] !== "boolean")
  ) {
    throw new CuaMcpError({
      message: `${CUA_SWITCH} must hold wrapper = true or false, and can hold server = true or false`,
    });
  }
  const delivered = isFile(path.join(home, ...CUA_WRAPPER.split("/")));
  return {
    toWrapper:
      delivered && table["server"] === false
        ? null
        : delivered && table["wrapper"],
  };
}

/** The tools of the driver that Codex must not show. An older private checkout names none. */
function toolsToHide(privateRoot: string): ReadonlyArray<string> {
  const file = path.join(privateRoot, ...CUA_FILTERS.split("/"));
  if (!isFile(file)) {
    return [];
  }
  const filters = decodeJson(utf8(new Uint8Array(fs.readFileSync(file))));
  const names = isPlainRecord(filters) ? filters["cua_browser_tools"] : null;
  if (
    !Array.isArray(names) ||
    !names.every((name): name is string => typeof name === "string")
  ) {
    throw new CuaMcpError({
      message: `${CUA_FILTERS} must hold a list of names in cua_browser_tools`,
    });
  }
  return names;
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
  "rewriting it would change more than this pull owns, so it stays as it is";

/** Claude Code writes the file as JSON.stringify(config, null, 2) does, so only the changed lines differ. */
const claudeBytes = (document: unknown, before: string): Uint8Array =>
  new TextEncoder().encode(
    `${JSON.stringify(document, null, 2)}${before.endsWith("\n") ? "\n" : ""}`,
  );

/** Takes a table out with the tables under it. The comments right above the next table stay. */
function takeOut(
  doc: TomlDocument,
  at: ReadonlyArray<string>,
  table: Readonly<Record<string, unknown>>,
): void {
  for (const [key, value] of Object.entries(table)) {
    if (isPlainRecord(value)) {
      takeOut(doc, [...at, key], value);
    } else {
      doc.delete([...at, key]);
    }
  }
  doc.dropEmptyTable(at);
}

/** The file with its server pointed as wanted, or taken out when toWrapper is null, or null when it needs no change.
 * Fails with ServerLeft for a server in a shape this does not move. */
function rewritten(
  data: Uint8Array,
  syntax: "json" | "toml",
  wrapper: string,
  toWrapper: boolean | null,
): Uint8Array | null {
  const text = utf8(data);
  let document: unknown;
  if (syntax === "json") {
    document = text.trim() === "" ? {} : decodeJson(text);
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
  if (server === null || !isPlainRecord(servers) || !isPlainRecord(raw)) {
    throw new ServerLeft({ reason: OTHER_SHAPE });
  }
  if ((server.shape === "wrapper") === toWrapper) {
    return null;
  }
  const environment: Record<string, unknown> = { ...server.env };
  let command = wrapper;
  if (toWrapper === null) {
    delete servers[SERVER];
  } else {
    if (toWrapper) {
      environment[DRIVER_BIN] = server.command;
    } else {
      command = String(environment[DRIVER_BIN]);
      delete environment[DRIVER_BIN];
    }
    raw["env"] = environment;
    raw["command"] = command;
  }
  if (syntax === "json") {
    return claudeBytes(document, text);
  }
  let after: string | null = null;
  try {
    after = editToml(text, (doc) => {
      if (toWrapper === null) {
        takeOut(doc, ["mcp_servers", SERVER], raw);
        return;
      }
      doc.set(["mcp_servers", SERVER, "command"], command);
      if (toWrapper) {
        doc.set(["mcp_servers", SERVER, "env", DRIVER_BIN], server.command);
      } else {
        doc.delete(["mcp_servers", SERVER, "env", DRIVER_BIN]);
      }
    });
    if (toWrapper) {
      // Ensure the rewritten layout can be reversed cleanly when switching back to the driver
      // (refuses dotted keys and inline env tables whose CUA_DRIVER_BIN delete cannot reverse).
      editToml(after, (doc) => {
        doc.delete(["mcp_servers", SERVER, "env", DRIVER_BIN]);
      });
    }
  } catch (error) {
    if (error instanceof TomlEditError) {
      after = null;
    } else {
      throw error;
    }
  }
  let reread: unknown = null;
  try {
    // The table of all servers goes with its last one.
    reread =
      after === null ? null : { mcp_servers: {}, ...Bun.TOML.parse(after) };
  } catch {
    reread = null;
  }
  if (after === null || !sameJsonValue(reread, document)) {
    throw new ServerLeft({ reason: MORE_THAN_OURS });
  }
  return new TextEncoder().encode(after);
}

/** Codex's config with these tools in the server's list of disabled ones, or null when it lacks none of them. The list
 * can hold the user's own names and comments, so this only adds. */
function hiding(
  data: Uint8Array,
  tools: ReadonlyArray<string>,
): Uint8Array | null {
  if (tools.length === 0) {
    return null;
  }
  const text = utf8(data);
  const document: unknown = Bun.TOML.parse(text);
  const servers = isPlainRecord(document) ? document["mcp_servers"] : null;
  const server = isPlainRecord(servers) ? servers[SERVER] : null;
  if (!isPlainRecord(server)) {
    return null;
  }
  const present = server["disabled_tools"] ?? [];
  const missing = tools.filter(
    (tool) => !Array.isArray(present) || !present.includes(tool),
  );
  if (missing.length === 0) {
    return null;
  }
  try {
    return new TextEncoder().encode(
      editToml(text, (doc) => {
        doc.addToList(["mcp_servers", SERVER, "disabled_tools"], missing);
      }),
    );
  } catch (error) {
    if (error instanceof TomlEditError) {
      throw new ServerLeft({
        reason: `its disabled_tools lacks ${missing.join(", ")}, and this can't add to it: ${error.message}`,
      });
    }
    throw error;
  }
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
    (held) =>
      Effect.sync(() => {
        try {
          if (held()) {
            fs.rmdirSync(lock);
          }
        } catch {
          // Another process removed the folder, which leaves nothing to give back.
        }
      }),
  );
};

const reconcileFile = Effect.fn("reconcileFile")(function* (
  file: string,
  syntax: "json" | "toml",
  edit: (data: Uint8Array) => Uint8Array | null,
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
  if (data === null || (yield* attempt(() => edit(data))) === null) {
    return false;
  }
  if (!apply) {
    return true;
  }
  const write = (held: () => boolean) =>
    Effect.gen(function* () {
      const before = yield* contents(file);
      const after = before === null ? null : yield* attempt(() => edit(before));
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
 * back at the driver, as the private checkout's config/cua-driver/mcp.toml says. With server = false there, both lose
 * the server, because each thread starts one of its own and agents have the command line. Apart from that, a pull owns
 * only the command and CUA_DRIVER_BIN, and moves a server only between the driver and the wrapper; a server in any other
 * shape is left as it is and named. In Codex's list of disabled tools it also adds the browser tools that the private
 * checkout hides, and removes none. Null when the private checkout has no switch. */
export const reconcileMcpServers = Effect.fn("reconcileMcpServers")(function* (
  privateRoot: string,
  home: string,
  state: string,
  options: McpOptions,
) {
  const env = options.env;
  const { wants, tools } = yield* Effect.try({
    try: () => {
      const servers = wanted(privateRoot, home);
      return {
        wants: servers,
        tools:
          servers === null || servers.toWrapper === null
            ? []
            : toolsToHide(privateRoot),
      };
    },
    catch: (error) =>
      error instanceof CuaMcpError
        ? error
        : new CuaMcpError({
            message:
              error instanceof Error ? osErrorText(error) : String(error),
          }),
  });
  if (wants === null) {
    return null;
  }
  const { toWrapper } = wants;
  const wrapper = path.join(home, ...CUA_WRAPPER.split("/"));
  const files = new Files(
    path.join(state, "mcp-server-backups", utcStamp(yield* wallClockNanos)),
  );
  const changed: Array<string> = [];
  const removed: Array<string> = [];
  const hidden: Array<string> = [];
  const left: Array<readonly [string, string]> = [];
  const codexConfig = path.join(
    DeviceRoots.current({ home, env }).codexHome,
    "config.toml",
  );
  const point = (syntax: "json" | "toml") => (data: Uint8Array) =>
    rewritten(data, syntax, wrapper, toWrapper);
  const moved = toWrapper === null ? removed : changed;
  const steps = [
    [claudeConfig(home, env), "json", point("json"), moved],
    [codexConfig, "toml", point("toml"), moved],
    [codexConfig, "toml", (data: Uint8Array) => hiding(data, tools), hidden],
  ] as const;
  for (const [file, syntax, edit, done] of steps) {
    const where = homeRelative(home, file);
    const reason = yield* reconcileFile(
      file,
      syntax,
      edit,
      options.apply,
      files,
      options.lockPauseMs ?? LOCK_PAUSE_MS,
    ).pipe(
      Effect.map((edited) => {
        if (edited) {
          done.push(where);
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
  return { toWrapper, changed, removed, hidden, left } satisfies McpOutcome;
});
