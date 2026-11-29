#!/usr/bin/env python3
"""Deterministic PR Workbench scaffolder for Visual Kit v2.

Fetches PR metadata/diffs/comments from GitHub (`--pr`) or a local branch (`--local`),
classifies changed files into core / tests / mechanical, extracts static import edges
between changed files, and writes `diffs.json` + `body.html` (plus optional `--compile`).

Usage:
  pr_canvas.py --pr 123 [--repo owner/repo] --out-dir ./out [--compile pr.html]
  pr_canvas.py --local [--base origin/main] [--cwd .] --out-dir ./out [--compile pr.html]
"""
from __future__ import annotations

import argparse
import html
import importlib.util
import json
import posixpath
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

LOCKFILES = frozenset({
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
    "cargo.lock",
    "poetry.lock",
    "uv.lock",
    "pipfile.lock",
    "composer.lock",
    "gemfile.lock",
    "go.sum",
    "flake.lock",
    "podfile.lock",
    "packages.lock.json",
    "shrinkwrap.yaml",
})

MECHANICAL_BASENAMES = frozenset({
    "changelog.md",
    "changelog",
    "history.md",
    "license",
    "license.md",
    "license.txt",
    "notice",
    ".gitignore",
    ".gitattributes",
    ".editorconfig",
    ".prettierignore",
    ".eslintignore",
})

MECHANICAL_DIR_SEGMENTS = frozenset({
    "__snapshots__",
    "generated",
    "dist",
    "build",
    "vendor",
    "node_modules",
})

MECHANICAL_EXTENSIONS = frozenset({
    ".snap",
    ".map",
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".ico",
    ".woff",
    ".woff2",
    ".ttf",
    ".eot",
    ".pdf",
    ".zip",
    ".gz",
})

TEST_DIR_SEGMENTS = frozenset({
    "test",
    "tests",
    "__tests__",
    "spec",
    "specs",
    "e2e",
    "fixtures",
    "testdata",
})

EXT_TO_LANG = {
    ".ts": "ts",
    ".mts": "ts",
    ".cts": "ts",
    ".tsx": "tsx",
    ".js": "js",
    ".mjs": "js",
    ".cjs": "js",
    ".jsx": "jsx",
    ".py": "py",
    ".pyi": "py",
    ".rs": "rs",
    ".go": "go",
    ".css": "css",
    ".scss": "css",
    ".less": "css",
    ".html": "html",
    ".htm": "html",
    ".svg": "html",
    ".xml": "html",
    ".json": "json",
    ".jsonc": "json",
    ".toml": "toml",
    ".sql": "sql",
    ".sh": "sh",
    ".bash": "bash",
    ".zsh": "sh",
}

DIFF_HEADER_RE = re.compile(
    r'^diff --git (?:"a/((?:[^"\\]|\\.)+)"|a/(.+?)) (?:"b/((?:[^"\\]|\\.)+)"|b/(.+))$'
)
JS_IMPORT_RE = re.compile(
    r"""(?:import\s+(?:[\s\S]*?\s+from\s+)?|export\s+(?:[\s\S]*?\s+from\s+)?|require\s*\(\s*)["']([^"']+)["']"""
)
PY_FROM_IMPORT_RE = re.compile(r"^\s*from\s+(\.+[\w.]*|[\w.]+)\s+import\s+(.+)")
PY_IMPORT_RE = re.compile(r"^\s*import\s+(.+)")
RS_USE_RE = re.compile(r"^\s*(?:pub\s+)?use\s+(?:crate|super|self)::([\w:]+)")
RS_MOD_RE = re.compile(r"^\s*(?:pub\s+)?mod\s+(\w+)\s*;")
GO_IMPORT_RE = re.compile(r'^\s*(?:import\s+)?(?:[\w.]+\s+)?"([^"]+)"')
PR_URL_RE = re.compile(r"https?://[^/]+/([^/]+/[^/]+)/pull/(\d+)")


def _safe_json_for_script(obj: Any) -> str:
    dumped = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    return (
        dumped.replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )


def detect_lang_from_path(path: str) -> str:
    ext = posixpath.splitext(path.lower())[1]
    return EXT_TO_LANG.get(ext, "")


