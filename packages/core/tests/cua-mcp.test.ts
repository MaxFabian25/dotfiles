import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { withTempDirEffect } from "@dotfiles/platform/testing";
import { Effect } from "effect";
import {
  CUA_FILTERS,
  CUA_SWITCH as CUA_SWITCH_FOR_TESTS,
  HOME_SOURCE,
  reconcileMcpServers,
} from "../src/index.ts";
import { asRecord } from "./apply-fixtures.ts";
import {
  commitRelease,
  dig,
  fakeSync,
  gitIn,
  listener,
  Pair,
  readPullRun,
  releaseRemoval,
  runIdOf,
  runPull,
} from "./pull-fixtures.ts";

// The servers as the user registered them by hand: WSL's through the vendor installer's link, Omarchy's from its
// package, each with the environment the private dotfiles' config/cua-driver/README.md gives it.
const HOSTS = {
  wsl: [
    "/home/u/.local/bin/cua-driver",
    {
      DISPLAY: ":99",
      CUA_DRIVER_PERMISSION_MODE: "unrestricted",
      CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS: "1",
    },
  ],
  omarchy: [
    "/usr/lib/cua-driver/cua-driver",
    {
      CUA_DRIVER_PERMISSION_MODE: "unrestricted",
      CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS: "1",
      CUA_DRIVER_RS_ENABLE_WAYLAND: "1",
    },
  ],
} as const;

