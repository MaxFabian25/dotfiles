#!/usr/bin/env python3
"""Verify Visual Kit HTML artifacts against static and optional browser quality gates.

Usage:
  check.py PAGE [PAGE ...] [--browser]
"""
from __future__ import annotations

import argparse
import json
import re
import secrets
import shutil
import subprocess
import sys
from html.parser import HTMLParser
from pathlib import Path

WIDTHS = (390, 728)
SCHEMES = ("light", "dark")
MIN_TEXT_PX = 12.0

CSS_EXTERNAL_URL_RE = re.compile(
    r"""@import\s+(?:url\s*\()?\s*["']?(?:https?:)?//|url\(\s*["']?(?:https?:)?//""",
    re.IGNORECASE,
)
EXT_SCHEME_RE = re.compile(r"""^\s*(?:https?:)?//""", re.IGNORECASE)
EXTERNAL_RESOURCE_ATTRS: dict[str, tuple[str, ...]] = {
    "link": ("href",),
    "script": ("src",),
    "img": ("src", "srcset"),
    "iframe": ("src",),
    "video": ("src", "poster"),
    "audio": ("src",),
    "source": ("src", "srcset"),
    "embed": ("src",),
    "object": ("data",),
    "use": ("href", "xlink:href"),
    "image": ("href", "xlink:href"),
}
ROOT_BLOCK_RE = re.compile(
    r"""(?:^|[}\s,])(?:html|body)(?:\s*,\s*(?:html|body))*\s*\{([^}]*)\}""",
    re.IGNORECASE | re.DOTALL,
)
CSS_COMMENT_RE = re.compile(r"/\*.*?\*/", re.DOTALL)
BG_DECL_RE = re.compile(r"""(?:^|;)\s*background(?:-color)?\s*:\s*([^;]+)""", re.IGNORECASE)
VH_OR_FULL_HEIGHT_RE = re.compile(
    r"""(?:^|;)\s*(?:min-|max-)?height\s*:\s*(?:100%|\d+(?:\.\d+)?(?:d|s|l)?vh)\b""",
    re.IGNORECASE,
)

