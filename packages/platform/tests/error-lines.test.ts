import { describe, expect, test } from "bun:test";
import { safeErrorLines, WITHHELD_LINE } from "../src/error-lines.ts";

const STDERR_BYTES = Buffer.concat([
  Buffer.from("first line\n"),
  Buffer.from(
    "\x1b[2m2026-11-13T16:24:24Z\x1b[0m \x1b[31mERROR\x1b[0m \x1b[2mcodex_app_server\x1b[0m\x1b[2m:\x1b[0m bad ",
  ),
  Buffer.from([0xff, 0x0a]),
  Buffer.from("\x1b[3mrefresh_token\x1b[0m\x1b[2m=\x1b[0mmade-up\n\n"),
  Buffer.from(`${"x".repeat(401)}\n`),
  Buffer.from(
    "Error: Missing optional dependency @openai/codex-linux-x64. Reinstall Codex: npm install -g @openai/codex@latest\n" +
      "    at findCodexExecutable (file:///codex/bin/codex.js:108:9)\n" +
      "    at file:///codex/bin/codex.js:113:20\n" +
      "    at ModuleJob.run (node:internal/modules/esm/module_job:569:25)\n" +
      "    at async node:internal/modules/esm/loader:650:26\n" +
      "    at async asyncRunEntryPointWithESMLoader (node:internal/modules/run_main:105:5)\n\n" +
      "Node.js v26.13.0\r\n",
  ),
]);

const EXPECTED_SHOWN = [
  `2026-11-13T16:24:24Z ERROR codex_app_server: bad ${String.fromCharCode(0xfffd)}`,
  WITHHELD_LINE,
  `${"x".repeat(400)}...`,
  "Error: Missing optional dependency @openai/codex-linux-x64. Reinstall Codex: npm install -g @openai/codex@latest",
  "at findCodexExecutable (file:///codex/bin/codex.js:108:9)",
  "at file:///codex/bin/codex.js:113:20",
  "at ModuleJob.run (node:internal/modules/esm/module_job:569:25)",
  "at async node:internal/modules/esm/loader:650:26",
  "at async asyncRunEntryPointWithESMLoader (node:internal/modules/run_main:105:5)",
  "Node.js v26.13.0",
];

describe("safeErrorLines", () => {
  const shown = (text: string): ReadonlyArray<string> =>
    safeErrorLines(new TextEncoder().encode(text));

  test("withholds every known credential form", () => {
    const cases = [
      "config: password=made-up",
      "refresh_token made-up",
      "TOKEN made-up",
      "passwd: made-up",
      "client_secret made-up",
      "API_KEY made-up",
      "access-key: made-up",
      "CREDENTIAL made-up",
      "authorization: made-up",
      "private_key = made-up",
      "cookie: session=made-up",
      '{"level":"ERROR","fields":{"refresh_token":"made-up"}}',
      "secret_key: made-up",
      "token\x1b]8;;x\x1b\\=made-up",
      "https://user:made-up@example.com/",
      "header Bearer made-up",
      "Basic dXNlcjpwYXNz",
      `ghp_${"A".repeat(36)}`,
      "AKIAABCDEFGHIJKLMNOP", // gitleaks:allow
      "xoxb-123-made-up",
      "-----BEGIN PRIVATE KEY-----", // gitleaks:allow
      "-----BEGIN PGP PRIVATE KEY BLOCK-----", // gitleaks:allow
      `sk-proj-${"a".repeat(20)}`,
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.made-up",
      "\x1b[3mrefresh_token\x1b[0m\x1b[2m=\x1b[0mmade-up",
      "token\x00=made-up",
      `${"x".repeat(400)} token=made-up`,
    ];
    for (const line of cases) {
      expect(shown(`${line}\n`)).toEqual([WITHHELD_LINE]);
    }
  });

  test("withholds every line of a PEM private key block even past the window", () => {
    const body = [
      "-----BEGIN PRIVATE KEY-----", // gitleaks:allow
      ...Array.from({ length: 12 }, () => "TUFERS1VUA".repeat(6)),
      "-----END PRIVATE KEY-----",
      "after the key",
    ];
    expect(shown(`${body.join("\n")}\n`)).toEqual([
      ...Array.from({ length: 9 }, () => WITHHELD_LINE),
      "after the key",
    ]);

    const joined = [
      "-----BEGIN CERTIFICATE-----",
      "TUFERS1VUA",
      "-----END CERTIFICATE----------BEGIN PRIVATE KEY-----", // gitleaks:allow
      "TUFERS1VUA",
      "-----END PRIVATE KEY-----",
      "after the keys",
    ];
    expect(shown(`${joined.join("\n")}\n`)).toEqual([
      ...Array.from({ length: 5 }, () => WITHHELD_LINE),
      "after the keys",
    ]);
  });

  test("cleans ANSI sequences, control chars, and long lines", () => {
    expect(shown("a\x07b\x1bc\x9bd\x1b(Be\n")).toEqual(["a b c de"]);
    expect(shown(`${"y".repeat(400)}\n`)).toEqual(["y".repeat(400)]);
    expect(safeErrorLines(STDERR_BYTES)).toEqual(EXPECTED_SHOWN);
  });

  test("preserves benign Codex stderr lines verbatim", () => {
    const lines = [
      'WARNING: proceeding, even though we could not create PATH aliases: CODEX_HOME points to "/x/no-such-codex-home", but that path does not exist',
      'Error: CODEX_HOME points to "/x/no-such-codex-home", but that path does not exist',
      "ERROR codex_app_server: Invalid configuration; using defaults. /x/config.toml:3:62: unexpected key",
      "Your access token could not be refreshed. Please log out and sign in again.",
    ];
    expect(shown(`${lines.join("\n")}\n`)).toEqual(lines);
  });
});
