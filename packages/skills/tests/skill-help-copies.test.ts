import { describe, expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const ROOTS = ["skills", "packages"] as const;
const RUN_WORDS = 6;
const COPIED_WORDS = 40;
const HELP_KEYWORDS = new Set(["description", "epilog", "usage", "help"]);
const INSTALLED = new Set(["node_modules", ".venv", "__pycache__"]);

const LINE_COMMENT: Readonly<Record<string, string>> = {
  ".mjs": "//",
  ".js": "//",
  ".cjs": "//",
  ".sh": "#",
  ".ps1": "#",
};

const BLOCK_COMMENT: Readonly<Record<string, readonly [string, string]>> = {
  ".mjs": ["/*", "*/"],
  ".js": ["/*", "*/"],
  ".cjs": ["/*", "*/"],
  ".ps1": ["<#", "#>"],
};

const ALLOWED: Readonly<Record<string, string>> = {
  "skills/excel-com-wsl|scripts/office-logs.ps1|references/office-logs.md":
    "not in the review: restates the script's header in a reference read only when a log is left; on issue 238",
};

interface HelpCopy {
  readonly skill: string;
  readonly script: string;
  readonly doc: string;
  readonly runs: ReadonlyArray<string>;
  readonly key: string;
  readonly words: number;
}

function toPosixRelative(base: string, target: string): string {
  return path.relative(base, target).split(path.sep).join("/");
}

function readUtf8NoBom(filePath: string): string {
  const raw = fs.readFileSync(filePath, "utf8");
  return raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
}

function stripFStringExpressions(raw: string): Array<string> {
  const parts: Array<string> = [];
  let buf = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "{") {
      if (raw[i + 1] === "{") {
        buf += "{";
        i += 2;
        continue;
      }
      if (buf.length > 0) {
        parts.push(buf);
        buf = "";
      }
      let depth = 1;
      i += 1;
      while (i < raw.length && depth > 0) {
        if (raw[i] === "{") {
          depth += 1;
        } else if (raw[i] === "}") {
          depth -= 1;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "}" && raw[i + 1] === "}") {
      buf += "}";
      i += 2;
      continue;
    }
    buf += ch;
    i += 1;
  }
  if (buf.length > 0) {
    parts.push(buf);
  }
  return parts;
}

interface PyToken {
  readonly kind: "string" | "ident" | "punct" | "other";
  readonly value: string;
  readonly isFString?: boolean;
}

function tokenizePython(source: string): Array<PyToken> {
  const tokens: Array<PyToken> = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i] ?? "";
    if (/\s/u.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "#") {
      while (i < n && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    const strPrefixMatch = /^[rRuUbBfF]{0,2}(?:"""|'''|"|')/u.exec(
      source.slice(i),
    );
    if (strPrefixMatch !== null) {
      const matchStr = strPrefixMatch[0];
      const quote =
        matchStr.endsWith('"""') || matchStr.endsWith("'''")
          ? matchStr.slice(-3)
          : matchStr.slice(-1);
      const prefix = matchStr.slice(0, matchStr.length - quote.length);
      const isFString = /[fF]/u.test(prefix);
      const isRaw = /[rR]/u.test(prefix);
      i += matchStr.length;
      let content = "";
      while (i < n) {
        if (source.startsWith(quote, i)) {
          i += quote.length;
          break;
        }
        if (source[i] === "\\" && !isRaw && i + 1 < n) {
          const next = source[i + 1] ?? "";
          if (next === "n") content += "\n";
          else if (next === "t") content += "\t";
          else if (next === "r") content += "\r";
          else content += next;
          i += 2;
          continue;
        }
        content += source[i] ?? "";
        i += 1;
      }
      tokens.push({ kind: "string", value: content, isFString });
      continue;
    }
    if (/[A-Za-z_]/u.test(ch)) {
      let end = i + 1;
      while (end < n && /[A-Za-z0-9_]/u.test(source[end] ?? "")) {
        end += 1;
      }
      tokens.push({ kind: "ident", value: source.slice(i, end) });
      i = end;
      continue;
    }
    if ("()=,".includes(ch)) {
      if (ch === "=" && source[i + 1] === "=") {
        tokens.push({ kind: "other", value: "==" });
        i += 2;
      } else {
        tokens.push({ kind: "punct", value: ch });
        i += 1;
      }
      continue;
    }
    tokens.push({ kind: "other", value: ch });
    i += 1;
  }
  return tokens;
}

function pythonHelp(source: string): Array<string> {
  const tokens = tokenizePython(source);
  const parts: Array<string> = [];
  // Module docstring: leading string literal(s)
  let idx = 0;
  let docstring = "";
  while (idx < tokens.length && tokens[idx]?.kind === "string") {
    docstring += tokens[idx]?.value ?? "";
    idx += 1;
  }
  parts.push(docstring);

  let parenDepth = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined) {
      continue;
    }
    if (tok.kind === "punct" && tok.value === "(") {
      parenDepth += 1;
      continue;
    }
    if (tok.kind === "punct" && tok.value === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (
      parenDepth > 0 &&
      tok.kind === "ident" &&
      HELP_KEYWORDS.has(tok.value) &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.value === "="
    ) {
      let j = i + 2;
      let innerDepth = 0;
      while (j < tokens.length) {
        const cur = tokens[j];
        if (cur === undefined) {
          break;
        }
        if (cur.kind === "punct" && cur.value === "(") {
          innerDepth += 1;
        } else if (cur.kind === "punct" && cur.value === ")") {
          if (innerDepth === 0) {
            break;
          }
          innerDepth -= 1;
        } else if (
          innerDepth === 0 &&
          cur.kind === "punct" &&
          cur.value === ","
        ) {
          break;
        } else if (cur.kind === "string") {
          if (cur.isFString === true) {
            parts.push(...stripFStringExpressions(cur.value));
          } else {
            parts.push(cur.value);
          }
        }
        j += 1;
      }
    }
  }
  return parts;
}