function claudeJson(
  command: string,
  env: Readonly<Record<string, string>>,
): string {
  const document = {
    numStartups: 3,
    projects: { "/home/u": { hasTrustDialogAccepted: true } },
    mcpServers: {
      "cua-driver": { type: "stdio", command, args: ["mcp"], env },
    },
    pluginUsage: { pstack: 2 },
    lastPrompt: "Gør det – ✓",
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

function codexToml(
  command: string,
  env: Readonly<Record<string, string>>,
): string {
  const variables = Object.entries(env)
    .map(([name, value]) => `${name} = "${value}"\n`)
    .join("");
  return (
    'model = "gpt"\n\n[mcp_servers.cua-driver]\n' +
    `command = "${command}"\nargs = ["mcp"]\ndisabled_tools = ["zoom"]\n\n` +
    `[mcp_servers.cua-driver.env]\n${variables}\n` +
    '[mcp_servers.rea]\nenabled = false\ncommand = "npx"\n'
  );
}

const pairs: Array<Pair> = [];
afterEach(() => {
  for (const made of pairs.splice(0)) {
    made.dispose();
  }
});

class Servers {
  readonly pair = new Pair();
  readonly claude = path.join(this.pair.home, ".claude.json");
  readonly codex = path.join(this.pair.home, ".codex/config.toml");
  readonly wrapper = path.join(
    this.pair.home,
    ".local/bin/cua-driver-defaults",
  );
  driver = "";
  env: Readonly<Record<string, string>> = {};
  originals: readonly [string, string] = ["", ""];

  constructor() {
    pairs.push(this.pair);
    const wrapper = `${HOME_SOURCE}/.local/bin/cua-driver-defaults`;
    commitRelease(this.pair.private, wrapper, "#!/usr/bin/env python3\n");
    fs.chmodSync(path.join(this.pair.private, wrapper), 0o755);
    gitIn(this.pair.private, "add", wrapper);
    gitIn(
      this.pair.private,
      "-c",
      "user.email=t@example.invalid",
      "-c",
      "user.name=T",
      "commit",
      "-qm",
      "mode",
    );
    this.toggle(true);
    this.machine("wsl");
  }

  toggle(wrapper: boolean, server = ""): void {
    commitRelease(
      this.pair.private,
      CUA_SWITCH_FOR_TESTS,
      `wrapper = ${String(wrapper)}\n${server}`,
    );
  }

  hide(filters: unknown): void {
    commitRelease(this.pair.private, CUA_FILTERS, JSON.stringify(filters));
  }

  machine(host: keyof typeof HOSTS): void {
    [this.driver, this.env] = HOSTS[host];
    fs.mkdirSync(path.dirname(this.codex), { recursive: true });
    fs.writeFileSync(this.claude, claudeJson(this.driver, this.env));
    fs.writeFileSync(this.codex, codexToml(this.driver, this.env));
    this.originals = [
      fs.readFileSync(this.claude, "utf8"),
      fs.readFileSync(this.codex, "utf8"),
    ];
  }

  async pull(
    options: {
      readonly status?: 0 | 1 | 2 | 3;
      readonly apply?: boolean;
      readonly platform?: NodeJS.Platform;
    } = {},
  ) {
    const heard = listener();
    const ending = await runPull(this.pair, {
      apply: options.apply ?? true,
      platform: options.platform ?? "linux",
      heard,
      sync: fakeSync(options.status ?? 0).layer,
    });
    return [
      ending.exitCode,
      heard.out.map((line) => `${line}\n`).join(""),
      heard.err.map((line) => `${line}\n`).join(""),
    ] as const;
  }

  servers(): readonly [unknown, unknown] {
    const toml: unknown = Bun.TOML.parse(fs.readFileSync(this.codex, "utf8"));
    const claude: unknown = JSON.parse(fs.readFileSync(this.claude, "utf8"));
    return [
      dig(claude, "mcpServers", "cua-driver"),
      dig(toml, "mcp_servers", "cua-driver"),
    ];
  }

  commands(): readonly [unknown, unknown] {
    const [claude, codex] = this.servers();
    return [dig(claude, "command"), dig(codex, "command")];
  }

  files(): readonly [string, string] {
    return [
      fs.readFileSync(this.claude, "utf8"),
      fs.readFileSync(this.codex, "utf8"),
    ];
  }

  delivered(): void {
    fs.mkdirSync(path.dirname(this.wrapper), { recursive: true });
    fs.writeFileSync(this.wrapper, "#!/usr/bin/env python3\n");
    fs.chmodSync(this.wrapper, 0o755);
  }
}

describe.skipIf(process.platform === "win32")(
  "a pull points the cua-driver MCP servers",
  () => {
    test("at the wrapper in both hosts, changing only the server's two fields, and a second pull changes nothing", async () => {
      for (const host of ["wsl", "omarchy"] as const) {
        const s = new Servers();
        s.machine(host);
        const [status, out, err] = await s.pull();
        expect([status, err]).toEqual([0, ""]);
        expect(out).toContain(
          "MCP server pointed at cua-driver-defaults: cua-driver in ~/.claude.json\n" +
            "MCP server pointed at cua-driver-defaults: cua-driver in ~/.codex/config.toml\n",
        );
        const [claude, codex] = s.servers();
        expect(claude).toEqual({
          type: "stdio",
          command: s.wrapper,
          args: ["mcp"],
          env: { ...s.env, CUA_DRIVER_BIN: s.driver },
        });
        expect(codex).toEqual({
          command: s.wrapper,
          args: ["mcp"],
          disabled_tools: ["zoom"],
          env: { ...s.env, CUA_DRIVER_BIN: s.driver },
        });
        const others = (text: string) => {
          const parsed: unknown = JSON.parse(text);
          return typeof parsed === "object" && parsed !== null
            ? Object.entries(parsed).filter(([key]) => key !== "mcpServers")
            : [];
        };
        expect(others(fs.readFileSync(s.claude, "utf8"))).toEqual(
          others(s.originals[0]),
        );
        expect(s.files()[1]).toBe(
          s.originals[1]
            .replace(`command = "${s.driver}"`, `command = "${s.wrapper}"`)
            .replace(
              "\n\n[mcp_servers.rea]",
              `\nCUA_DRIVER_BIN = "${s.driver}"\n\n[mcp_servers.rea]`,
            ),
        );
        expect(fs.existsSync(`${s.claude}.lock`)).toBe(false);
        const before = s.files();
        expect(await s.pull()).toEqual([0, "", ""]);
        expect(s.files()).toEqual(before);
      }
    });

    test("each file is saved before its first change", async () => {
      const s = new Servers();
      await s.pull();
      const backups = path.join(s.pair.state, "mcp-server-backups");
      const saved = fs.readdirSync(backups).flatMap((stamp) =>
        fs
          .readdirSync(path.join(backups, stamp))
          .filter((name) => name.startsWith("0"))
          .sort()
          .map((name) =>
            fs.readFileSync(path.join(backups, stamp, name), "utf8"),
          ),
      );
      expect(saved).toEqual([...s.originals]);
    });

    test("wrapper = false points each server back to the command it had, byte for byte", async () => {
      const s = new Servers();
      await s.pull();
      s.toggle(false);
      const [status, out, err] = await s.pull();
      expect([status, err]).toEqual([0, ""]);
      expect(out).toBe(
        "MCP server pointed back at the driver: cua-driver in ~/.claude.json\n" +
          "MCP server pointed back at the driver: cua-driver in ~/.codex/config.toml\n",
      );
      expect(s.files()).toEqual([...s.originals]);
      expect(await s.pull()).toEqual([0, "", ""]);
    });

    test("server = false takes the server out of both hosts and leaves everything else", async () => {
      const s = new Servers();
      const own = { type: "stdio", command: "npx", args: ["mine"], env: {} };
      const before = asRecord(JSON.parse(s.originals[0]));
      const withOwn = {
        ...before,
        mcpServers: { ...asRecord(before["mcpServers"]), mine: own },
      };
      fs.writeFileSync(s.claude, `${JSON.stringify(withOwn, null, 2)}\n`);
      const rest =
        '# mine\n[mcp_servers.rea]\nenabled = false\ncommand = "npx"\n';
      fs.writeFileSync(
        s.codex,
        s.originals[1].replace(
          "[mcp_servers.rea]",
          "# mine\n[mcp_servers.rea]",
        ),
      );
      await s.pull();
      expect(s.commands()).toEqual([s.wrapper, s.wrapper]);
      const pointed = s.files();
      s.toggle(true, "server = false\n");
      s.hide({ cua_browser_tools: ["page"] });
      expect(await s.pull({ apply: false })).toEqual([
        1,
        "MCP server to remove: cua-driver in ~/.claude.json\n" +
          "MCP server to remove: cua-driver in ~/.codex/config.toml\n",
        "",
      ]);
      expect(s.files()).toEqual(pointed);
      expect(await s.pull()).toEqual([
        0,
        "MCP server removed: cua-driver in ~/.claude.json\n" +
          "MCP server removed: cua-driver in ~/.codex/config.toml\n",
        "",
      ]);
      expect(s.files()).toEqual([
        `${JSON.stringify({ ...before, mcpServers: { mine: own } }, null, 2)}\n`,
        `model = "gpt"\n\n${rest}`,
      ]);
      const backups = path.join(s.pair.state, "mcp-server-backups");
      const [, stamp = ""] = fs.readdirSync(backups).sort();
      expect(
        fs
          .readdirSync(path.join(backups, stamp))
          .filter((name) => name.startsWith("0"))
          .sort()
          .map((name) =>
            fs.readFileSync(path.join(backups, stamp, name), "utf8"),
          ),
      ).toEqual([...pointed]);
      const after = s.files();
      expect(await s.pull()).toEqual([0, "", ""]);
      expect(s.files()).toEqual(after);
    });

    test("server = false leaves both servers until the wrapper, which agents need instead, is on the disk", async () => {
      const s = new Servers();
      s.toggle(true, "server = false\n");
      releaseRemoval(
        s.pair.private,
        `${HOME_SOURCE}/.local/bin/cua-driver-defaults`,
      );
      expect((await s.pull())[0]).toBe(0);
      expect(s.files()).toEqual([...s.originals]);
      s.delivered();
      expect((await s.pull())[1]).toBe(
        "MCP server removed: cua-driver in ~/.claude.json\n" +
          "MCP server removed: cua-driver in ~/.codex/config.toml\n",
      );
    });

    test("server = false takes out Codex's last server with the choices saved for its tools", async () => {
      const s = new Servers();
      s.toggle(true, "server = false\n");
      const kept = 'model = "gpt"\n\n[profiles.mine]\nmodel = "other"\n';
      for (const env of ["", "[mcp_servers.cua-driver.env]\n"]) {
        fs.writeFileSync(
          s.codex,
          kept.replace(
            "[profiles.mine]",
            `[mcp_servers.cua-driver]\ncommand = "${s.driver}"\nargs = ["mcp"]\n\n${env}` +
              '[mcp_servers.cua-driver.tools.click]\napproval_mode = "approve"\n\n[profiles.mine]',
          ),
        );
        expect((await s.pull())[0]).toBe(0);
        expect(s.files()[1]).toBe(kept);
      }
    });

    test("server = false leaves a server in another shape or layout, and server = true changes nothing", async () => {
      const s = new Servers();
      const text = `${JSON.stringify({ mcpServers: { "cua-driver": { command: "/opt/driver/run", args: ["mcp"] } } }, null, 2)}\n`;
      fs.writeFileSync(s.claude, text);
      s.toggle(true, "server = false\n");
      for (const env of ['{ DISPLAY = ":99" }', "{}"]) {
        const layout = `[mcp_servers.cua-driver]\ncommand = "${s.driver}"\nargs = ["mcp"]\nenv = ${env}\n`;
        fs.writeFileSync(s.codex, layout);
        const [status, , err] = await s.pull();
        expect(status).toBe(1);
        expect(err).toMatch(
          /^MCP server left as it is: cua-driver in ~\/\.claude\.json: .+\nMCP server left as it is: cua-driver in ~\/\.codex\/config\.toml: .+\n$/u,
        );
        expect(s.files()).toEqual([text, layout]);
      }
      fs.writeFileSync(s.codex, "[mcp_servers\n");
      const [, , said] = await s.pull();
      expect(said.split("~/.codex/config.toml: ")).toHaveLength(2);

      const kept = new Servers();
      kept.toggle(true, "server = true\n");
      expect((await kept.pull())[0]).toBe(0);
      expect(kept.commands()).toEqual([kept.wrapper, kept.wrapper]);
    });

    test("a check names each server it would point and changes nothing", async () => {
      const s = new Servers();
      s.delivered();
      expect(await s.pull({ apply: false })).toEqual([
        1,
        "MCP server to point at cua-driver-defaults: cua-driver in ~/.claude.json\n" +
          "MCP server to point at cua-driver-defaults: cua-driver in ~/.codex/config.toml\n",
        "",
      ]);
      expect(s.files()).toEqual([...s.originals]);
    });

    test("nothing changes without the switch, on Windows, or after a blocked sync", async () => {
      const s = new Servers();
      s.delivered();
      for (const platform of ["win32"] as const) {
        expect(await s.pull({ platform })).toEqual([0, "", ""]);
      }
      for (const status of [2, 3] as const) {
        expect((await s.pull({ status }))[0]).toBe(status);
      }
      releaseRemoval(s.pair.private, CUA_SWITCH_FOR_TESTS);
      const [status, out] = await s.pull();
      expect(status).toBe(0);
      expect(out).not.toContain("MCP server");
      expect(s.files()).toEqual([...s.originals]);
    });

    test("a host without the server gets none", async () => {
      const s = new Servers();
      fs.writeFileSync(s.claude, '{"numStartups": 3}\n');
      fs.rmSync(s.codex);
      expect((await s.pull())[0]).toBe(0);
      expect(fs.readFileSync(s.claude, "utf8")).toBe('{"numStartups": 3}\n');
      expect(fs.existsSync(s.codex)).toBe(false);
    });

    test("a server in another shape is left as it is and named", async () => {
      const s = new Servers();
      const shapes = {
        "another command": { command: "/opt/driver/run", args: ["mcp"] },
        "more arguments": { command: s.driver, args: ["mcp", "--verbose"] },
        "a URL": { type: "http", url: "http://127.0.0.1:9/mcp" },
        "another transport": { type: "sse", command: s.driver, args: ["mcp"] },
        "a driver of its own": {
          command: s.driver,
          args: ["mcp"],
          env: { CUA_DRIVER_BIN: "/opt/cua-driver" },
        },
        // A key that holds null is there, as Python's dict.get reads it, so it is neither the default nor a table.
        "a null type": { type: null, command: s.driver, args: ["mcp"] },
        "a null env": { command: s.driver, args: ["mcp"], env: null },
      };
      for (const server of Object.values(shapes)) {
        const text = `${JSON.stringify({ mcpServers: { "cua-driver": server } }, null, 2)}\n`;
        fs.writeFileSync(s.claude, text);
        const [status, , err] = await s.pull();
        expect(status).toBe(1);
        expect(err).toMatch(
          /^MCP server left as it is: cua-driver in ~\/\.claude\.json: /u,
        );
        expect(fs.readFileSync(s.claude, "utf8")).toBe(text);
        expect(s.commands()[1]).toBe(s.wrapper);
      }
    });

    test("the pull waits for Claude Code's lock, and leaves the file to the next pull while it is held", async () => {
      const s = new Servers();
      const lock = `${s.claude}.lock`;
      fs.mkdirSync(lock);
      const [status, , err] = await s.pull();
      expect(status).toBe(1);
      expect(err).toBe(
        "MCP server left as it is: cua-driver in ~/.claude.json: a Claude Code process held its lock on the file, so the next pull tries again\n",
      );
      expect(fs.statSync(lock).isDirectory()).toBe(true);
      expect(s.files()[0]).toBe(s.originals[0]);
      expect(s.commands()[1]).toBe(s.wrapper);
      fs.rmdirSync(lock);
      const [again, out] = await s.pull();
      expect([again, out]).toEqual([
        0,
        "MCP server pointed at cua-driver-defaults: cua-driver in ~/.claude.json\n",
      ]);
    });

    test("a lock given back while the pull waits lets it point the server", async () => {
      const s = new Servers();
      const lock = `${s.claude}.lock`;
      fs.mkdirSync(lock);
      const heard = listener();
      const pending = runPull(s.pair, {
        apply: true,
        heard,
        mcpLockPauseMs: 50,
      });
      await Bun.sleep(200);
      fs.rmdirSync(lock);
      const ending = await pending;
      expect([ending.exitCode, heard.err]).toEqual([0, []]);
      expect(heard.out).toContain(
        "MCP server pointed at cua-driver-defaults: cua-driver in ~/.claude.json",
      );
      expect(fs.existsSync(lock)).toBe(false);
    });

    test("a lock Claude Code takes back between the pull's read and its write leaves the file to the next pull", async () => {
      const s = new Servers();
      const lock = `${s.claude}.lock`;
      const read = fs.readFileSync;
      let takenBack = false;
      // Claude Code gives its lock up and takes it again while the pull holds the file's bytes, which only a read of
      // the file under the pull's own lock can show.
      const takeBack = (...args: Parameters<typeof fs.readFileSync>) => {
        if (!takenBack && args[0] === s.claude && fs.existsSync(lock)) {
          takenBack = true;
          fs.rmdirSync(lock);
          fs.mkdirSync(lock);
          fs.utimesSync(lock, 1_000, 1_000);
        }
        return read(...args);
      };
      // SAFETY: takeBack passes every argument to readFileSync itself, so it returns what each overload returns.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one typed arrow cannot implement readFileSync's overloads
      const hook = takeBack as typeof fs.readFileSync;
      const spy = spyOn(fs, "readFileSync").mockImplementation(hook);
      try {
        const [status, , err] = await s.pull();
        expect(takenBack).toBe(true);
        expect(status).toBe(1);
        expect(err).toBe(
          "MCP server left as it is: cua-driver in ~/.claude.json: Claude Code took its lock back before the write, so the next pull tries again\n",
        );
      } finally {
        spy.mockRestore();
      }
      expect(s.files()[0]).toBe(s.originals[0]);
      expect(s.commands()[1]).toBe(s.wrapper);
      expect(fs.existsSync(lock)).toBe(true);
    });

    test("a linked .claude.json is locked beside the link and stays a link", async () => {
      const s = new Servers();
      const target = path.join(s.pair.home, "state/claude.json");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(s.claude, target);
      fs.symlinkSync(target, s.claude);
      const lock = `${s.claude}.lock`;
      fs.mkdirSync(lock);
      expect((await s.pull())[0]).toBe(1);
      expect(fs.readFileSync(target, "utf8")).toBe(s.originals[0]);
      fs.rmdirSync(lock);
      expect((await s.pull())[0]).toBe(0);
      expect(fs.lstatSync(s.claude).isSymbolicLink()).toBe(true);
      expect(s.commands()[0]).toBe(s.wrapper);
      expect([fs.existsSync(lock), fs.existsSync(`${target}.lock`)]).toEqual([
        false,
        false,
      ]);
    });

    test("a lone surrogate escape comes back as Claude Code wrote it", async () => {
      const s = new Servers();
      fs.writeFileSync(
        s.claude,
        s.originals[0].replace("Gør det – ✓", "Gør det \\ud83d"),
      );
      const original = fs.readFileSync(s.claude, "utf8");
      expect((await s.pull())[0]).toBe(0);
      expect(s.commands()[0]).toBe(s.wrapper);
      s.toggle(false);
      expect((await s.pull())[0]).toBe(0);
      expect(fs.readFileSync(s.claude, "utf8")).toBe(original);
    });

    test("a .claude.json that holds no JSON is left as it is and named", async () => {
      const s = new Servers();
      const text = '{"mcpServers": {"cua-driver":';
      fs.writeFileSync(s.claude, text);
      const [status, , err] = await s.pull();
      expect(status).toBe(1);
      expect(err).toContain(".claude.json");
      expect(fs.readFileSync(s.claude, "utf8")).toBe(text);
    });

    test("a Codex layout this does not rewrite line for line is left as it is", async () => {
      const s = new Servers();
      for (const layout of [
        '[mcp_servers]\ncua-driver.command = "{0}"\ncua-driver.args = ["mcp"]\n',
        'mcp_servers.cua-driver.command = "{0}"\nmcp_servers.cua-driver.args = ["mcp"]\n',
        '[mcp_servers.cua-driver]\ncommand = "{0}"\nargs = ["mcp"]\nenv = { DISPLAY = ":99" }\n',
      ]) {
        s.machine("wsl");
        fs.writeFileSync(s.codex, layout.replace("{0}", s.driver));
        const [status, , err] = await s.pull();
        expect(status).toBe(1);
        expect(err).toBe(
          "MCP server left as it is: cua-driver in ~/.codex/config.toml: rewriting it would change more than this pull owns, so it stays as it is\n",
        );
        expect(s.files()[1]).toBe(layout.replace("{0}", s.driver));
        expect(s.commands()[0]).toBe(s.wrapper);
      }
    });

    test("a server without an env table and with later tools tables gets one, and keeps its tools", async () => {
      for (const layout of [
        '[mcp_servers.cua-driver]\ncommand = "{0}"\nargs = ["mcp"]\n\n[mcp_servers.rea]\ncommand = "npx"\n\n' +
          '[mcp_servers.cua-driver.tools.click]\napproval_mode = "approve"\n',
        '[mcp_servers.cua-driver]\ncommand = "{0}"\nargs = ["mcp"]\n\n' +
          '[mcp_servers.cua-driver.tools.click]\napproval_mode = "approve"\n\n[mcp_servers.rea]\ncommand = "npx"\n',
      ]) {
        const s = new Servers();
        fs.writeFileSync(s.codex, layout.replace("{0}", s.driver));
        expect((await s.pull())[0]).toBe(0);
        expect(s.servers()[1]).toEqual({
          command: s.wrapper,
          args: ["mcp"],
          env: { CUA_DRIVER_BIN: s.driver },
          tools: { click: { approval_mode: "approve" } },
        });
        s.toggle(false);
        expect((await s.pull())[0]).toBe(0);
        expect(s.servers()[1]).toEqual({
          command: s.driver,
          args: ["mcp"],
          env: {},
          tools: { click: { approval_mode: "approve" } },
        });
      }
    });

    test("a switch that holds something else withholds the applied receipt and leaves configs untouched", async () => {
      const s = new Servers();
      for (const text of [
        'wrapper = "yes"\n',
        "server = false\n",
        'wrapper = true\nserver = "no"\n',
        "wrapper = true\nalso = 1\n",
        "wrapper = \n",
      ]) {
        commitRelease(s.pair.private, CUA_SWITCH_FOR_TESTS, text);
        const [status, , err] = await s.pull();
        expect(status).toBe(1);
        expect(err).toStartWith("MCP servers not pointed: ");
        expect(fs.existsSync(s.pair.receipt)).toBe(false);
      }
      expect(s.files()).toEqual([...s.originals]);
    });
  },
);

describe.skipIf(process.platform === "win32")(
  "a pull hides the driver's browser tools from Codex",
  () => {
    const hidden = (s: Servers) => dig(s.servers()[1], "disabled_tools");
    const filters = { cua_browser_tools: ["browser_click", "page"] };

    test("by adding the names that its list lacks, once, and saves the file first", async () => {
      const s = new Servers();
      s.delivered();
      s.toggle(false);
      s.hide(filters);
      const [status, out, err] = await s.pull();
      expect([status, err]).toEqual([0, ""]);
      expect(out).toBe(
        `MCP server now hides every tool that ${CUA_FILTERS} names: cua-driver in ~/.codex/config.toml\n`,
      );
      expect(s.files()).toEqual([
        s.originals[0],
        s.originals[1].replace('["zoom"]', '["browser_click", "page", "zoom"]'),
      ]);
      const backups = path.join(s.pair.state, "mcp-server-backups");
      const [stamp = ""] = fs.readdirSync(backups);
      const saved = fs
        .readdirSync(path.join(backups, stamp))
        .filter((name) => name.startsWith("0"))
        .map((name) =>
          fs.readFileSync(path.join(backups, stamp, name), "utf8"),
        );
      expect(saved).toEqual([s.originals[1]]);
      expect(await s.pull()).toEqual([0, "", ""]);
      s.hide({ cua_browser_tools: ["page"] });
      expect((await s.pull())[0]).toBe(0);
      expect(hidden(s)).toEqual(["browser_click", "page", "zoom"]);
    });

    test("and the pull's report counts that as a change that needs no attention", async () => {
      const s = new Servers();
      s.delivered();
      s.toggle(false);
      s.hide(filters);
      const ending = await runPull(s.pair, {
        runId: runIdOf("hidden-tools"),
        apply: true,
        platform: "linux",
        sync: fakeSync(0).layer,
      });
      expect(ending.steps).toContainEqual({
        step: "mcp-servers",
        outcome: "changes",
        detail: "1 changed, 0 left",
      });
      const receipt = readPullRun(s.pair, "hidden-tools");
      if (receipt.status === "running") {
        throw new Error("expected a finished pull");
      }
      expect(
        receipt.attention.filter(({ step }) => step === "mcp-servers"),
      ).toEqual([]);
    });

    test("in the same pull that points the server, and also for a server in another shape", async () => {
      const s = new Servers();
      s.hide(filters);
      expect((await s.pull())[0]).toBe(0);
      expect(s.commands()[1]).toBe(s.wrapper);
      expect(hidden(s)).toEqual(["browser_click", "page", "zoom"]);

      const other = new Servers();
      other.hide(filters);
      fs.writeFileSync(
        other.codex,
        '[mcp_servers.cua-driver]\ncommand = "/opt/driver/run"\nargs = ["mcp"]\n',
      );
      expect((await other.pull())[0]).toBe(1);
      expect(other.commands()[1]).toBe("/opt/driver/run");
      expect(hidden(other)).toEqual(["browser_click", "page"]);
    });

    test("and a check only says so", async () => {
      const s = new Servers();
      s.delivered();
      s.toggle(false);
      s.hide(filters);
      expect(await s.pull({ apply: false })).toEqual([
        1,
        `MCP server to hide every tool that ${CUA_FILTERS} names: cua-driver in ~/.codex/config.toml\n`,
        "",
      ]);
      expect(s.files()).toEqual([...s.originals]);
    });

    test("and an unreadable list of names stops the step before any change", async () => {
      const s = new Servers();
      s.hide({ cua_browser_tools: [1] });
      const [status, , err] = await s.pull();
      expect(status).toBe(1);
      expect(err).toStartWith(
        `MCP servers not pointed: ${CUA_FILTERS} must hold a list of names in cua_browser_tools\n`,
      );
      expect(s.files()).toEqual([...s.originals]);
    });
  },
);

describe("Codex's list of disabled tools", () => {
  const SERVER =
    '[mcp_servers.cua-driver]\ncommand = "/opt/cua-driver"\nargs = ["mcp"]\n';
  const reconcile = (before: string) =>
    Effect.runPromise(
      withTempDirEffect("dotfiles-mcp-hide-", (root) => {
        const files = {
          [`private/${CUA_SWITCH_FOR_TESTS}`]: "wrapper = false\n",
          [`private/${CUA_FILTERS}`]: '{"cua_browser_tools": ["a", "b"]}',
          "home/.codex/config.toml": before,
        };
        for (const [name, text] of Object.entries(files)) {
          const file = path.join(root, name);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, text);
        }
        return reconcileMcpServers(
          path.join(root, "private"),
          path.join(root, "home"),
          path.join(root, "state"),
          { apply: true, env: {} },
        ).pipe(
          Effect.map((outcome) => ({
            left: outcome?.left,
            after: fs.readFileSync(
              path.join(root, "home/.codex/config.toml"),
              "utf8",
            ),
          })),
        );
      }),
    );

  test.each([
    ["no list", "", 'disabled_tools = ["a", "b"]\n'],
    ["an empty list", "disabled_tools = []\n", 'disabled_tools = ["a", "b"]\n'],
    [
      "one of the names",
      "disabled_tools = ['b'] # mine\n",
      "disabled_tools = [\"a\", 'b'] # mine\n",
    ],
    [
      "comments in the list",
      'disabled_tools = [ # why\n  "zoom", # and why\n  # "a",\n]\n',
      'disabled_tools = ["a", "b", # why\n  "zoom", # and why\n  # "a",\n]\n',
    ],
    [
      "only a comment in the list",
      "disabled_tools = [\n  # none\n]\n",
      'disabled_tools = ["a", "b"\n  # none\n]\n',
    ],
    [
      "every name",
      'disabled_tools = ["b", "a"]\n',
      'disabled_tools = ["b", "a"]\n',
    ],
  ])("with %s gains only the missing names", async (_name, before, after) => {
    expect(await reconcile(`${SERVER}${before}`)).toEqual({
      left: [],
      after: `${SERVER}${after}`,
    });
  });

  test("written with dotted keys gains the names in its place", async () => {
    const before =
      '[mcp_servers]\ncua-driver.command = "/opt/cua-driver"\ncua-driver.args = ["mcp"]\ncua-driver.disabled_tools = ["zoom"] # mine\n';
    expect(await reconcile(before)).toEqual({
      left: [],
      after: before.replace('["zoom"]', '["a", "b", "zoom"]'),
    });
  });

  test.each([
    ["that is no list", `${SERVER}disabled_tools = "zoom"\n`, "is not a list"],
    [
      "in an inline table",
      '[mcp_servers]\ncua-driver = { command = "/opt/cua-driver", args = ["mcp"], disabled_tools = ["zoom"] }\n',
      "is in an inline table",
    ],
  ])("%s is left as it is and named", async (_name, before, reason) => {
    const { after, left } = await reconcile(before);
    expect(after).toBe(before);
    expect(left).toEqual([
      [
        "~/.codex/config.toml",
        `its disabled_tools lacks a, b, and this can't add to it: mcp_servers.cua-driver.disabled_tools ${reason}`,
      ],
    ]);
  });

  test("isn't made for a Codex without the server", async () => {
    const before = '[mcp_servers.other]\ncommand = "x"\n';
    expect(await reconcile(before)).toEqual({ left: [], after: before });
  });
});

describe("the Codex config writer", () => {
  const D = "/opt/cua/bin/cua-driver";
  // Each layout as `codex mcp add` or a hand edit leaves it, and the bytes editToml writes for it.
  // W stands for the wrapper's path.
  const LAYOUTS: ReadonlyArray<readonly [string, string, string]> = [
    [
      "codex mcp add",
      `[mcp_servers.cua-driver]\ncommand = "${D}"\nargs = ["mcp"]\n`,
      `[mcp_servers.cua-driver]\ncommand = "W"\nargs = ["mcp"]\n\n[mcp_servers.cua-driver.env]\nCUA_DRIVER_BIN = "${D}"\n`,
    ],
    [
      "another table after the server",
      `model = "x"\n\n[mcp_servers.cua-driver]\ncommand = "${D}"\nargs = ["mcp"]\n\n[mcp_servers.other]\ncommand = "other"\n`,
      `model = "x"\n\n[mcp_servers.cua-driver]\ncommand = "W"\nargs = ["mcp"]\n\n[mcp_servers.cua-driver.env]\nCUA_DRIVER_BIN = "${D}"\n[mcp_servers.other]\ncommand = "other"\n`,
    ],
    [
      "no final newline",
      `[mcp_servers.cua-driver]\ncommand = "${D}"\nargs = ["mcp"]`,
      `[mcp_servers.cua-driver]\ncommand = "W"\nargs = ["mcp"]\n[mcp_servers.cua-driver.env]\nCUA_DRIVER_BIN = "${D}"\n`,
    ],
    [
      "a literal string",
      `[mcp_servers.cua-driver]\ncommand = '${D}'\nargs = ["mcp"]\n`,
      `[mcp_servers.cua-driver]\ncommand = 'W'\nargs = ["mcp"]\n\n[mcp_servers.cua-driver.env]\nCUA_DRIVER_BIN = "${D}"\n`,
    ],
    [
      "a quoted header",
      `[mcp_servers."cua-driver"]\ncommand = "${D}"\nargs = ["mcp"]\n`,
      `[mcp_servers."cua-driver"]\ncommand = "W"\nargs = ["mcp"]\n\n[mcp_servers.cua-driver.env]\nCUA_DRIVER_BIN = "${D}"\n`,
    ],
    [
      "a tools table after the server",
      `[mcp_servers.cua-driver]\ncommand = "${D}"\nargs = ["mcp"]\n\n[mcp_servers.cua-driver.tools.click]\napproval = "never"\n`,
      `[mcp_servers.cua-driver]\ncommand = "W"\nargs = ["mcp"]\n\n[mcp_servers.cua-driver.tools.click]\napproval = "never"\n\n[mcp_servers.cua-driver.env]\nCUA_DRIVER_BIN = "${D}"\n`,
    ],
    [
      "an indented env table",
      `[mcp_servers.cua-driver]\n  command = "${D}"\n  args = ["mcp"]\n\n  [mcp_servers.cua-driver.env]\n  DISPLAY = ":0"\n`,
      `[mcp_servers.cua-driver]\n  command = "W"\n  args = ["mcp"]\n\n  [mcp_servers.cua-driver.env]\n  DISPLAY = ":0"\nCUA_DRIVER_BIN = "${D}"\n`,
    ],
    [
      "an env table and no final newline",
      `[mcp_servers.cua-driver]\ncommand = "${D}"\nargs = ["mcp"]\n\n[mcp_servers.cua-driver.env]\nDISPLAY = ":0"`,
      `[mcp_servers.cua-driver]\ncommand = "W"\nargs = ["mcp"]\n\n[mcp_servers.cua-driver.env]\nDISPLAY = ":0"\nCUA_DRIVER_BIN = "${D}"\n`,
    ],
    [
      "a server header indented with spaces and no env table",
      `  [mcp_servers.cua-driver]\ncommand = "${D}"\nargs = ["mcp"]\n`,
      `  [mcp_servers.cua-driver]\ncommand = "W"\nargs = ["mcp"]\n\n[mcp_servers.cua-driver.env]\nCUA_DRIVER_BIN = "${D}"\n`,
    ],
    [
      "a server header indented with a tab and no env table",
      `\t[mcp_servers.cua-driver]\ncommand = "${D}"\nargs = ["mcp"]\n`,
      `\t[mcp_servers.cua-driver]\ncommand = "W"\nargs = ["mcp"]\n\n[mcp_servers.cua-driver.env]\nCUA_DRIVER_BIN = "${D}"\n`,
    ],
    [
      "Windows line endings and an env table",
      `[mcp_servers.cua-driver]\r\ncommand = "${D}"\r\nargs = ["mcp"]\r\n\r\n[mcp_servers.cua-driver.env]\r\nDISPLAY = ":0"\r\n`,
      `[mcp_servers.cua-driver]\r\ncommand = "W"\r\nargs = ["mcp"]\r\n\r\n[mcp_servers.cua-driver.env]\r\nDISPLAY = ":0"\r\nCUA_DRIVER_BIN = "${D}"\n`,
    ],
  ];

  test("rewrites the layouts codex mcp add and hand edits leave via editToml", async () => {
    for (const [name, before, after] of LAYOUTS) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-mcp-toml-"));
      try {
        const home = path.join(root, "home");
        const wrapper = path.join(home, ".local", "bin", "cua-driver-defaults");
        fs.mkdirSync(path.dirname(wrapper), { recursive: true });
        fs.writeFileSync(wrapper, "#!/bin/sh\n");
        const toggle = path.join(
          root,
          "private",
          ...CUA_SWITCH_FOR_TESTS.split("/"),
        );
        fs.mkdirSync(path.dirname(toggle), { recursive: true });
        fs.writeFileSync(toggle, "wrapper = true\n");
        const config = path.join(home, ".codex", "config.toml");
        fs.mkdirSync(path.dirname(config), { recursive: true });
        fs.writeFileSync(config, before);
        const outcome = await Effect.runPromise(
          reconcileMcpServers(
            path.join(root, "private"),
            home,
            path.join(root, "state"),
            {
              apply: true,
              env: {},
              lockPauseMs: 5,
            },
          ),
        );
        expect([name, outcome?.left]).toEqual([name, []]);
        const basic = wrapper.replaceAll("\\", "\\\\");
        const expected = after.replace(/'W'|"W"/u, (quoted) =>
          quoted === "'W'" ? `'${wrapper}'` : `"${basic}"`,
        );
        expect([name, fs.readFileSync(config, "utf8")]).toEqual([
          name,
          expected,
        ]);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });
});
