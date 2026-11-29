"""Unit and planted-error tests for packages/visual v2 builder, scaffolder, checker, and runtimes."""
from __future__ import annotations

import importlib.util
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

VISUAL_ROOT = Path(__file__).resolve().parents[1]
PLUGIN_DIR = VISUAL_ROOT / "plugin"


def _load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


build_mod = _load_module("visual_build", PLUGIN_DIR / "scripts" / "build.py")
check_mod = _load_module("visual_check", PLUGIN_DIR / "scripts" / "check.py")
pr_mod = _load_module("visual_pr_canvas", PLUGIN_DIR / "scripts" / "pr_canvas.py")


class VisualKitTests(unittest.TestCase):
    def test_tokens_css_has_geist_all_styles_and_linear_spring(self) -> None:
        tokens = (PLUGIN_DIR / "kit" / "tokens.css").read_text(encoding="utf-8")
        self.assertIn("'Geist'", tokens)
        self.assertIn("'Geist Mono'", tokens)
        self.assertIn("'Geist Serif'", tokens)
        self.assertIn('[data-style="nova"]', tokens)
        self.assertIn('[data-style="vega"]', tokens)
        self.assertIn('[data-style="maia"]', tokens)
        self.assertIn("linear(", tokens)

    def test_all_runtime_modules_exist(self) -> None:
        for feat in build_mod.FEATURES:
            path = PLUGIN_DIR / "kit" / "runtime" / f"{feat}.js"
            self.assertTrue(path.is_file(), f"missing runtime module {path}")

    def test_build_compiles_self_contained_html_and_tree_shakes_features(self) -> None:
        fragment = (
            '<section class="vk-panel">'
            '<h2 class="vk-title">Flow</h2>'
            '<svg role="img" aria-label="Sample flow"></svg>'
            "</section>"
        )
        out = build_mod.compile_html(
            fragment,
            title="Flow <test>",
            style="vega",
            mode="t3",
            features=["stepper"],
        )
        self.assertIn("<title>Flow &lt;test&gt;</title>", out)
        self.assertIn('<body data-mode="t3">', out)
        self.assertIn('<div class="vk-root" data-style="vega">', out)
        self.assertIn("initStepper", out)
        self.assertIn("fitSvg", out)
        self.assertNotIn("initDiffRenderer", out)
        self.assertNotIn("renderGraph", out)
        self.assertEqual(check_mod.check_static(out), [])

    def test_build_auto_detects_declarative_engines(self) -> None:
        fragment = (
            '<div data-vk-graph><script type="application/json">{"nodes":[],"edges":[]}</script></div>'
            '<div data-vk-sequence><script type="application/json">{"actors":[],"steps":[]}</script></div>'
            '<div data-vk-fsm><script type="application/json">{"initial":"a","states":[],"transitions":[]}</script></div>'
            '<div data-vk-chart><script type="application/json">{"type":"bar","series":[]}</script></div>'
            '<div data-vk-playground><script type="application/json">{"controls":[]}</script></div>'
        )
        out = build_mod.compile_html(fragment, title="All engines")
        for symbol in ("renderGraph", "renderSequence", "renderFsm", "renderChart", "renderPlayground"):
            self.assertIn(symbol, out)
        self.assertNotIn("initDiffRenderer", out)
        self.assertEqual(check_mod.check_static(out), [])

        # A playground with a linked "chart" spec auto-bundles chart.js without an explicit [data-vk-chart].
        pg_chart = (
            '<div data-vk-playground><script type="application/json">'
            '{"controls":[],"chart":{"type":"bar","categories":["A"],"series":[{"name":"S","values":[1]}]}}'
            "</script></div>"
        )
        out_pg_chart = build_mod.compile_html(pg_chart, title="Playground linked chart")
        self.assertIn("renderPlayground", out_pg_chart)
        self.assertIn("renderChart", out_pg_chart)
        self.assertEqual(check_mod.check_static(out_pg_chart), [])

    def test_build_rejects_full_html_document_input(self) -> None:
        with self.assertRaises(ValueError):
            build_mod.compile_html("<!doctype html><html><body>hi</body></html>")

    def test_build_escapes_script_closing_tag_and_html_comment_in_diff_json(self) -> None:
        payload = json.dumps({"a.ts": "+ const x = '<!-- hi --></script><script>alert(1)</script>';"})
        out = build_mod.compile_html(
            '<div data-vk-diff="a.ts"></div>',
            diffs_json=payload,
        )
        self.assertIn("initDiffRenderer", out)
        self.assertNotIn("</script><script>alert(1)", out)
        self.assertNotIn("<!-- hi -->", out)
        start = out.index('<script id="vk-diffs-json" type="application/json">') + len(
            '<script id="vk-diffs-json" type="application/json">'
        )
        end = out.index("</script>", start)
        decoded = json.loads(out[start:end])
        self.assertEqual(decoded["a.ts"], "+ const x = '<!-- hi --></script><script>alert(1)</script>';")
        self.assertEqual(check_mod.check_static(out), [])

    def test_build_standalone_mode_includes_core_and_passes_static_checks(self) -> None:
        out = build_mod.compile_html(
            '<section class="vk-panel"><h2 class="vk-title">Standalone</h2></section>',
            style="maia",
            mode="standalone",
        )
        self.assertIn('<body data-mode="standalone">', out)
        self.assertIn("initStandaloneBar", out)
        self.assertEqual(check_mod.check_static(out), [])

    def test_check_static_catches_planted_defects(self) -> None:
        bad_html = """<!doctype html>
<html><head>
<link href="https://fonts.googleapis.com/css2?family=Inter" rel="stylesheet">
<style>
  html, body { height: 100vh; background: #1a1a1a; font-family: Inter, sans-serif; }
</style>
</head>
<body data-mode="t3">
  <div onclick="toggle(this)">Toggle</div>
  <svg viewBox="0 0 100 50"><rect width="50" height="20"/></svg>
</body></html>"""
        issues = check_mod.check_static(bad_html)
        joined = "\n".join(issues)
        self.assertIn("Geist", joined)
        self.assertIn("external", joined)
        self.assertIn("vh", joined)
        self.assertIn("opaque background", joined)
        self.assertIn("keyboard accessible", joined)
        self.assertIn("<svg>", joined)

        for snippet in (
            '<style>@import url("https://cdn.example.com/a.css");</style>',
            '<style>.x { background: url(https://cdn.example.com/bg.png); }</style>',
            '<img src="https://cdn.example.com/pic.png" alt="pic">',
            '<img srcset="https://cdn.example.com/pic2x.png 2x" alt="pic">',
            '<iframe src="https://cdn.example.com/embed"></iframe>',
            '<div style="background: url(https://cdn.example.com/bg.png)">x</div>',
            '<svg role="img" aria-label="icon"><use href="https://cdn.example.com/sprite.svg#a"/></svg>',
            '<script src="//cdn.example.com/a.js"></script>',
        ):
            page = (
                "<!doctype html><html><head><style>body { font-family: 'Geist', sans-serif; }</style>"
                f"</head><body data-mode='t3'>{snippet}</body></html>"
            )
            self.assertTrue(
                any("external" in msg for msg in check_mod.check_static(page)),
                f"expected external URL check to catch: {snippet}",
            )

        # Prose URLs, code snippets, links, and diff JSON containing CSS @import/url() must NOT false-positive.
        code_page = build_mod.compile_html(
            '<section class="vk-panel">'
            '<pre class="vk-code"><code>const endpoint = new URL("https://api.example.com/v1/items");</code></pre>'
            '<p><a href="https://github.com/example/repo/pull/1">Open PR</a></p>'
            '<div data-vk-diff="styles.css"></div>'
            "</section>",
            diffs_json=json.dumps({
                "styles.css": "@@ -1 +1,2 @@\n+@import url(https://fonts.googleapis.com/css2?family=Inter);\n+.hero { background: url(https://cdn.example.com/bg.png); }"
            }),
        )
        self.assertEqual(check_mod.check_static(code_page), [])

    def test_check_browser_error_parsers(self) -> None:
        self.assertEqual(check_mod._parse_agent_browser_errors("No page errors\n\nnone\n[]\n"), [])
        self.assertEqual(
            check_mod._parse_agent_browser_errors("TypeError: Cannot read properties of null\n"),
            ["TypeError: Cannot read properties of null"],
        )
        self.assertEqual(
            check_mod._parse_agent_browser_console_errors("[log] ready\n[error] Boom\nError: bad spec\n"),
            ["[error] Boom", "Error: bad spec"],
        )

    def test_pr_canvas_python_relative_imports_and_hostile_filename(self) -> None:
        py_diff = (
            "diff --git a/pkg/app.py b/pkg/app.py\n"
            "--- a/pkg/app.py\n"
            "+++ b/pkg/app.py\n"
            "@@ -1,2 +1,4 @@\n"
            "+from .utils import helper\n"
            "+from . import models\n"
            " def run():\n"
            "     return helper(models)\n"
            "diff --git a/pkg/utils.py b/pkg/utils.py\n"
            "--- /dev/null\n"
            "+++ b/pkg/utils.py\n"
            "@@ -0,0 +1,2 @@\n"
            "+def helper(x): return x\n"
            "diff --git a/pkg/models.py b/pkg/models.py\n"
            "--- /dev/null\n"
            "+++ b/pkg/models.py\n"
            "@@ -0,0 +1,2 @@\n"
            "+class Item: pass\n"
            "diff --git a/pkg/sub/worker.py b/pkg/sub/worker.py\n"
            "--- /dev/null\n"
            "+++ b/pkg/sub/worker.py\n"
            "@@ -0,0 +1,2 @@\n"
            "+from ..utils import helper\n"
        )
        parsed = pr_mod.parse_unified_diff_by_file(py_diff)
        graph = pr_mod.extract_file_graph(list(parsed.values()))
        edge_pairs = {(e["from"], e["to"]) for e in graph["edges"]}
        self.assertIn(("pkg/app.py", "pkg/utils.py"), edge_pairs)
        self.assertIn(("pkg/app.py", "pkg/models.py"), edge_pairs)
        self.assertIn(("pkg/sub/worker.py", "pkg/utils.py"), edge_pairs)

        hostile_name = '"><img onerror=alert(1)>.ts'
        body = pr_mod.render_workbench_fragment(
            pr_meta={"title": "Escape check"},
            files=[{"filename": hostile_name, "patch": "+const x = 1;", "additions": 1, "deletions": 0}],
        )
        self.assertNotIn('<img onerror=alert(1)>', body)
        self.assertIn("&quot;&gt;&lt;img onerror=alert(1)&gt;.ts", body)

    def test_pr_canvas_hunk_only_patches_sql_comments_renames_quoted_paths_and_deleted_imports(self) -> None:
        raw_diff = (
            "diff --git a/schema.sql b/schema.sql\n"
            "index 80ab5a4..b996d11 100644\n"
            "--- a/schema.sql\n"
            "+++ b/schema.sql\n"
            "@@ -1,7 +1,4 @@\n"
            "--- schema v1\n"
            "--- owner: core\n"
            " CREATE TABLE t (id int);\n"
            " SELECT 1;\n"
            " SELECT 2;\n"
            " SELECT 3;\n"
            "-SELECT 2;\n"
            "diff --git a/old.py b/new.py\n"
            "similarity index 100%\n"
            "rename from old.py\n"
            "rename to new.py\n"
            'diff --git "a/\\303\\251.py" "b/\\303\\251.py"\n'
            "new file mode 100644\n"
            "index 0000000..1111111\n"
            "--- /dev/null\n"
            '+++ "b/\\303\\251.py"\n'
            "@@ -0,0 +1,2 @@\n"
            "-import obsolete\n"
            "+x = 1\n"
            'diff --git "a/q\\"x.py" "b/q\\"x.py"\n'
            "index 2222222..3333333 100644\n"
            '--- "a/q\\"x.py"\n'
            '+++ "b/q\\"x.py"\n'
            "@@ -1 +1 @@\n"
            "-a = 1\n"
            "+a = 2\n"
            "diff --git a/my b/c.py b/my b/c.py\n"
            "index 3333333..4444444 100644\n"
            "--- a/my b/c.py\n"
            "+++ b/my b/c.py\n"
            "@@ -1 +1 @@\n"
            "-z = 1\n"
            "+z = 2\n"
        )
        parsed = pr_mod.parse_unified_diff_by_file(raw_diff)
        self.assertIn("schema.sql", parsed)
        sql = parsed["schema.sql"]
        self.assertEqual(sql["deletions"], 3)
        self.assertNotIn("index 80ab5a4", sql["patch"])
        self.assertTrue(sql["patch"].startswith("@@ -1,7 +1,4 @@"))
        self.assertIn("--- schema v1", sql["patch"])

        self.assertIn("new.py", parsed)
        self.assertEqual(parsed["new.py"]["status"], "renamed")
        self.assertEqual(parsed["new.py"]["patch"], "")

        self.assertIn("é.py", parsed)
        self.assertEqual(parsed["é.py"]["status"], "added")
        self.assertNotIn("new file mode", parsed["é.py"]["patch"])
        self.assertIn('q"x.py', parsed)
        self.assertIn("my b/c.py", parsed)

        # Deleted import lines must not appear as active import edges.
        graph = pr_mod.extract_file_graph([
            {"filename": "pkg/a.py", "patch": "@@ -1 +1 @@\n-from .b import old\n+x = 1"},
            {"filename": "pkg/b.py", "patch": "@@ -1 +1 @@\n+y = 2"},
        ])
        self.assertEqual(graph["edges"], [])

    def test_pr_canvas_classifies_parses_extracts_graph_and_compiles(self) -> None:
        self.assertEqual(pr_mod.classify_file("src/http/retry.ts"), "core")
        self.assertEqual(pr_mod.classify_file("tests/test_retry.py"), "tests")
        self.assertEqual(pr_mod.classify_file("bun.lock"), "mechanical")

        sample_diff = (
            "diff --git a/src/client.ts b/src/client.ts\n"
            "--- a/src/client.ts\n"
            "+++ b/src/client.ts\n"
            "@@ -1,2 +1,3 @@\n"
            "+import { openBreaker } from './breaker'\n"
            " export function callApi() {\n"
            "+  return openBreaker()\n"
            " }\n"
            "diff --git a/src/breaker.ts b/src/breaker.ts\n"
            "--- /dev/null\n"
            "+++ b/src/breaker.ts\n"
            "@@ -0,0 +1,2 @@\n"
            "+export function openBreaker() { return true }\n"
        )
        parsed = pr_mod.parse_unified_diff_by_file(sample_diff)
        self.assertEqual(len(parsed), 2)
        file_list = list(parsed.values())
        diffs_map = {k: v["patch"] for k, v in parsed.items()}

        graph = pr_mod.extract_file_graph(file_list)
        self.assertIsNotNone(graph)
        edges = graph["edges"] if isinstance(graph, dict) else []
        self.assertTrue(
            any(e["from"] == "src/client.ts" and e["to"] == "src/breaker.ts" for e in edges),
            f"expected client -> breaker edge, got {graph}",
        )

        body = pr_mod.render_workbench_fragment(
            pr_meta={"title": "Add circuit breaker", "branch": "main <- feat/breaker"},
            files=file_list,
            comments={},
            graph=graph,
        )
        self.assertIn("data-vk-workbench", body)
        self.assertIn("data-vk-graph", body)
        compiled = build_mod.compile_html(
            body,
            title="PR #42",
            diffs_json=json.dumps(diffs_map),
        )
        self.assertIn("renderGraph", compiled)
        self.assertIn("initDiffRenderer", compiled)
        self.assertEqual(check_mod.check_static(compiled), [])

    def test_cli_roundtrip_writes_output_and_passes_check_cli(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            frag = Path(tmp) / "body.html"
            out = Path(tmp) / "page.html"
            frag.write_text(
                '<section class="vk-panel"><h2 class="vk-title">Check CLI</h2></section>\n',
                encoding="utf-8",
            )
            rc_build = build_mod.main(
                ["--input", str(frag), "--output", str(out), "--style", "nova", "--features", "diagram"]
            )
            self.assertEqual(rc_build, 0)
            rc_check = check_mod.main([str(out)])
            self.assertEqual(rc_check, 0)

    def test_playground_eval_expr_is_safe_and_accurate(self) -> None:
        if subprocess.run(["node", "--version"], capture_output=True).returncode != 0:
            self.skipTest("node not available")
        core = (PLUGIN_DIR / "kit" / "runtime" / "core.js").read_text(encoding="utf-8")
        pg = (PLUGIN_DIR / "kit" / "runtime" / "playground.js").read_text(encoding="utf-8")
        script = (
            "globalThis.window = globalThis; globalThis.document = { addEventListener() {}, body: { dataset: {} }, querySelectorAll() { return []; } };\n"
            + core + "\n" + pg + "\n"
            + "const eq = (a, b) => { if (Math.abs(a - b) > 1e-6) throw new Error(`${a} !== ${b}`); };\n"
            + "eq(VK.evalExpr('base * 2 ^ n', { base: 200, n: 3 }), 1600);\n"
            + "eq(VK.evalExpr('jitter ? total / 2 : total', { jitter: 1, total: 3000 }), 1500);\n"
            + "eq(VK.evalExpr('min(cap, base * 4)', { cap: 500, base: 200 }), 500);\n"
            + "const bad = VK.evalExpr('process.exit(1)', {}); if (!Number.isNaN(bad)) throw new Error('expected NaN for process.exit');\n"
            + "const proto = VK.evalExpr('constructor(1)', {}); if (!Number.isNaN(proto)) throw new Error('prototype function leak');\n"
            + "const proto2 = VK.evalExpr('toString(1)', {}); if (!Number.isNaN(proto2)) throw new Error('toString function leak');\n"
            + "const r = VK.evalExpr('constructor', {}); if (typeof r === 'function') throw new Error('prototype leak');\n"
            + "console.log('EVAL_EXPR_OK');\n"
        )
        proc = subprocess.run(["node", "-e", script], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertIn("EVAL_EXPR_OK", proc.stdout)

    def test_diff_runtime_import_folding_comments_escaping_and_speed(self) -> None:
        if subprocess.run(["node", "--version"], capture_output=True).returncode != 0:
            self.skipTest("node not available")
        diff_js = (PLUGIN_DIR / "kit" / "runtime" / "diff.js").read_text(encoding="utf-8")
        script = (
            "globalThis.window = globalThis;\n"
            "globalThis.document = { addEventListener() {}, getElementById() { return null; }, querySelector() { return null; }, querySelectorAll() { return []; }, title: 't' };\n"
            + diff_js
            + """
function makeEl(width) {
  return {
    innerHTML: '',
    dataset: {},
    clientWidth: width || 800,
    getAttribute() { return null; },
    getBoundingClientRect() { return { width: width || 800 }; },
    closest() { return null; }
  };
}

// 1. Import folding preserves exact old/new line numbers and attaches comments to line 4.
const patch = [
  '@@ -1,4 +1,5 @@',
  ' import { a } from "./a";',
  '+import { b } from "./b";',
  ' function run() {',
  '-  return a();',
  '+  return a() + b();',
  ' }'
].join('\\n');

const el = makeEl(800);
VK.renderDiff(el, patch, {
  lang: 'ts',
  hideImports: true,
  comments: [{ line: 4, side: 'new', author: 'Rev', text: 'Check overflow' }]
});
if (!el.innerHTML.includes('2 import lines hidden')) throw new Error('missing folded import marker: ' + el.innerHTML);
if (!el.innerHTML.includes('<td class="vk-diff-ln">2</td><td class="vk-diff-ln">3</td>')) throw new Error('wrong context line numbers: ' + el.innerHTML);
if (!el.innerHTML.includes('<td class="vk-diff-ln">3</td><td class="vk-diff-ln"></td>')) throw new Error('wrong del line number: ' + el.innerHTML);
if (!el.innerHTML.includes('<td class="vk-diff-ln"></td><td class="vk-diff-ln">4</td>')) throw new Error('wrong add line number: ' + el.innerHTML);
if (!el.innerHTML.includes('Check overflow')) throw new Error('comment on line 4 was dropped: ' + el.innerHTML);

// Comment attached to an import line keeps that import visible instead of dropping the comment.
const elImp = makeEl(800);
VK.renderDiff(elImp, patch, {
  lang: 'ts',
  hideImports: true,
  comments: [{ line: 2, side: 'new', author: 'Rev', text: 'Why new import?' }]
});
if (!elImp.innerHTML.includes('Why new import?')) throw new Error('comment on import line was dropped');

// 2. HTML escaping in syntax highlighter prevents raw tag injection.
for (const lang of ['html', 'ts', 'py']) {
  const hi = VK.highlightCode('<img onerror=alert(1)>', lang);
  if (hi.includes('<img')) throw new Error('raw HTML survived highlightCode for ' + lang + ': ' + hi);
}

// 3. Large diff INSIDE the 1500-line shingle cap (700 del + 700 add = 1400) runs shingle index fast.
const big = ['@@ -1,700 +1,700 @@'];
for (let i = 0; i < 700; i++) big.push('-const old_line = 42;');
for (let i = 0; i < 700; i++) big.push('+const old_line = 42;');
const elBig = makeEl(800);
const t0 = Date.now();
VK.renderDiff(elBig, big.join('\\n'), { lang: 'ts', hideImports: false, hideWhitespace: false });
const elapsed = Date.now() - t0;
if (elapsed > 500) throw new Error('1400-line shingle diff too slow: ' + elapsed + 'ms');

// 4. Raw git headers are skipped while deleted `-- ` SQL comment lines inside hunks are preserved.
const sqlDiff = [
  'diff --git a/schema.sql b/schema.sql',
  'index 80ab5a4..b996d11 100644',
  '--- a/schema.sql',
  '+++ b/schema.sql',
  '@@ -1,7 +1,4 @@',
  '--- schema v1',
  '--- owner: core',
  ' CREATE TABLE t (id int);',
  ' SELECT 1;',
  ' SELECT 2;',
  ' SELECT 3;',
  '-SELECT 2;'
].join('\\n');
const elSql = makeEl(800);
VK.renderDiff(elSql, sqlDiff, { lang: 'sql', hideImports: false, hideWhitespace: true });
if (elSql.innerHTML.includes('index 80ab5a4')) throw new Error('git header leaked into diff table');
if (!elSql.innerHTML.includes('<td class="vk-diff-ln">1</td><td class="vk-diff-ln"></td><td>-<span class="vk-syn-com">-- schema v1</span>')) {
  throw new Error('deleted SQL comment line 1 missing or wrong line number: ' + elSql.innerHTML);
}
if (!elSql.innerHTML.includes('<td class="vk-diff-ln">3</td><td class="vk-diff-ln">1</td>')) {
  throw new Error('CREATE TABLE oldLine/newLine wrong: ' + elSql.innerHTML);
}
if (!elSql.innerHTML.includes('<td class="vk-diff-ln">7</td><td class="vk-diff-ln"></td>')) {
  throw new Error('final deleted SELECT 2 oldLine wrong: ' + elSql.innerHTML);
}

// Multi-file git diff resets inHunk on second file's `diff ` header.
const multiDiff = [
  'diff --git a/a.ts b/a.ts',
  'index 111..222 100644',
  '--- a/a.ts',
  '+++ b/a.ts',
  '@@ -1 +1 @@',
  '-const a = 1;',
  '+const a = 2;',
  'diff --git a/b.ts b/b.ts',
  'index 333..444 100644',
  '--- a/b.ts',
  '+++ b/b.ts',
  '@@ -1 +1 @@',
  '-const b = 1;',
  '+const b = 2;'
].join('\\n');
const elMulti = makeEl(800);
VK.renderDiff(elMulti, multiDiff, { lang: 'ts', hideImports: false, hideWhitespace: true });
if (elMulti.innerHTML.includes('index 333..444')) throw new Error('second file git header leaked into diff table');

// 5. Moved 3-line block detection skips trivial braces/blank lines and marks substantive moves + split view.
const trivialPatch = [
  '@@ -1,8 +1,8 @@',
  '-}',
  '-',
  '-}',
  ' const keep = 1;',
  '+}',
  '+',
  '+}'
].join('\\n');
const elTriv = makeEl(800);
VK.renderDiff(elTriv, trivialPatch, { lang: 'ts', view: 'unified' });
if (elTriv.innerHTML.includes('vk-diff-moved')) throw new Error('trivial braces should not be marked moved');

const movedPatch = [
  '@@ -1,6 +1,6 @@',
  '-function helperA() {',
  '-  return compute(1, 2);',
  '-}',
  ' const middle = true;',
  '+function helperA() {',
  '+  return compute(1, 2);',
  '+}'
].join('\\n');
const elMoved = makeEl(800);
VK.renderDiff(elMoved, movedPatch, { lang: 'ts', view: 'unified' });
if (!elMoved.innerHTML.includes('vk-diff-moved')) throw new Error('expected moved block class');
const elSplit = makeEl(800);
VK.renderDiff(elSplit, movedPatch, { lang: 'ts', view: 'split' });
if (elSplit.dataset.vkRenderedView !== 'split' || !elSplit.innerHTML.includes('vk-diff-split-col')) {
  throw new Error('expected split view rendering');
}

console.log('DIFF_RUNTIME_OK ' + elapsed + 'ms');
"""
        )
        proc = subprocess.run(["node", "-e", script], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertIn("DIFF_RUNTIME_OK", proc.stdout)

    def test_playground_hostile_id_toggle_aria_and_compare_focus_stability(self) -> None:
        if subprocess.run(["node", "--version"], capture_output=True).returncode != 0:
            self.skipTest("node not available")
        core = (PLUGIN_DIR / "kit" / "runtime" / "core.js").read_text(encoding="utf-8")
        pg = (PLUGIN_DIR / "kit" / "runtime" / "playground.js").read_text(encoding="utf-8")
        script = (
            "globalThis.window = globalThis;\n"
            + """
globalThis.CustomEvent = function CustomEvent(type, init) { this.type = type; this.detail = init && init.detail; };
globalThis.document = { addEventListener() {}, body: { dataset: {} }, querySelectorAll() { return []; } };
"""
            + core + "\n" + pg
            + """
// Minimal DOM stub verifying no raw selector injection, accessible toggle button, and stable compare toolbar.
function makePlaygroundEl() {
  const listeners = [];
  let html = '';
  const stubEl = {
    get innerHTML() { return html; },
    set innerHTML(v) { html = v; },
    querySelector(sel) {
      if (sel.includes('q"x') || sel.includes('o"y')) throw new Error('raw hostile id in CSS selector: ' + sel);
      if (sel === '[data-vk-ctrl-idx="0"]') return { type: 'range', value: '10', addEventListener(e, fn) { listeners.push(fn); } };
      if (sel === '[data-vk-ctrl-idx="1"]') return { setAttribute() {}, addEventListener(e, fn) { listeners.push(fn); } };
      if (sel.startsWith('[data-vk-val-idx=') || sel.startsWith('[data-vk-out-idx=')) return { textContent: '', classList: { add() {}, remove() {} } };
      return null;
    },
    querySelectorAll() { return []; },
    dispatchEvent() {}
  };
  return stubEl;
}

const pgEl = makePlaygroundEl();
let lastChangeDetail = null;
pgEl.dispatchEvent = (ev) => { lastChangeDetail = ev.detail; };
VK.renderPlayground(pgEl, {
  controls: [
    { id: 'q"x', type: 'range', label: 'Rate', min: 1, max: 10, value: 5 },
    { id: 'flag', type: 'toggle', label: 'Enable jitter', value: true },
    { id: 'tier', type: 'select', label: 'Tier', options: [{ label: 'Pro', value: 'pro' }, { label: 'Free', value: 'free' }] }
  ],
  outputs: [{ id: 'o"y', label: 'Out', expr: 'flag ? 10 : 0' }]
});
if (!lastChangeDetail || lastChangeDetail.values.tier !== 'pro') {
  throw new Error('select without value did not default to first option: ' + JSON.stringify(lastChangeDetail));
}
if (!pgEl.innerHTML.includes('data-vk-ctrl-idx="0"')) throw new Error('missing numeric control index');
const toggleMatch = pgEl.innerHTML.match(/<button[^>]*aria-labelledby="([^"]+)"[^>]*aria-pressed="true"[^>]*>/);
if (!toggleMatch) throw new Error('toggle button missing aria-labelledby: ' + pgEl.innerHTML);
if (!pgEl.innerHTML.includes('id="' + toggleMatch[1] + '"')) throw new Error('aria-labelledby target missing');

// Verify compare builds toolbar once and does not rewrite outer el.innerHTML on mode switch.
let innerSets = 0;
let bodyUpdates = 0;
const modeBtns = [];
function makeBtn(modeVal) {
  const attrs = { 'data-vk-cmp-mode': modeVal, 'aria-pressed': String(modeVal === 'side-by-side') };
  const handlers = {};
  return {
    getAttribute(k) { return attrs[k]; },
    setAttribute(k, v) { attrs[k] = v; },
    addEventListener(ev, fn) { handlers[ev] = fn; },
    click() { if (handlers.click) handlers.click(); }
  };
}
const sideBtn = makeBtn('side-by-side');
const overlayBtn = makeBtn('overlay');
modeBtns.push(sideBtn, overlayBtn);
const bodyEl = { set innerHTML(v) { bodyUpdates++; this._h = v; }, get innerHTML() { return this._h || ''; } };
const sidesGroup = { hidden: true };
const cmpEl = {
  set innerHTML(v) { innerSets++; this._h = v; },
  get innerHTML() { return this._h || ''; },
  querySelector(sel) {
    if (sel === '.vk-compare-body') return bodyEl;
    if (sel === '[data-vk-cmp-sides]') return sidesGroup;
    return null;
  },
  querySelectorAll(sel) {
    if (sel === '[data-vk-cmp-mode]') return modeBtns;
    return [];
  }
};
VK.renderCompare(cmpEl, {
  beforeLabel: 'Old',
  afterLabel: 'New',
  rows: [{ label: 'Latency', before: 100, after: 50, unit: 'ms', higherIsBetter: false }]
});
if (innerSets !== 1) throw new Error('expected 1 initial innerHTML set, got ' + innerSets);
overlayBtn.click();
if (innerSets !== 1) throw new Error('compare rewrote outer toolbar on mode switch (destroys focus)');
if (bodyUpdates !== 2) throw new Error('expected 2 body updates, got ' + bodyUpdates);
if (sidesGroup.hidden !== false) throw new Error('expected sides group visible in overlay mode');
if (overlayBtn.getAttribute('aria-pressed') !== 'true') throw new Error('overlay button aria-pressed not updated');

console.log('PLAYGROUND_COMPARE_OK');
"""
        )
        proc = subprocess.run(["node", "-e", script], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertIn("PLAYGROUND_COMPARE_OK", proc.stdout)


if __name__ == "__main__":
    unittest.main()
