import { describe, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

// A line that tells agents to read a file, with the file as inline code or as a Markdown link.
const READ_POINTER = /\bread\s+(?:`([^`\s]+)`|\[[^\]]*\]\(([^)\s]+)\))/giu;

function brokenPointers(repo: string, file: string): Array<string> {
  const text = fs.readFileSync(path.join(repo, file), "utf8");
  const failures: Array<string> = [];
  for (const match of text.matchAll(READ_POINTER)) {
    const target = match[1] ?? match[2] ?? "";
    if (!fs.existsSync(path.join(repo, target))) {
      failures.push(
        `${file} tells agents to read \`${target}\`, which does not exist. Point the line at the file's new path, or restore the file.`,
      );
    }
  }
  return failures;
}

describe("root AGENTS.md pointers", () => {
  test("every file AGENTS.md tells agents to read exists", () => {
    expect(brokenPointers(REPO_ROOT, "AGENTS.md")).toEqual([]);
  });

  test("AGENTS.md still has read pointers for the check to cover", () => {
    const text = fs.readFileSync(path.join(REPO_ROOT, "AGENTS.md"), "utf8");
    expect([...text.matchAll(READ_POINTER)].length).toBeGreaterThan(0);
  });
});