function leadingComment(source: string, suffix: string): Array<string> {
  const rawLines = source.split(/\r?\n/u);
  const lines = source.startsWith("#!") ? rawLines.slice(1) : rawLines;
  const text = lines.join("\n").trimStart();
  const block = BLOCK_COMMENT[suffix];
  if (block !== undefined && text.startsWith(block[0])) {
    const [opening, closing] = block;
    const afterOpen = text.slice(opening.length);
    const closeIndex = afterOpen.indexOf(closing);
    return [closeIndex === -1 ? afterOpen : afterOpen.slice(0, closeIndex)];
  }
  const linePrefix = LINE_COMMENT[suffix];
  if (linePrefix === undefined) {
    return [];
  }
  const collected: Array<string> = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trimStart();
    if (!trimmed.startsWith(linePrefix)) {
      break;
    }
    collected.push(trimmed.slice(linePrefix.length));
  }
  return [collected.join("\n")];
}

function scriptHelp(filePath: string): Array<string> {
  const source = readUtf8NoBom(filePath);
  const suffix = path.extname(filePath);
  if (suffix === ".py") {
    return pythonHelp(source);
  }
  return suffix in LINE_COMMENT ? leadingComment(source, suffix) : [];
}

function sharedRuns(
  helpParts: ReadonlyArray<string>,
  docText: string,
): Array<string> {
  const shingles = new Set<string>();
  for (const part of helpParts) {
    const words = part.toLowerCase().match(/\w+/gu) ?? [];
    for (let i = 0; i <= words.length - RUN_WORDS; i += 1) {
      shingles.add(words.slice(i, i + RUN_WORDS).join(" "));
    }
  }
  const found: Array<string> = [];
  const proseSegments = docText.split(/```[\s\S]*?```|`[^`\n]*`/gu);
  for (const prose of proseSegments) {
    const words = prose.toLowerCase().match(/\w+/gu) ?? [];
    let start: number | null = null;
    for (let i = 0; i <= words.length - RUN_WORDS + 1; i += 1) {
      const shared =
        i <= words.length - RUN_WORDS &&
        shingles.has(words.slice(i, i + RUN_WORDS).join(" "));
      if (shared && start === null) {
        start = i;
      } else if (!shared && start !== null) {
        found.push(words.slice(start, i - 1 + RUN_WORDS).join(" "));
        start = null;
      }
    }
  }
  return found;
}

function walkOwned(
  folder: string,
  predicate: (filePath: string) => boolean,
): Array<string> {
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
    return [];
  }
  const results: Array<string> = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relParts = path.relative(folder, full).split(path.sep);
      if (relParts.some((part) => INSTALLED.has(part))) {
        continue;
      }
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && predicate(full)) {
        results.push(full);
      }
    }
  };
  walk(folder);
  return results.sort((a, b) =>
    toPosixRelative(folder, a).localeCompare(toPosixRelative(folder, b)),
  );
}

function findCopies(skillsRoot: string): Array<HelpCopy> {
  const found: Array<HelpCopy> = [];
  for (const skillMd of walkOwned(
    skillsRoot,
    (p) => path.basename(p) === "SKILL.md",
  )) {
    const folder = path.dirname(skillMd);
    const scriptsDir = path.join(folder, "scripts");
    if (!fs.existsSync(scriptsDir) || !fs.statSync(scriptsDir).isDirectory()) {
      continue;
    }
    const refsDir = path.join(folder, "references");
    const docs = [
      skillMd,
      ...(fs.existsSync(refsDir) && fs.statSync(refsDir).isDirectory()
        ? walkOwned(refsDir, (p) => p.endsWith(".md"))
        : []),
    ];
    for (const script of walkOwned(scriptsDir, () => true)) {
      const parts = scriptHelp(script);
      for (const doc of docs) {
        const runs = sharedRuns(parts, readUtf8NoBom(doc));
        const wordCount = runs.reduce(
          (sum, run) => sum + run.split(/\s+/u).filter(Boolean).length,
          0,
        );
        if (wordCount >= COPIED_WORDS) {
          const skillRel = toPosixRelative(path.dirname(skillsRoot), folder);
          const scriptRel = toPosixRelative(folder, script);
          const docRel = toPosixRelative(folder, doc);
          found.push({
            skill: skillRel,
            script: scriptRel,
            doc: docRel,
            runs,
            key: `${skillRel}|${scriptRel}|${docRel}`,
            words: wordCount,
          });
        }
      }
    }
  }
  return found;
}

function describeCopy(copy: HelpCopy): string {
  const quoted = copy.runs.map((run) => `"${run}"`).join("; ");
  return `${copy.skill}/${copy.doc} repeats ${String(copy.words)} words of the help of ${copy.skill}/${copy.script}: ${quoted}. Point at the script's --help and keep only what the help does not say; move a fact the help lacks into the help.`;
}

