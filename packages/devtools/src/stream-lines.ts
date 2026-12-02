import * as os from "node:os";
import * as path from "node:path";
import { locateCli, which } from "@dotfiles/core";

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export const defaultCliIo: CliIo = {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

export function stringifyUnknown(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return String(value);
  }
  if (value === null || value === undefined) {
    return "";
  }
  try {
    return JSON.stringify(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

export async function raceTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<
  { readonly timedOut: false; readonly value: T } | { readonly timedOut: true }
> {
  if (timeoutMs <= 0) {
    return { timedOut: true };
  }
  return Promise.race([
    promise.then((value) => ({ timedOut: false as const, value })),
    Bun.sleep(timeoutMs).then(() => ({ timedOut: true as const })),
  ]);
}

export function quoteCmdArg(arg: string): string {
  if (!/[\s"&|<>^()]/u.test(arg) && arg.length > 0) {
    return arg;
  }
  return `"${arg.replaceAll('"', '\\"')}"`;
}

export function wrapWindowsCmd(
  command: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
): { readonly command: Array<string>; readonly isWindowsCmd: boolean } {
  const first = command[0] ?? "";
  const ext = path.extname(first).toLowerCase();
  if (process.platform === "win32" && (ext === ".cmd" || ext === ".bat")) {
    const comspec = env["COMSPEC"] ?? "cmd.exe";
    return {
      command: [comspec, "/d", "/s", "/c", command.map(quoteCmdArg).join(" ")],
      isWindowsCmd: true,
    };
  }
  return { command: [...command], isWindowsCmd: false };
}

export function discoverWindowsCodexAppCli(): string | undefined {
  if (process.platform !== "win32") {
    return undefined;
  }
  try {
    const psCommand =
      "$p = Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1; if ($p) { Join-Path $p.InstallLocation 'app/resources/codex.exe' }";
    const result = Bun.spawnSync(
      [
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        psCommand,
      ],
      { stdout: "pipe", stderr: "ignore", timeout: 15_000 },
    );
    if (result.exitCode === 0) {
      const out = new TextDecoder("utf-8").decode(result.stdout).trim();
      return out.length > 0 ? out : undefined;
    }
  } catch {
    // ignore discovery failures
  }
  return undefined;
}

export function resolveCodexCli(
  explicitCli: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  if (explicitCli !== undefined && explicitCli.length > 0) {
    return explicitCli;
  }
  const hasOverride =
    env["CODEX_CLI"] !== undefined && env["CODEX_CLI"].length > 0;
  const appCandidate = hasOverride
    ? undefined
    : process.platform === "darwin"
      ? "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex"
      : process.platform === "win32"
        ? discoverWindowsCodexAppCli()
        : undefined;
  return locateCli("CODEX_CLI", "codex", [appCandidate], env);
}

export function resolveClaudeCli(
  explicitCli: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
  homeDir: string = os.homedir(),
): string | undefined {
  if (explicitCli !== undefined && explicitCli.length > 0) {
    return explicitCli;
  }
  const local = path.join(
    homeDir,
    ".local",
    "bin",
    process.platform === "win32" ? "claude.exe" : "claude",
  );
  return locateCli(
    "CLAUDE_CLI",
    "claude",
    [which("claude") ?? undefined, local],
    env,
  );
}

export type LineReadResult =
  | { readonly kind: "line"; readonly value: string }
  | { readonly kind: "eof" }
  | { readonly kind: "timeout" };

export class AsyncLineReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder("utf-8");
  private buffer = "";
  private eof = false;
  private pendingRead: ReturnType<
    ReadableStreamDefaultReader<Uint8Array>["read"]
  > | null = null;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  async nextLine(timeoutMs: number): Promise<LineReadResult> {
    while (true) {
      const nl = this.buffer.indexOf("\n");
      if (nl >= 0) {
        const line = this.buffer.slice(0, nl).replace(/\r$/u, "");
        this.buffer = this.buffer.slice(nl + 1);
        return { kind: "line", value: line };
      }
      if (this.eof) {
        if (this.buffer.length > 0) {
          const rest = this.buffer.replace(/\r$/u, "");
          this.buffer = "";
          return { kind: "line", value: rest };
        }
        return { kind: "eof" };
      }
      if (timeoutMs <= 0) {
        return { kind: "timeout" };
      }
      const readPromise = this.pendingRead ?? this.reader.read();
      this.pendingRead = readPromise;
      const raced = await raceTimeout(readPromise, timeoutMs);
      if (raced.timedOut) {
        return { kind: "timeout" };
      }
      this.pendingRead = null;
      const chunk = raced.value;
      if (chunk.done) {
        this.eof = true;
        this.buffer += this.decoder.decode();
      } else {
        this.buffer += this.decoder.decode(chunk.value, { stream: true });
      }
    }
  }

  async close(): Promise<void> {
    try {
      await this.reader.cancel();
    } catch {
      // ignore cancellation errors during teardown
    }
  }
}

export function cleanEnvRecord(
  source: Readonly<Record<string, string | undefined>>,
  predicate?: (key: string) => boolean,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && (predicate === undefined || predicate(key))) {
      out[key] = value;
    }
  }
  return out;
}