def classify_file(path: str) -> str:
    """Deterministically classify a changed file into 'core', 'tests', or 'mechanical'."""
    norm = path.replace("\\", "/").strip("/")
    parts = [p.lower() for p in norm.split("/") if p]
    if not parts:
        return "core"
    base = parts[-1]
    dirs = set(parts[:-1])
    ext = posixpath.splitext(base)[1]

    # Mechanical checks first so snapshots/generated files under tests/ stay mechanical.
    if base in LOCKFILES or base in MECHANICAL_BASENAMES:
        return "mechanical"
    if dirs & MECHANICAL_DIR_SEGMENTS:
        return "mechanical"
    if ext in MECHANICAL_EXTENSIONS:
        return "mechanical"
    if (
        base.endswith(".min.js")
        or base.endswith(".min.css")
        or base.endswith(".pb.go")
        or base.endswith("_pb2.py")
        or ".generated." in base
        or base.startswith(".prettierrc")
    ):
        return "mechanical"
    if ext == ".md" and ("docs" in dirs or base in ("readme.md", "contributing.md")):
        return "mechanical"

    # Tests classification.
    if dirs & TEST_DIR_SEGMENTS:
        return "tests"
    if (
        base.startswith("test_")
        or base == "conftest.py"
        or base.endswith("_test.py")
        or base.endswith("_test.go")
        or base.endswith("_test.rs")
        or ".test." in base
        or ".spec." in base
    ):
        return "tests"

    return "core"


def _unquote_git_path(raw: str, *, quoted: bool = False) -> str:
    """Decode a git C-quoted path (octal UTF-8 bytes and backslash escapes)."""
    s = raw.strip()
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        s = s[1:-1]
        quoted = True
    if not quoted or "\\" not in s:
        return s
    out = bytearray()
    i = 0
    simple = {
        "\\": b"\\",
        '"': b'"',
        "a": b"\a",
        "b": b"\b",
        "f": b"\f",
        "n": b"\n",
        "r": b"\r",
        "t": b"\t",
        "v": b"\v",
    }
    while i < len(s):
        if s[i] == "\\" and i + 1 < len(s):
            nxt = s[i + 1]
            if i + 3 < len(s) and all(c in "01234567" for c in s[i + 1 : i + 4]):
                out.append(int(s[i + 1 : i + 4], 8))
                i += 4
                continue
            if nxt in simple:
                out.extend(simple[nxt])
                i += 2
                continue
        out.extend(s[i].encode("utf-8"))
        i += 1
    return out.decode("utf-8", errors="replace")


def parse_unified_diff_by_file(diff_text: str) -> dict[str, dict[str, Any]]:
    """Parse a multi-file unified diff into per-file hunk-only patches and +/- counts."""
    files: dict[str, dict[str, Any]] = {}
    current_path: str | None = None
    current_lines: list[str] = []
    additions = 0
    deletions = 0
    status = "modified"
    in_hunk = False

    def flush() -> None:
        nonlocal current_path, current_lines, additions, deletions, status, in_hunk
        if current_path is not None:
            files[current_path] = {
                "filename": current_path,
                "patch": "\n".join(current_lines).rstrip("\n"),
                "additions": additions,
                "deletions": deletions,
                "status": status,
                "category": classify_file(current_path),
            }
        current_path = None
        current_lines = []
        additions = 0
        deletions = 0
        status = "modified"
        in_hunk = False

    for line in diff_text.splitlines():
        m = DIFF_HEADER_RE.match(line)
        if m:
            flush()
            if m.group(3) is not None:
                current_path = _unquote_git_path(m.group(3), quoted=True)
            elif m.group(4) is not None:
                current_path = m.group(4)
            elif m.group(1) is not None:
                current_path = _unquote_git_path(m.group(1), quoted=True)
            else:
                current_path = m.group(2)
            in_hunk = False
            continue

        if current_path is None:
            # Support single-file diff without leading `diff --git` header.
            if line.startswith("+++ "):
                raw_target = line[4:].strip()
                if raw_target.startswith('"b/') and raw_target.endswith('"'):
                    current_path = _unquote_git_path(raw_target[3:-1], quoted=True)
                elif raw_target.startswith("b/"):
                    current_path = raw_target[2:]
                in_hunk = False
            continue

        if not in_hunk:
            if line.startswith("new file mode "):
                status = "added"
            elif line.startswith("deleted file mode "):
                status = "removed"
            elif line.startswith("rename to "):
                status = "renamed"
                current_path = _unquote_git_path(line[len("rename to "):].strip())
            elif line.startswith("--- ") and status == "removed":
                raw_old = line[4:].strip()
                if raw_old.startswith('"a/') and raw_old.endswith('"'):
                    current_path = _unquote_git_path(raw_old[3:-1], quoted=True)
                elif raw_old.startswith("a/"):
                    current_path = raw_old[2:]
            elif line.startswith("+++ ") and line[4:].strip() != "/dev/null":
                raw_new = line[4:].strip()
                if raw_new.startswith('"b/') and raw_new.endswith('"'):
                    current_path = _unquote_git_path(raw_new[3:-1], quoted=True)
                elif raw_new.startswith("b/"):
                    current_path = raw_new[2:]
            elif line.startswith("@@"):
                in_hunk = True
                current_lines.append(line)
            continue

        # Inside a hunk: classify strictly by leading diff sigil so deleted `-- ` lines are never dropped.
        if line.startswith("+"):
            additions += 1
        elif line.startswith("-"):
            deletions += 1
        current_lines.append(line)

    flush()
    return files


