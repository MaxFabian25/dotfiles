import * as fs from "node:fs";
import * as path from "node:path";

export interface WhichOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  /** Whether a bare name may match in the current folder (Windows default CWD or POSIX empty PATH entry). Defaults to true. */
  readonly includeCurrentDirectory?: boolean;
}

// What Python 3's shutil.which(name) returns: the first existing file on PATH that is not a folder and,
// on POSIX, is executable. A name with a folder part is looked up in that folder alone. On Windows the
// result keeps the case of the PATH folder and of the PATHEXT entry as they are written, a bare name tries
// each PATHEXT entry (and itself first when it already ends in one), and the current folder is searched
// first unless NoDefaultCurrentDirectoryInExePath is set. Bun.which returns another spelling there.
export function which(name: string, options: WhichOptions = {}): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const windows = platform === "win32";
  const variable = (key: string): string | undefined =>
    windows
      ? Object.entries(env).find(([k]) => k.toUpperCase() === key)?.[1]
      : env[key];
  const [folder, base] = windows ? splitWindows(name) : splitPosix(name);
  let folders: Array<string>;
  if (folder === "") {
    const searchPath = variable("PATH") ?? defaultSearchPath(platform);
    if (searchPath === "") {
      return null;
    }
    folders = searchPath.split(windows ? ";" : ":");
    if (options.includeCurrentDirectory === false) {
      folders = folders.filter((dir) => dir !== "" && dir !== ".");
    } else if (
      windows &&
      variable("NODEFAULTCURRENTDIRECTORYINEXEPATH") === undefined
    ) {
      folders.unshift(".");
    }
  } else {
    folders = [folder];
  }
  let files = [base];
  if (windows) {
    const extensions = (variable("PATHEXT") || WINDOWS_PATHEXT)
      .split(";")
      .filter((ext) => ext !== "")
      .map((ext) => ext.replace(/\.+$/u, ""));
    files = extensions.map((ext) => base + ext);
    const upper = base.toUpperCase();
    if (extensions.some((ext) => upper.endsWith(ext.toUpperCase()))) {
      files.unshift(base);
    }
  }
  const seen = new Set<string>();
  for (const dir of folders) {
    const key = windows ? dir.replaceAll("/", "\\").toLowerCase() : dir;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    for (const file of files) {
      const candidate = windows ? joinWindows(dir, file) : joinPosix(dir, file);
      if (isCommand(candidate, windows)) {
        return candidate;
      }
    }
  }
  return null;
}

const WINDOWS_PATHEXT = ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.WS;.MSC";

// Python's fallback when PATH is unset: os.defpath on Windows, and os.confstr("CS_PATH") on POSIX.
const DEFAULT_SEARCH_PATH: Partial<Record<NodeJS.Platform, string>> = {
  win32: ".;C:\\bin",
  darwin: "/usr/bin:/bin:/usr/sbin:/sbin",
};
const defaultSearchPath = (platform: NodeJS.Platform): string =>
  DEFAULT_SEARCH_PATH[platform] ?? "/bin:/usr/bin";

function isCommand(candidate: string, windows: boolean): boolean {
  try {
    const stat = fs.statSync(candidate, { throwIfNoEntry: false });
    if (stat === undefined || stat.isDirectory()) {
      return false;
    }
    if (!windows) {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

// posixpath.split: the head keeps a root made only of slashes and drops trailing slashes otherwise.
function splitPosix(name: string): readonly [string, string] {
  const at = name.lastIndexOf("/") + 1;
  const head = name.slice(0, at);
  return [
    /^\/*$/u.test(head) ? head : head.replace(/\/+$/u, ""),
    name.slice(at),
  ];
}

// ntpath.split: drive and root stay whole, and the rest of the head drops its trailing separators.
function splitWindows(name: string): readonly [string, string] {
  const { root } = path.win32.parse(name);
  const rest = name.slice(root.length);
  const at = Math.max(rest.lastIndexOf("\\"), rest.lastIndexOf("/")) + 1;
  return [root + rest.slice(0, at).replace(/[\\/]+$/u, ""), rest.slice(at)];
}

function joinPosix(dir: string, file: string): string {
  return dir === "" || dir.endsWith("/") ? dir + file : `${dir}/${file}`;
}

// ntpath.join for a file name with no separator or drive: a bare drive such as "C:" takes the name
// directly, as does a folder that already ends in a separator.
function joinWindows(dir: string, file: string): string {
  return dir === "" || /[\\/]$/u.test(dir) || /^.:$/su.test(dir)
    ? dir + file
    : `${dir}\\${file}`;
}