BROWSER_PROBE = r"""
(() => {
  const scroll = document.documentElement.scrollWidth;
  const viewport = document.documentElement.clientWidth;

  function detectFontLoaded(family) {
    const mc = document.createElement('canvas').getContext('2d');
    if (!mc) return null;
    const sample = 'mmmmmmmmmmlli0123456789@#%&WMQ';
    mc.font = '72px monospace';
    const baseMono = mc.measureText(sample).width;
    mc.font = '72px sans-serif';
    const baseSans = mc.measureText(sample).width;
    mc.font = '72px "' + family + '", monospace';
    const testMono = mc.measureText(sample).width;
    mc.font = '72px "' + family + '", sans-serif';
    const testSans = mc.measureText(sample).width;
    return Math.abs(testMono - baseMono) > 0.5 || Math.abs(testSans - baseSans) > 0.5;
  }
  const geist = detectFontLoaded('Geist');

  const isDark = (() => {
    const explicit = document.documentElement.dataset.colorScheme;
    if (explicit === 'dark') return true;
    if (explicit === 'light') return false;
    return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  })();
  const ground = isDark ? [10, 10, 10] : [252, 252, 252];

  const cvs = document.createElement('canvas');
  cvs.width = 1;
  cvs.height = 1;
  const ctx = cvs.getContext('2d', { willReadFrequently: true });

  function parseColor(str) {
    if (!str || str === 'transparent' || str === 'none' || str === 'rgba(0, 0, 0, 0)') {
      return [0, 0, 0, 0];
    }
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = 'rgba(0,0,0,0)';
    ctx.fillStyle = str;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2], d[3] / 255];
  }

  function blendOver(top, bottom) {
    const a = Math.max(0, Math.min(1, top[3]));
    return [
      top[0] * a + bottom[0] * (1 - a),
      top[1] * a + bottom[1] * (1 - a),
      top[2] * a + bottom[2] * (1 - a),
    ];
  }

  function srgbLin(c) {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  }

  function luminance(rgb) {
    return 0.2126 * srgbLin(rgb[0]) + 0.7152 * srgbLin(rgb[1]) + 0.0722 * srgbLin(rgb[2]);
  }

  function contrastRatio(fg, bg) {
    const l1 = luminance(fg);
    const l2 = luminance(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }

  function resolveBgAndOpacity(el) {
    const chain = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      chain.push(cur);
      cur = cur.parentElement;
    }
    chain.reverse();
    let bg = ground.slice();
    let effOpacity = 1;
    for (const node of chain) {
      const ncs = getComputedStyle(node);
      const op = parseFloat(ncs.opacity);
      const nodeOp = isFinite(op) ? Math.max(0, Math.min(1, op)) : 1;
      const layer = parseColor(ncs.backgroundColor);
      if (layer[3] > 0) {
        bg = blendOver([layer[0], layer[1], layer[2], layer[3] * nodeOp], bg);
      }
      effOpacity *= nodeOp;
    }
    return { bg, effOpacity };
  }

  const runs = [];
  const contrastFailures = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = walker.nextNode())) {
    const t = n.textContent.trim();
    const el = n.parentElement;
    if (!t || !el || el.closest('script,style,noscript,title,[hidden]')) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity === 0) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1) continue;
    let px = parseFloat(cs.fontSize);
    if (el instanceof SVGElement && el.getScreenCTM) {
      const m = el.getScreenCTM();
      if (m) px *= Math.hypot(m.a, m.b);
    }
    runs.push([Math.round(px * 10) / 10, t.slice(0, 40)]);

    if (!el.closest(':disabled, [aria-disabled="true"]')) {
      const fgCss = (el instanceof SVGElement && cs.fill && cs.fill !== 'none') ? cs.fill : cs.color;
      const fgRaw = parseColor(fgCss);
      const { bg, effOpacity } = resolveBgAndOpacity(el);
      const fg = blendOver([fgRaw[0], fgRaw[1], fgRaw[2], fgRaw[3] * effOpacity], bg);
      const ratio = contrastRatio(fg, bg);
      const weight = parseInt(cs.fontWeight, 10) || (cs.fontWeight === 'bold' ? 700 : 400);
      const isLarge = px >= 24 || (px >= 18.66 && weight >= 700);
      const minRatio = isLarge ? 3.0 : 4.5;
      if (ratio < minRatio - 0.01) {
        contrastFailures.push({
          ratio: Math.round(ratio * 100) / 100,
          minRatio,
          px: Math.round(px * 10) / 10,
          text: t.slice(0, 40),
        });
      }
    }
  }
  runs.sort((a, b) => a[0] - b[0]);
  contrastFailures.sort((a, b) => a.ratio - b.ratio);

  const widgetAttrs = [
    'data-vk-graph',
    'data-vk-sequence',
    'data-vk-fsm',
    'data-vk-chart',
    'data-vk-diff',
    'data-vk-playground',
    'data-vk-compare',
    'data-vk-stepper',
    'data-vk-workbench',
  ];
  const unhydrated = [];
  for (const attr of widgetAttrs) {
    document.querySelectorAll('[' + attr + ']').forEach((node) => {
      if (node.closest('[hidden]')) return;
      const val = node.getAttribute(attr) || '';
      const label = attr + (val ? '=' + val.slice(0, 40) : '');
      if (attr === 'data-vk-workbench') {
        if (node.dataset.vkWbReady !== 'true') unhydrated.push(label);
        return;
      }
      if (attr === 'data-vk-stepper') {
        if (!node.querySelector('.vk-tab-indicator')) unhydrated.push(label);
        return;
      }
      const nonScriptChildren = Array.from(node.children).filter((c) => c.tagName !== 'SCRIPT');
      if (nonScriptChildren.length === 0) {
        unhydrated.push(label);
      }
    });
  }

  return JSON.stringify({
    scroll,
    viewport,
    geist,
    scheme: isDark ? 'dark' : 'light',
    minPx: runs.length ? runs[0][0] : null,
    small: runs.filter(x => x[0] < 11.95),
    contrastFailures,
    unhydrated,
  });
})()
"""