def _strip_ext(path: str) -> str:
    return posixpath.splitext(path)[0]


def _parse_py_import_names(raw: str) -> list[str]:
    """Parse imported module or symbol names from a Python import clause."""
    cleaned = raw.split("#", 1)[0].strip().strip("()")
    names: list[str] = []
    for part in cleaned.split(","):
        token = part.strip()
        if not token or token == "*":
            continue
        ident = token.split()[0].strip("()")
        if re.fullmatch(r"[\w.]+", ident):
            names.append(ident)
    return names


def _resolve_import_target(src_path: str, spec: str, all_files: list[str]) -> str | None:
    """Resolve an import specifier to another changed file in the PR, if any."""
    if not spec:
        return None
    src_dir = posixpath.dirname(src_path)

    # Relative JS/TS import: ./foo, ../bar
    if spec.startswith("./") or spec.startswith("../"):
        rel = posixpath.normpath(posixpath.join(src_dir, spec))
        candidates = [rel]
    elif spec.startswith("."):
        # Python relative import like .utils or ..core.auth
        dots = len(spec) - len(spec.lstrip("."))
        rest = spec.lstrip(".").replace(".", "/")
        base_dir = src_dir
        for _ in range(dots - 1):
            base_dir = posixpath.dirname(base_dir)
        rel = posixpath.normpath(posixpath.join(base_dir, rest)) if rest else base_dir
        candidates = [rel]
    else:
        # Module path (Python a.b.c, Rust a::b, Go pkg/sub, TS alias)
        slash_spec = spec.replace("::", "/").replace(".", "/")
        candidates = [spec, slash_spec]

    for target in all_files:
        if target == src_path:
            continue
        t_no_ext = _strip_ext(target)
        for cand in candidates:
            c_clean = cand.strip("/")
            if not c_clean:
                continue
            if target == c_clean or t_no_ext == c_clean:
                return target
            if t_no_ext.endswith("/" + c_clean) or t_no_ext == c_clean + "/index" or t_no_ext == c_clean + "/__init__":
                return target
            if t_no_ext.endswith("/" + c_clean + "/index") or t_no_ext.endswith("/" + c_clean + "/__init__"):
                return target
    return None


