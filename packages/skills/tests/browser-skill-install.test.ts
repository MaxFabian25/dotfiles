import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const SKILLS = path.join(REPO_ROOT, "skills");
const BROWSER = path.join(SKILLS, "browser-and-computer-use");

describe("BrowserSkillInstall", () => {
  test("retired python shims are removed and bun bundles ship", () => {
    for (const name of ["chrome_keyring", "ab_session", "approve_attach"]) {
      expect(fs.existsSync(path.join(BROWSER, "scripts", `${name}.py`))).toBe(
        false,
      );
      const bundle = path.join(BROWSER, "scripts", `${name}.mjs`);
      expect(fs.existsSync(bundle) && fs.statSync(bundle).isFile()).toBe(true);
    }
  });

  test("native windows browser commands have their own null device", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["read-page.md", "scripts/read_page.mjs URL..."],
      ["page-checks.md", "scripts/page_check.mjs <file-or-url>"],
    ];
    for (const [document, command] of cases) {
      const text = fs.readFileSync(
        path.join(BROWSER, "references", document),
        "utf8",
      );
      expect(text).toContain(`\`bun --no-env-file --config=NUL ${command}\``);
    }
  });

  test("cross-platform examples explain the native windows null device", () => {
    const relatives = [
      "browser-and-computer-use/references/maintenance.md",
      "imagegen/SKILL.md",
      "imagegen/references/cli.md",
      "imagegen/references/image-api.md",
      "imagegen/references/prompting.md",
      "imagegen/references/sample-prompts.md",
      "planted-error-checks/references/test-suites.md",
    ];
    for (const relative of relatives) {
      const text = fs.readFileSync(
        path.join(SKILLS, ...relative.split("/")),
        "utf8",
      );
      if (text.includes("--config=/dev/null")) {
        expect(text).toContain("`--config=NUL`");
      }
    }
  });
});
