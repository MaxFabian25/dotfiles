import { describe, expect, test } from "bun:test";
import { HIDDEN, safeErrorLines, safeText } from "../src/error-lines.ts";

const shown = (text: string): ReadonlyArray<string> =>
  safeErrorLines(new TextEncoder().encode(text));

describe("safeText", () => {
  // Made up, in the styles that real services use.
  const SECRETS = [
    "hunter2",
    "48213",
    "correcthorse",
    "dXNlcjpwYXNzd29yZA==",
    `ghp_${"A".repeat(36)}`,
    `github_pat_${"b".repeat(22)}`,
    `glpat-${"c".repeat(20)}`,
    `hf_${"d".repeat(34)}`,
    `npm_${"e".repeat(36)}`,
    `AIza${"f".repeat(35)}`,
    `sk-proj-${"g".repeat(20)}`,
    "AKIAABCDEFGHIJKLMNOP", // gitleaks:allow
    "xoxb-123-made-up",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.made-up",
  ];
  const LINES: ReadonlyArray<(secret: string) => string> = [
    (secret) => `invalid type: string "${secret}", expected a map`,
    (secret) => `Invalid request: invalid type: integer \`${secret}\``,
    (secret) => `SIGNING_KEY=${secret}`,
    (secret) => `refresh_token ${secret}`,
    (secret) => `{"level":"ERROR","fields":{"refresh_token":"${secret}"}}`,
    (secret) => `request to https://${secret}@host.example/path failed`,
    (secret) => `https://user:${secret}@host.example/`,
    (secret) => `header Bearer ${secret}`,
    (secret) => `/home/${secret}/config.toml:3:16: duplicate key`,
    (secret) => `\u001b[3mtoken\u001b[0m\u001b[2m=\u001b[0m${secret}`,
    (secret) => `token\u0000=${secret}`,
    (secret) => `token\u001b]8;;x\u001b\\=${secret}`,
    (secret) => `${secret}`,
  ];

  test("hides a secret of any style, wherever a line holds it", () => {
    for (const secret of SECRETS) {
      for (const line of LINES) {
        const text = safeText(line(secret));
        expect(text).toContain(HIDDEN);
        for (const part of secret.split(/[-_.=]/u)) {
          if (part.length > 4) {
            expect(text).not.toContain(part);
          }
        }
      }
    }
  });

  test.each([
    [
      '2026-12-22T09:13:57.401712Z ERROR codex_app_server: Invalid configuration; using defaults. /h/codex/config.toml:3:16: invalid type: string "KEY-Zq81x", expected a map',
      'ERROR codex_app_server: Invalid configuration; using defaults. /***/codex/config.toml:3:16: invalid type: string "***", expected a map',
    ],
    [
      'invalid configuration: invalid type: string "KEY-Zq81x", expected a map\nin `mcp_servers.x.http_headers`\n',
      'invalid configuration: invalid type: string "***", expected a map in `mcp_servers.***.http_headers`',
    ],
    [
      "failed to parse hooks config /h/codex/hooks.json: expected value at line 1 column 11",
      "failed to parse hooks config /***/codex/hooks.json: expected value at line 1 column 11",
    ],
    [
      'Error: CODEX_HOME points to "/x/no-such-home", but that path does not exist',
      'Error: CODEX_HOME points to "/***/no-such-home", but that path does not exist',
    ],
    [
      "Error: Missing optional dependency @openai/codex-linux-x64. Reinstall Codex: npm install -g @openai/codex@latest",
      "Error: Missing optional dependency ***/codex-linux-x64. Reinstall Codex: npm install ***",
    ],
  ])("keeps what a real Codex line says went wrong: %#", (line, text) => {
    expect(safeText(line)).toBe(text);
  });

  test("keeps the phrases that callers look for in a refusal", () => {
    for (const phrase of [
      "remote plugins are not enabled",
      "read remote plugin: chatgpt authentication required for remote plugin catalog",
      "failed with status 404",
      "HTTP 404 Not Found: Plugin not found",
      "request failed (404 Not Found)",
      "was not found in remote marketplace",
    ]) {
      expect(safeText(phrase)).toBe(phrase);
    }
  });

  test("shortens a long line, and is quick on one very long word", () => {
    expect(safeText("error ".repeat(100))).toBe(`${"error ".repeat(66)}***...`);
    expect(safeText(`error ${"a".repeat(2_000_000)}`)).toBe("error ***...");
    expect(safeText("_z-".repeat(1_000_000))).toBe("***...");
  });
});

describe("safeErrorLines", () => {
  test("keeps the last ten lines that say something", () => {
    const lines = Array.from(
      { length: 12 },
      (_, index) => `error ${String(index)}`,
    );
    expect(shown(`${lines.join("\r\n\n")}\n\u001b[0m\n`)).toEqual(
      lines.slice(2),
    );
  });

  test("hides every line of a private key", () => {
    const key = [
      "-----BEGIN PRIVATE KEY-----", // gitleaks:allow
      ...Array.from({ length: 12 }, () => "TUFERS1VUA".repeat(6)),
      "-----END PRIVATE KEY-----",
      "after the key",
    ];
    expect(shown(key.join("\n")).join("\n")).not.toContain("TUFERS1VUA");
    expect(shown(key.join("\n")).at(-1)).toBe("after the key");
  });
});