def extract_file_graph(files: list[dict[str, Any]] | dict[str, str]) -> dict[str, list[dict[str, str]]]:
    """Extract static import edges between changed files for `[data-vk-graph]`."""
    if isinstance(files, dict):
        items = [{"filename": k, "patch": v} for k, v in files.items()]
    else:
        items = list(files)

    all_paths = [str(it.get("filename", "")) for it in items if it.get("filename")]
    seen_edges: set[tuple[str, str]] = set()
    edges: list[dict[str, str]] = []
    connected_nodes: set[str] = set()

    for it in items:
        src = str(it.get("filename", ""))
        patch = str(it.get("patch", "") or "")
        if not src or not patch:
            continue
        ext = posixpath.splitext(src.lower())[1]
        for raw_line in patch.splitlines():
            if raw_line.startswith(("diff ", "--- ", "+++ ", "@@", "-")):
                continue
            line = raw_line[1:] if raw_line[:1] in ("+", " ") else raw_line
            specs: list[str] = []
            if ext in (".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"):
                specs.extend(JS_IMPORT_RE.findall(line))
            elif ext in (".py", ".pyi"):
                m1 = PY_FROM_IMPORT_RE.match(line)
                if m1:
                    mod_spec = m1.group(1)
                    imported = _parse_py_import_names(m1.group(2))
                    if mod_spec.strip(".") == "":
                        for name in imported:
                            specs.append(f"{mod_spec}{name}")
                    else:
                        specs.append(mod_spec)
                        for name in imported:
                            specs.append(f"{mod_spec}.{name}")
                else:
                    m2 = PY_IMPORT_RE.match(line)
                    if m2:
                        specs.extend(_parse_py_import_names(m2.group(1)))
            elif ext == ".rs":
                m1 = RS_USE_RE.match(line)
                if m1:
                    specs.append(m1.group(1))
                m2 = RS_MOD_RE.match(line)
                if m2:
                    specs.append("./" + m2.group(1))
            elif ext == ".go":
                m1 = GO_IMPORT_RE.match(line)
                if m1:
                    specs.append(m1.group(1))

            for spec in specs:
                target = _resolve_import_target(src, spec, all_paths)
                if target and (src, target) not in seen_edges:
                    seen_edges.add((src, target))
                    edges.append({"from": src, "to": target, "label": "imports"})
                    connected_nodes.add(src)
                    connected_nodes.add(target)

    nodes: list[dict[str, str]] = []
    for it in items:
        fname = str(it.get("filename", ""))
        if not fname or fname not in connected_nodes:
            continue
        cat = str(it.get("category") or classify_file(fname))
        add = int(it.get("additions", 0) or 0)
        dele = int(it.get("deletions", 0) or 0)
        nodes.append({
            "id": fname,
            "label": posixpath.basename(fname),
            "sub": f"{cat} · +{add}/-{dele}",
        })

    return {"nodes": nodes, "edges": edges}