function writeText(filePath: string, text: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text, "utf8");
}

function words(tag: string, count = COPIED_WORDS + 5): string {
  return `${Array.from({ length: count }, (_, i) => `${tag}${String(i)}`).join(" ")}.`;
}

describe("HelpCopies", () => {
  function foundInRepo(): Array<HelpCopy> {
    return ROOTS.flatMap((root) => findCopies(path.join(REPO_ROOT, root)));
  }

  test("no skill copies a script's help", () => {
    const found = foundInRepo();
    expect(found.some((copy) => copy.key in ALLOWED)).toBe(true);
    expect(
      found
        .filter((copy) => !(copy.key in ALLOWED))
        .map((copy) => describeCopy(copy)),
    ).toEqual([]);
  });

  test("every allowed copy still occurs", () => {
    const foundKeys = new Set(foundInRepo().map((copy) => copy.key));
    expect(Object.keys(ALLOWED).filter((key) => !foundKeys.has(key))).toEqual(
      [],
    );
  });

  test("a pasted help is found in each kind of script without running it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-help-copies-"));
    try {
      const skills = path.join(dir, "skills");
      const scripts = path.join(skills, "one", "scripts");
      writeText(
        path.join(scripts, "tool.py"),
        `"""${words("doc")}"""\nimport argparse\nfrom pathlib import Path\n` +
          `Path(__file__).with_name('ran').write_text('ran')\n` +
          `argparse.ArgumentParser().add_argument("-x", help=f"${words("arg")} {x}")\n`,
      );
      writeText(
        path.join(scripts, "tool.mjs"),
        `#!/usr/bin/env node\n// ${words("mjs")}\nconsole.log(1)\n// ${words("late")}\n`,
      );
      writeText(
        path.join(scripts, "tool.ps1"),
        `<#\n${words("ps")}\n#>\nWrite-Output 1\n`,
      );
      writeText(
        path.join(scripts, "tool.sh"),
        `#!/bin/sh\n\n# ${words("sh")}\necho 1\n`,
      );
      writeText(
        path.join(skills, "one", "SKILL.md"),
        ["doc", "mjs", "late", "ps", "sh"]
          .map((tag) => words(tag))
          .join("\n\n"),
      );
      writeText(
        path.join(skills, "one", "references", "notes.md"),
        words("arg"),
      );
      const found = Object.fromEntries(
        findCopies(skills).map((copy) => [copy.key, copy.words]),
      );
      expect(fs.existsSync(path.join(scripts, "ran"))).toBe(false);
      expect(found).toEqual({
        "skills/one|scripts/tool.py|SKILL.md": COPIED_WORDS + 5,
        "skills/one|scripts/tool.py|references/notes.md": COPIED_WORDS + 5,
        "skills/one|scripts/tool.mjs|SKILL.md": COPIED_WORDS + 5,
        "skills/one|scripts/tool.ps1|SKILL.md": COPIED_WORDS + 5,
        "skills/one|scripts/tool.sh|SKILL.md": COPIED_WORDS + 5,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("code, short runs and installed files are not counted", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-help-copies-"));
    try {
      const skills = path.join(dir, "skills");
      writeText(
        path.join(skills, "one", "scripts", "tool.py"),
        `"""${words("doc")}\n\n${words("cmd")}\n${words("short")}"""\n`,
      );
      writeText(
        path.join(skills, "one", "scripts", "node_modules", "dep", "index.js"),
        `// ${words("dep")}\n`,
      );
      const shortWords = words("short").replace(/\.$/u, "").split(" ");
      const chunks: Array<string> = [];
      for (let i = 0; i < shortWords.length; i += 5) {
        chunks.push(shortWords.slice(i, i + 5).join(" "));
      }
      const broken = chunks.join(" x ");
      writeText(
        path.join(skills, "one", "SKILL.md"),
        `\`\`\`\n${words("doc")}\n\`\`\`\n\n\`${words("cmd")}\`\n\n${broken}\n\n${words("dep")}\n`,
      );
      writeText(path.join(skills, "two", "SKILL.md"), words("doc"));
      expect(findCopies(skills)).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a copy starts at the threshold and a byte order mark hides nothing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dotfiles-help-copies-"));
    try {
      const skills = path.join(dir, "skills");
      const cases: ReadonlyArray<readonly [string, number]> = [
        ["at", COPIED_WORDS],
        ["under", COPIED_WORDS - 1],
      ];
      for (const [name, count] of cases) {
        writeText(
          path.join(skills, name, "scripts", "tool.py"),
          `\uFEFF"""${words(name, count)}"""\n`,
        );
        writeText(
          path.join(skills, name, "SKILL.md"),
          `\uFEFF${words(name, count)}`,
        );
      }
      const found = Object.fromEntries(
        findCopies(skills).map((copy) => [copy.key, copy.words]),
      );
      expect(found).toEqual({
        "skills/at|scripts/tool.py|SKILL.md": COPIED_WORDS,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
