import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effect, Option, Schema } from "effect";
import { jsonText } from "@dotfiles/platform/json";
import { compareCodeUnits } from "./host-state.ts";
import { osErrorText } from "./portable.ts";

const CATALOG = "marketplaces/codex-aligned";
const CATALOG_TREE = `${CATALOG}/plugins`;
const CACHE_TREE = "plugins/cache/codex-aligned";

const CatalogSchema = Schema.StructWithRest(
  Schema.Struct({
    plugins: Schema.Array(
      Schema.StructWithRest(
        Schema.Struct({
          name: Schema.String,
          version: Schema.String,
          source: Schema.String,
        }),
        [Schema.Record(Schema.String, Schema.Unknown)],
      ),
    ),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

const InstallRecordSchema = Schema.StructWithRest(
  Schema.Struct({
    plugins: Schema.Record(
      Schema.String,
      Schema.Array(
        Schema.StructWithRest(Schema.Struct({ installPath: Schema.String }), [
          Schema.Record(Schema.String, Schema.Unknown),
        ]),
      ),
    ),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

const NotesSchema = Schema.Record(Schema.String, Schema.Unknown);

const decodeCatalog = Schema.decodeOption(
  Schema.fromJsonString(CatalogSchema),
  { onExcessProperty: "error" },
);
const decodeInstallRecord = Schema.decodeOption(
  Schema.fromJsonString(InstallRecordSchema),
  { onExcessProperty: "error" },
);
const decodeNotes = Schema.decodeOption(Schema.fromJsonString(NotesSchema), {
  onExcessProperty: "error",
});

/** When this machine started, in seconds since the epoch, or null where that cannot be read, which removes nothing:
 * btime in /proc/stat on Linux, system uptime on macOS and Windows. */
export function machineStarted(options?: {
  readonly platform?: NodeJS.Platform;
  readonly uptime?: () => number;
  readonly nowMs?: () => number;
}): number | null {
  const platform = options?.platform ?? process.platform;
  if (platform === "win32" || platform === "darwin") {
    try {
      const up = (options?.uptime ?? os.uptime)();
      if (!Number.isFinite(up) || up <= 0) {
        return null;
      }
      return (options?.nowMs ?? Date.now)() / 1000 - up;
    } catch {
      return null;
    }
  }
  try {
    const line = fs
      .readFileSync("/proc/stat", "ascii")
      .split("\n")
      .find((entry) => entry.startsWith("btime "));
    const value = Number(line?.split(/\s+/u)[1]);
    return line === undefined || Number.isNaN(value) ? null : value;
  } catch {
    return null;
  }
}

function key(folder: string): string {
  const normal = path.resolve(folder);
  return process.platform === "win32" ? normal.toLowerCase() : normal;
}

function plainFolders(parent: string): Array<string> {
  let names: Array<fs.Dirent>;
  try {
    names = fs.readdirSync(parent, { withFileTypes: true });
  } catch {
    return [];
  }
  return names
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort(compareCodeUnits)
    .map((name) => path.join(parent, name));
}

/** Every version folder in the two trees. A name that starts with a dot is a work folder of a build in progress. */
export function builds(claudeHome: string): Array<string> {
  const found: Array<string> = [];
  for (const tree of [CATALOG_TREE, CACHE_TREE]) {
    for (const plugin of plainFolders(path.join(claudeHome, tree))) {
      found.push(
        ...plainFolders(plugin).filter(
          (build) => !path.basename(build).startsWith("."),
        ),
      );
    }
  }
  return found;
}

/** The builds a new session can load: each one the catalog offers, in both trees' spelling of its version, and each
 * one Claude Code's install record names at any scope. Null when either file cannot be read as expected. */
function current(claudeHome: string): ReadonlySet<string> | null {
  try {
    const catalog = Option.getOrNull(
      decodeCatalog(
        fs.readFileSync(
          path.join(claudeHome, CATALOG, ".claude-plugin", "marketplace.json"),
          "utf8",
        ),
      ),
    );
    const recordPath = path.join(
      claudeHome,
      "plugins",
      "installed_plugins.json",
    );
    const record = Option.getOrNull(
      decodeInstallRecord(
        fs.existsSync(recordPath)
          ? fs.readFileSync(recordPath, "utf8")
          : '{"plugins":{}}',
      ),
    );
    if (catalog === null || record === null) {
      return null;
    }
    const kept = new Set<string>();
    for (const plugin of catalog.plugins) {
      if (
        path.isAbsolute(plugin.source) ||
        plugin.source.split(/[/\\]/u).includes("..")
      ) {
        return null;
      }
      kept.add(key(path.join(claudeHome, CATALOG, plugin.source)));
      kept.add(
        key(
          path.join(
            claudeHome,
            CACHE_TREE,
            plugin.name,
            plugin.version.replaceAll("+", "-"),
          ),
        ),
      );
    }
    for (const entries of Object.values(record.plugins)) {
      for (const entry of entries) {
        kept.add(key(entry.installPath));
      }
    }
    return kept;
  } catch {
    return null;
  }
}

export class OldBuildsError extends Schema.TaggedError<
  OldBuildsError,
  { readonly brand: unique symbol }
>()("OldBuildsError", {
  message: Schema.String,
}) {}

export interface Sweep {
  readonly removed: ReadonlyArray<string>;
  /** Builds due for removal that could not be removed, with the reason. */
  readonly left: ReadonlyArray<readonly [string, string]>;
}

function sweep(
  claudeHome: string,
  notes: string,
  now: number,
  started: number | null,
): Sweep {
  const kept = current(claudeHome);
  if (kept === null) {
    return { removed: [], left: [] };
  }
  let noted: Readonly<Record<string, unknown>> = {};
  try {
    noted = Option.getOrElse(
      decodeNotes(fs.readFileSync(notes, "utf8")),
      () => ({}),
    );
  } catch {
    // A missing or unreadable note file notes each build anew.
  }
  const still: Record<string, number> = {};
  const removed: Array<string> = [];
  const left: Array<readonly [string, string]> = [];
  const catalogTree = key(path.join(claudeHome, CATALOG_TREE)) + path.sep;
  for (const build of builds(claudeHome)) {
    if (kept.has(key(build))) {
      continue;
    }
    const seen = noted[build];
    const at = typeof seen === "number" ? seen : now;
    if (
      key(build).startsWith(catalogTree) &&
      started !== null &&
      at < started
    ) {
      try {
        fs.rmSync(build, { recursive: true });
        removed.push(build);
        continue;
      } catch (error) {
        left.push([build, osErrorText(error)]);
      }
    }
    still[build] = at;
  }
  fs.mkdirSync(path.dirname(notes), { recursive: true });
  fs.writeFileSync(notes, `${jsonText(still, 2)}\n`, "utf8");
  return { removed, left };
}

/** Note each build that is no longer current, and remove the catalog builds noted before this machine started, which
 * no running session can still read. A build that is current again loses its note, so a later replacement notes it
 * anew. Cache builds are noted and kept. Nothing goes, and nothing is noted, when the catalog or Claude Code's install
 * record cannot be read as expected. */
export const sweepOldBuilds = (
  claudeHome: string,
  notes: string,
  now: number,
  started: number | null,
) =>
  Effect.try({
    try: () => sweep(claudeHome, notes, now, started),
    catch: (error) =>
      new OldBuildsError({ message: `${notes}: ${osErrorText(error)}` }),
  });