def render_workbench_fragment(
    pr_meta: dict[str, Any],
    files: list[dict[str, Any]],
    comments: dict[str, list[dict[str, Any]]] | None = None,
    graph: dict[str, Any] | None = None,
) -> str:
    """Render a Visual Kit v2 `[data-vk-workbench]` HTML body fragment."""
    title = str(pr_meta.get("title") or "PR Review Workbench")
    subtitle = str(pr_meta.get("subtitle") or "")
    author = str(pr_meta.get("author") or "")
    branch = str(pr_meta.get("branch") or "")
    url = str(pr_meta.get("url") or "")

    normalized_files: list[dict[str, Any]] = []
    for f in files:
        fname = str(f.get("filename", ""))
        if not fname:
            continue
        normalized_files.append({
            "filename": fname,
            "category": str(f.get("category") or classify_file(fname)),
            "additions": int(f.get("additions", 0) or 0),
            "deletions": int(f.get("deletions", 0) or 0),
            "status": str(f.get("status") or "modified"),
            "patch": str(f.get("patch") or ""),
        })

    cat_order = {"core": 0, "tests": 1, "mechanical": 2}
    normalized_files.sort(key=lambda item: (cat_order.get(item["category"], 9), item["filename"]))

    total_add = sum(f["additions"] for f in normalized_files)
    total_del = sum(f["deletions"] for f in normalized_files)
    counts = {"core": 0, "tests": 0, "mechanical": 0}
    for f in normalized_files:
        cat = f["category"]
        if cat in counts:
            counts[cat] += 1

    meta_bits: list[str] = []
    if author:
        meta_bits.append(f"Author: {html.escape(author)}")
    if branch:
        meta_bits.append(f"Branch: {html.escape(branch)}")
    if subtitle:
        meta_bits.append(html.escape(subtitle))
    if url:
        safe_url = html.escape(url, quote=True)
        meta_bits.append(f'<a href="{safe_url}" target="_blank" rel="noopener noreferrer">Open PR</a>')
    sub_html = f'<p class="vk-sub">{" · ".join(meta_bits)}</p>' if meta_bits else ""

    parts: list[str] = []

    # Header panel with PR stats
    parts.append(
        '<header class="vk-panel">\n'
        '  <div class="vk-panel-head">\n'
        '    <div>\n'
        f'      <h1 class="vk-title">{html.escape(title)}</h1>\n'
        f'      {sub_html}\n'
        '    </div>\n'
        '    <div class="vk-badges">\n'
        f'      <span class="vk-badge">{len(normalized_files)} files</span>\n'
        f'      <span class="vk-badge vk-badge-ok">+{total_add}</span>\n'
        f'      <span class="vk-badge vk-badge-danger">-{total_del}</span>\n'
        f'      <span class="vk-badge">Core {counts["core"]}</span>\n'
        f'      <span class="vk-badge">Tests {counts["tests"]}</span>\n'
        f'      <span class="vk-badge">Mechanical {counts["mechanical"]}</span>\n'
        '    </div>\n'
        '  </div>\n'
        '</header>'
    )

    # Optional changed-file dependency graph when >= 2 files share imports
    if graph and len(graph.get("nodes") or []) >= 2 and len(graph.get("edges") or []) >= 1:
        graph_json = _safe_json_for_script(graph)
        parts.append(
            '<section class="vk-panel">\n'
            '  <div class="vk-panel-head">\n'
            '    <div>\n'
            '      <h2 class="vk-title">Changed-File Dependency Map</h2>\n'
            '      <p class="vk-sub">Static import edges detected between modified files in this diff.</p>\n'
            '    </div>\n'
            '  </div>\n'
            f'  <div data-vk-graph><script type="application/json">{graph_json}</script></div>\n'
            '</section>'
        )

    # Workbench container
    chev_svg = (
        '<svg class="vk-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" '
        'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
        '<path d="M6 3.5L10.5 8L6 12.5"/></svg>'
    )
    comments_map = comments or {}
    card_blocks: list[str] = []
    open_core_remaining = 3

    for f in normalized_files:
        fname = f["filename"]
        cat = f["category"]
        lang = detect_lang_from_path(fname)
        escaped_name = html.escape(fname, quote=True)
        file_comments = comments_map.get(fname) or []
        is_open = cat == "core" and open_core_remaining > 0
        if is_open:
            open_core_remaining -= 1
        open_attr = " open" if is_open else ""
        lang_attr = f' data-lang="{html.escape(lang, quote=True)}"' if lang else ""
        cmt_badge = (
            f'<span class="vk-badge vk-badge-warn">{len(file_comments)} comment'
            f'{"s" if len(file_comments) != 1 else ""}</span>'
            if file_comments
            else ""
        )
        cat_badge_cls = "vk-badge-ok" if cat == "tests" else ("vk-badge-moved" if cat == "mechanical" else "")
        card_blocks.append(
            f'  <details class="vk-card" data-category="{html.escape(cat, quote=True)}" '
            f'data-file="{escaped_name}"{open_attr}>\n'
            '    <summary>\n'
            f'      <span class="vk-card-title">{chev_svg}{html.escape(fname)}</span>\n'
            '      <span class="vk-badges">\n'
            f'        <span class="vk-badge {cat_badge_cls}">{html.escape(cat)}</span>\n'
            f'        <span class="vk-badge vk-badge-ok">+{f["additions"]}</span>\n'
            f'        <span class="vk-badge vk-badge-danger">-{f["deletions"]}</span>\n'
            f'        {cmt_badge}\n'
            '        <label class="vk-review-check"><input type="checkbox" data-vk-reviewed> Reviewed</label>\n'
            '      </span>\n'
            '    </summary>\n'
            '    <div class="vk-card-body">\n'
            f'      <div data-vk-diff="{escaped_name}"{lang_attr}></div>\n'
            '    </div>\n'
            '  </details>'
        )

    parts.append(
        '<section data-vk-workbench style="display:flex;flex-direction:column;gap:12px;">\n'
        '  <div class="vk-wb-bar"></div>\n'
        + ("\n".join(card_blocks) if card_blocks else '  <div class="vk-callout">No changed files found.</div>')
        + "\n</section>"
    )

    if comments_map:
        safe_comments = _safe_json_for_script(comments_map)
        parts.append(f'<script id="vk-comments-json" type="application/json">{safe_comments}</script>')

    # Reviewer checklist
    parts.append(
        '<section class="vk-panel">\n'
        '  <div class="vk-panel-head">\n'
        '    <div>\n'
        '      <h2 class="vk-title">Reviewer Checklist</h2>\n'
        '      <p class="vk-sub">Use j / k to move between files and mark each card reviewed as you go.</p>\n'
        '    </div>\n'
        '  </div>\n'
        '  <ul class="vk-checklist">\n'
        '    <li><label><input type="checkbox"> Core changes match the stated intent with no silent edge-case regressions.</label></li>\n'
        '    <li><label><input type="checkbox"> Tests cover new behavior and failure paths without over-mocking internals.</label></li>\n'
        '    <li><label><input type="checkbox"> Mechanical, lockfile, and generated diffs match the code changes.</label></li>\n'
        '  </ul>\n'
        '</section>'
    )

    return "\n\n".join(parts) + "\n"