class _TagAuditor(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.inaccessible_clicks: list[tuple[int, str]] = []
        self.unlabeled_svgs: list[int] = []
        self.external_resources: list[tuple[int, str, str]] = []
        self.inline_styles: list[tuple[int, str]] = []
        self.body_mode: str = "t3"
        self.in_style = False
        self.styles: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        t = tag.lower()
        line = self.getpos()[0]
        if t == "body":
            self.body_mode = attr_map.get("data-mode", "t3") or "t3"
        elif t == "style":
            self.in_style = True
        elif t in ("div", "span") and "onclick" in attr_map:
            if attr_map.get("role") not in ("button", "tab") or "tabindex" not in attr_map:
                self.inaccessible_clicks.append((line, t))
        elif t == "svg":
            aria_hidden = attr_map.get("aria-hidden", "").lower() == "true"
            has_img_label = attr_map.get("role") == "img" and bool(attr_map.get("aria-label", "").strip())
            if not aria_hidden and not has_img_label:
                self.unlabeled_svgs.append(line)

        if "style" in attr_map and attr_map["style"]:
            self.inline_styles.append((line, attr_map["style"]))

        for attr_name in EXTERNAL_RESOURCE_ATTRS.get(t, ()):
            raw_val = attr_map.get(attr_name, "").strip()
            if not raw_val:
                continue
            if attr_name == "srcset":
                for candidate in raw_val.split(","):
                    url_part = candidate.strip().split()[0] if candidate.strip() else ""
                    if url_part and EXT_SCHEME_RE.match(url_part):
                        self.external_resources.append((line, t, attr_name))
                        break
            elif EXT_SCHEME_RE.match(raw_val):
                self.external_resources.append((line, t, attr_name))

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() == "style":
            self.in_style = False

    def handle_data(self, data: str) -> None:
        if self.in_style:
            self.styles.append(data)


def check_static(html_text: str) -> list[str]:
    issues: list[str] = []
    auditor = _TagAuditor()
    auditor.feed(html_text)
    css_text = "\n".join(auditor.styles)

    if "'Geist'" not in css_text and '"Geist"' not in css_text:
        issues.append("missing explicit Geist font declaration in <style>")

    stripped_css = CSS_COMMENT_RE.sub("", css_text)
    for line, tag, attr in auditor.external_resources:
        issues.append(f"line {line}: <{tag} {attr}=...> loads an external resource; HTML must be self-contained")
    if CSS_EXTERNAL_URL_RE.search(stripped_css):
        issues.append("CSS uses external @import or url(...) resource; HTML must be self-contained")
    for line, style_val in auditor.inline_styles:
        if CSS_EXTERNAL_URL_RE.search(CSS_COMMENT_RE.sub("", style_val)):
            issues.append(f"line {line}: inline style loads an external url(...) resource; HTML must be self-contained")

    for block_match in ROOT_BLOCK_RE.finditer(stripped_css):
        body = block_match.group(1)
        if VH_OR_FULL_HEIGHT_RE.search(body):
            issues.append("html or body rule uses vh or height:100%, which breaks T3 html_render")
        if auditor.body_mode == "t3":
            for bg_match in BG_DECL_RE.finditer(body):
                val = bg_match.group(1).strip().lower()
                if val not in ("transparent", "none", "inherit"):
                    issues.append("t3-mode body sets an opaque background instead of transparent")

    for line, tag in auditor.inaccessible_clicks:
        issues.append(f"line {line}: <{tag} onclick=...> is not keyboard accessible; use <button> or <details>")

    for line in auditor.unlabeled_svgs:
        issues.append(f"line {line}: <svg> needs role=\"img\" and aria-label, or aria-hidden=\"true\"")

    return issues


def _parse_agent_browser_errors(output: str) -> list[str]:
    found: list[str] = []
    for raw in output.splitlines():
        line = raw.strip()
        if not line:
            continue
        low = line.lower()
        if low in ("no page errors", "no errors", "no console messages", "none", "[]"):
            continue
        found.append(line)
    return found


def _parse_agent_browser_console_errors(output: str) -> list[str]:
    found: list[str] = []
    for raw in output.splitlines():
        line = raw.strip()
        if not line:
            continue
        if re.match(r"^\[error\]|\berror:", line, re.IGNORECASE):
            found.append(line)
    return found


def check_browser(path: Path) -> list[str]:
    if shutil.which("agent-browser") is None:
        return ["agent-browser not on PATH; cannot run --browser check"]
    session = f"vk-check-{secrets.token_hex(3)}"
    url = path.resolve().as_uri()
    issues: list[str] = []

    def run(*args: str, stdin: str | None = None) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["agent-browser", "--session", session, *args],
            input=stdin,
            capture_output=True,
            text=True,
            timeout=90,
        )

    try:
        opened = run("open", url)
        if opened.returncode != 0:
            return [f"agent-browser failed to open {path}: {(opened.stdout + opened.stderr).strip()}"]
        for scheme in SCHEMES:
            media_res = run("set", "media", scheme)
            if media_res.returncode != 0:
                issues.append(
                    f"{scheme}: agent-browser failed to set color scheme: {(media_res.stdout + media_res.stderr).strip()}"
                )
            for width in WIDTHS:
                tag = f"{scheme}/{width}px"
                run("errors", "--clear")
                run("console", "--clear")
                run("set", "viewport", str(width), "900")
                run("reload")
                run("wait", "600")
                res = run("eval", "--stdin", stdin=BROWSER_PROBE)
                lines = [ln for ln in res.stdout.splitlines() if ln.strip()]
                if not lines:
                    issues.append(f"{tag}: browser probe returned empty output")
                    continue
                data = json.loads(json.loads(lines[-1]))
                if data.get("scheme") != scheme:
                    issues.append(f"{tag}: expected {scheme} color scheme, got {data.get('scheme')}")
                if data["scroll"] > data["viewport"]:
                    issues.append(
                        f"{tag}: horizontal overflow (scrollWidth {data['scroll']} > viewport {data['viewport']})"
                    )
                if data["geist"] is False:
                    issues.append(f"{tag}: Geist font did not resolve on canvas metric check")
                if data["small"]:
                    sample = ", ".join(f"{px}px '{txt}'" for px, txt in data["small"][:4])
                    issues.append(f"{tag}: {len(data['small'])} text run(s) under {MIN_TEXT_PX:g}px ({sample})")
                if data.get("contrastFailures"):
                    fails = data["contrastFailures"]
                    sample = ", ".join(
                        f"{item['ratio']}:1 < {item['minRatio']}:1 '{item['text']}'" for item in fails[:4]
                    )
                    issues.append(f"{tag}: {len(fails)} WCAG contrast failure(s) ({sample})")
                if data.get("unhydrated"):
                    unh = data["unhydrated"]
                    issues.append(f"{tag}: {len(unh)} unhydrated widget container(s) ({', '.join(unh[:4])})")

                err_res = run("errors")
                if err_res.returncode == 0:
                    page_errs = _parse_agent_browser_errors(err_res.stdout)
                    if page_errs:
                        issues.append(f"{tag}: uncaught page error(s): {'; '.join(page_errs[:3])}")
                con_res = run("console")
                if con_res.returncode == 0:
                    con_errs = _parse_agent_browser_console_errors(con_res.stdout)
                    if con_errs:
                        issues.append(f"{tag}: JS console error(s): {'; '.join(con_errs[:3])}")
    finally:
        run("close")
    return issues


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Check Visual Kit HTML artifacts.")
    parser.add_argument("pages", nargs="+", type=Path, help="HTML file(s) to check.")
    parser.add_argument(
        "--browser",
        action="store_true",
        help="Also verify overflow, font, SVG text, WCAG contrast, hydration, and JS errors via agent-browser.",
    )
    args = parser.parse_args(argv)

    failed = False
    for page in args.pages:
        if not page.is_file():
            print(f"FAIL {page}: file not found", file=sys.stderr)
            failed = True
            continue
        issues = check_static(page.read_text(encoding="utf-8"))
        if args.browser and not issues:
            issues.extend(check_browser(page))
        if issues:
            failed = True
            print(f"FAIL {page}:")
            for item in issues:
                print(f"  - {item}")
        else:
            print(f"PASS {page}")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