def _run_cmd(args: list[str], cwd: Path | None = None) -> str:
    proc = subprocess.run(
        args,
        cwd=str(cwd) if cwd else None,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"Command failed ({' '.join(args)}): {(proc.stderr or proc.stdout).strip()}")
    return proc.stdout


def _parse_pr_ref(pr_arg: str, repo_arg: str | None) -> tuple[str, str]:
    m = PR_URL_RE.match(pr_arg.strip())
    if m:
        return repo_arg or m.group(1), m.group(2)
    number = pr_arg.strip().lstrip("#")
    if not number.isdigit():
        raise ValueError(f"Expected PR number or GitHub PR URL, got: {pr_arg}")
    repo = repo_arg
    if not repo:
        repo = _run_cmd(["gh", "repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"]).strip()
    return repo, number


def _flatten_slurped(raw_json: str) -> list[dict[str, Any]]:
    data = json.loads(raw_json) if raw_json.strip() else []
    if not isinstance(data, list):
        return []
    out: list[dict[str, Any]] = []
    for item in data:
        if isinstance(item, list):
            out.extend(x for x in item if isinstance(x, dict))
        elif isinstance(item, dict):
            out.append(item)
    return out


def fetch_github_pr(pr_arg: str, repo_arg: str | None = None) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, list[dict[str, Any]]]]:
    repo, number = _parse_pr_ref(pr_arg, repo_arg)
    pr_data = json.loads(_run_cmd(["gh", "api", f"repos/{repo}/pulls/{number}"]))
    raw_files = _flatten_slurped(_run_cmd(["gh", "api", "--paginate", "--slurp", f"repos/{repo}/pulls/{number}/files"]))
    raw_comments = _flatten_slurped(_run_cmd(["gh", "api", "--paginate", "--slurp", f"repos/{repo}/pulls/{number}/comments"]))

    pr_meta = {
        "title": f"PR #{number}: {pr_data.get('title', '')}".strip(),
        "author": (pr_data.get("user") or {}).get("login", ""),
        "branch": f"{(pr_data.get('head') or {}).get('ref', '')} → {(pr_data.get('base') or {}).get('ref', '')}",
        "url": pr_data.get("html_url", ""),
    }

    files: list[dict[str, Any]] = []
    for f in raw_files:
        fname = str(f.get("filename", ""))
        if not fname:
            continue
        files.append({
            "filename": fname,
            "patch": str(f.get("patch") or ""),
            "additions": int(f.get("additions", 0) or 0),
            "deletions": int(f.get("deletions", 0) or 0),
            "status": str(f.get("status") or "modified"),
            "category": classify_file(fname),
        })

    comments: dict[str, list[dict[str, Any]]] = {}
    for c in raw_comments:
        path = str(c.get("path") or "")
        line = c.get("line") or c.get("original_line")
        body = str(c.get("body") or "").strip()
        if not path or line is None or not body:
            continue
        comments.setdefault(path, []).append({
            "line": int(line),
            "side": "old" if c.get("side") == "LEFT" else "new",
            "author": str((c.get("user") or {}).get("login") or "reviewer"),
            "text": body,
        })

    return pr_meta, files, comments


def fetch_local_branch(base: str, cwd: Path) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, list[dict[str, Any]]]]:
    branch = _run_cmd(["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd=cwd).strip()
    status_out = _run_cmd(["git", "status", "--short"], cwd=cwd).strip()
    dirty_count = len([ln for ln in status_out.splitlines() if ln.strip()])

    diff_flags = ["git", "-c", "core.quotePath=false", "diff", "--src-prefix=a/", "--dst-prefix=b/", "--no-ext-diff", "--no-color"]
    proc = subprocess.run(
        [*diff_flags, f"{base}...HEAD"],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if proc.returncode != 0:
        diff_text = _run_cmd([*diff_flags, base], cwd=cwd)
    else:
        diff_text = proc.stdout

    parsed = parse_unified_diff_by_file(diff_text)
    subtitle = f"vs {base}" + (f" · {dirty_count} uncommitted change(s)" if dirty_count else "")
    pr_meta = {
        "title": f"Local Review: {branch}",
        "branch": branch,
        "subtitle": subtitle,
    }
    return pr_meta, list(parsed.values()), {}


def _load_build_module():
    build_path = Path(__file__).resolve().parent / "build.py"
    spec = importlib.util.spec_from_file_location("visual_build_internal", build_path)
    if not spec or not spec.loader:
        raise RuntimeError(f"Unable to load build.py from {build_path}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Scaffold a Visual Kit v2 PR Workbench from GitHub or local git.")
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--pr", help="GitHub PR number or full PR URL.")
    source.add_argument("--local", action="store_true", help="Read unpushed local branch diff via git.")
    parser.add_argument("--repo", help="GitHub owner/repo (optional if --pr is a URL or inside a repo).")
    parser.add_argument("--base", default="origin/main", help="Base ref for --local mode (default: origin/main).")
    parser.add_argument("--cwd", type=Path, default=Path("."), help="Repository path for --local mode.")
    parser.add_argument("--out-dir", type=Path, required=True, help="Output directory for diffs.json and body.html.")
    parser.add_argument("--compile", type=Path, help="Optional output HTML path to compile directly via build.py.")
    parser.add_argument("--style", default="nova", choices=("nova", "vega", "maia"), help="Visual preset for --compile.")
    parser.add_argument("--mode", default="t3", choices=("t3", "standalone"), help="Output mode for --compile.")
    parser.add_argument("--title", help="Override document title.")
    args = parser.parse_args(argv)

    if args.pr:
        pr_meta, files, comments = fetch_github_pr(args.pr, args.repo)
    else:
        pr_meta, files, comments = fetch_local_branch(args.base, args.cwd)

    if args.title:
        pr_meta["title"] = args.title

    graph = extract_file_graph(files)
    diffs_map = {f["filename"]: f.get("patch", "") for f in files}
    diffs_json = json.dumps(diffs_map, ensure_ascii=False, indent=2)
    body_html = render_workbench_fragment(pr_meta, files, comments=comments, graph=graph)

    args.out_dir.mkdir(parents=True, exist_ok=True)
    (args.out_dir / "diffs.json").write_text(diffs_json, encoding="utf-8")
    (args.out_dir / "body.html").write_text(body_html, encoding="utf-8")

    if args.compile:
        build_mod = _load_build_module()
        compiled = build_mod.compile_html(
            body_html,
            title=str(pr_meta.get("title") or "PR Review"),
            style=args.style,
            mode=args.mode,
            diffs_json=diffs_json,
        )
        args.compile.parent.mkdir(parents=True, exist_ok=True)
        args.compile.write_text(compiled, encoding="utf-8")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
