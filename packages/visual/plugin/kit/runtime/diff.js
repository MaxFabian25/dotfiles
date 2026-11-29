/* Visual Kit v2 PR Workbench & diff renderer:
 * - Zero-dependency syntax highlighting (HTML-escaped first)
 * - Unified & Split (side-by-side) views with <600px automatic fallback
 * - Line-anchored inline reviewer comments
 * - Import folding, whitespace-only collapse, and moved-block detection
 * - PR Workbench controller ([data-vk-workbench]) with filters, search,
 *   global toggles, sessionStorage-backed review progress, and j/k navigation. */
window.VK = window.VK || {};

(function initDiffRenderer() {
  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function escAttr(s) {
    return esc(s).replace(/"/g, "&quot;");
  }

  function normWs(s) {
    return s.replace(/\s+/g, " ").trim();
  }

  function isImportLine(line) {
    var s = line.replace(/^[+ -]/, "").trim();
    return (
      s.startsWith("import ") ||
      s.startsWith("import{") ||
      s.startsWith("} from ") ||
      /^from\s+[A-Za-z0-9_.]+\s+import\b/.test(s) ||
      /^use\s+[A-Za-z0-9_:]+/.test(s)
    );
  }

  function isWsOnly(delLine, addLine) {
    return delLine.slice(1).replace(/\s/g, "") === addLine.slice(1).replace(/\s/g, "");
  }

  /* ---------- LANGUAGE DETECTION & ZERO-DEP SYNTAX HIGHLIGHTER ---------- */
  var EXT_TO_LANG = {
    ts: "ts", mts: "ts", cts: "ts", tsx: "tsx",
    js: "js", mjs: "js", cjs: "js", jsx: "jsx",
    py: "py", pyi: "py",
    rs: "rs",
    go: "go",
    css: "css", scss: "css", less: "css",
    html: "html", htm: "html", xml: "html", svg: "html",
    json: "json", jsonc: "json",
    toml: "toml",
    sql: "sql",
    sh: "sh", bash: "bash", zsh: "sh"
  };

  function normalizeLang(raw) {
    if (!raw) return "";
    var s = String(raw).trim().toLowerCase();
    if (s.indexOf(".") !== -1) {
      var ext = s.slice(s.lastIndexOf(".") + 1);
      if (EXT_TO_LANG[ext]) return EXT_TO_LANG[ext];
    }
    if (s === "typescript") return "ts";
    if (s === "javascript") return "js";
    if (s === "python") return "py";
    if (s === "rust") return "rs";
    if (s === "golang") return "go";
    if (s === "shell") return "sh";
    return EXT_TO_LANG[s] || s;
  }

  function detectLang(el, opts) {
    if (opts && opts.lang) return normalizeLang(opts.lang);
    if (el) {
      var attrLang = el.getAttribute("data-lang");
      if (attrLang) return normalizeLang(attrLang);
      var key = el.getAttribute("data-vk-diff");
      if (key && key.indexOf(".") !== -1) return normalizeLang(key);
      var card = el.closest ? el.closest("details.vk-card") : null;
      if (card) {
        var cardLang = card.getAttribute("data-lang") || card.getAttribute("data-file");
        if (cardLang) return normalizeLang(cardLang);
        var titleEl = card.querySelector(".vk-card-title");
        if (titleEl && titleEl.textContent) {
          var m = titleEl.textContent.trim().match(/\.([A-Za-z0-9]+)\b/);
          if (m) return normalizeLang(m[1]);
        }
      }
    }
    return "";
  }

  function makeWordSet(words) {
    var set = Object.create(null);
    words.split(" ").forEach(function (w) { if (w) set[w] = true; });
    return set;
  }

  var LANG_SPECS = {
    js: {
      kw: makeWordSet("as async await break case catch class const continue debugger default delete do else enum export extends false finally for from function if implements import in instanceof interface let new null of package private protected public return static super switch this throw true try typeof undefined var void while with yield"),
      types: makeWordSet("Array Boolean Date Error Function Map Number Object Promise Record RegExp Set String Symbol Uint8Array Readonly Partial Pick Omit Awaited any boolean never number object string symbol unknown void"),
      comment: "slash"
    },
    py: {
      kw: makeWordSet("False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case"),
      types: makeWordSet("int float str bytes bool list dict set tuple object type Any Optional Union Callable Sequence Mapping Iterable Path"),
      comment: "hash"
    },
    rs: {
      kw: makeWordSet("as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while"),
      types: makeWordSet("bool char str i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 String Vec Option Result Box Arc Rc HashMap HashSet BTreeMap Path PathBuf"),
      comment: "slash"
    },
    go: {
      kw: makeWordSet("break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var true false nil iota"),
      types: makeWordSet("any bool byte comparable complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr"),
      comment: "slash"
    },
    sql: {
      kw: makeWordSet("SELECT FROM WHERE JOIN LEFT RIGHT INNER OUTER FULL CROSS ON AS AND OR NOT IN IS NULL TRUE FALSE ORDER BY GROUP HAVING LIMIT OFFSET INSERT INTO VALUES UPDATE SET DELETE CREATE ALTER DROP TABLE INDEX VIEW TRIGGER PRIMARY KEY FOREIGN REFERENCES CONSTRAINT DEFAULT UNIQUE CHECK DISTINCT UNION ALL CASE WHEN THEN ELSE END EXISTS BETWEEN LIKE ILIKE WITH RECURSIVE RETURNING"),
      types: makeWordSet("INT INTEGER BIGINT SMALLINT TINYINT FLOAT DOUBLE REAL DECIMAL NUMERIC VARCHAR CHAR TEXT BOOLEAN BOOL DATE TIME TIMESTAMP TIMESTAMPTZ JSON JSONB UUID BYTEA BLOB SERIAL"),
      comment: "sql",
      caseInsensitive: true
    },
    sh: {
      kw: makeWordSet("if then else elif fi case esac for select while until do done in function time coproc local export readonly declare typeset unset shift return exit break continue set trap eval exec source true false"),
      types: makeWordSet("echo printf cd pwd ls cat grep rg sed awk jq curl git gh python3 node npm bun cargo go"),
      comment: "hash"
    }
  };
  LANG_SPECS.ts = LANG_SPECS.js;
  LANG_SPECS.tsx = LANG_SPECS.js;
  LANG_SPECS.jsx = LANG_SPECS.js;
  LANG_SPECS.bash = LANG_SPECS.sh;

  function span(cls, text) {
    return '<span class="' + cls + '">' + text + "</span>";
  }

  function highlightCss(safe) {
    var re = /(\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(@[a-zA-Z-]+)|(--[a-zA-Z0-9_-]+)|(#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%|ms|s|deg|ch|fr)?\b)|([a-zA-Z-]+)(?=\s*:)|(&(?:amp|lt|gt|quot|#39);)/g;
    return safe.replace(re, function (m, com, str, atRule, customVar, num, prop, ent) {
      if (ent) return ent;
      if (com) return span("vk-syn-com", com);
      if (str) return span("vk-syn-str", str);
      if (atRule) return span("vk-syn-kw", atRule);
      if (customVar) return span("vk-syn-type", customVar);
      if (num) return span("vk-syn-num", num);
      if (prop) return span("vk-syn-kw", prop);
      return m;
    });
  }

  function highlightHtml(safe) {
    var re = /(&lt;!--[\s\S]*?--&gt;)|(&lt;\/?[A-Za-z][A-Za-z0-9:-]*)|(\/?&gt;)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\b[a-zA-Z_:][a-zA-Z0-9_.:-]*(?==))|(&(?:amp|lt|gt|quot|#39);)/g;
    return safe.replace(re, function (m, com, openTag, closeTag, str, attr, ent) {
      if (ent) return ent;
      if (com) return span("vk-syn-com", com);
      if (openTag) return span("vk-syn-kw", openTag);
      if (closeTag) return span("vk-syn-kw", closeTag);
      if (str) return span("vk-syn-str", str);
      if (attr) return span("vk-syn-type", attr);
      return m;
    });
  }

  function highlightJson(safe) {
    var re = /(\/\/[^\n]*)|("(?:\\.|[^"\\])*")(\s*:)?|(\b(?:true|false|null)\b)|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|(&(?:amp|lt|gt|quot|#39);)/g;
    return safe.replace(re, function (m, com, str, colon, kw, num, ent) {
      if (ent) return ent;
      if (com) return span("vk-syn-com", com);
      if (str) return colon ? span("vk-syn-type", str) + colon : span("vk-syn-str", str);
      if (kw) return span("vk-syn-kw", kw);
      if (num) return span("vk-syn-num", num);
      return m;
    });
  }

  function highlightToml(safe) {
    var re = /(#[^\n]*)|("(?:\\.|[^"\\])*"|'[^'\n]*')|(\[{1,2}[^\]]+\]{1,2})|(\b(?:true|false)\b)|(\b\d+(?:[_.-]\d+)*(?:T\d{2}:\d{2}:\d{2}Z?)?\b)|(\b[A-Za-z0-9_-]+(?=\s*=))|(&(?:amp|lt|gt|quot|#39);)/g;
    return safe.replace(re, function (m, com, str, section, kw, num, key, ent) {
      if (ent) return ent;
      if (com) return span("vk-syn-com", com);
      if (str) return span("vk-syn-str", str);
      if (section) return span("vk-syn-kw", section);
      if (kw) return span("vk-syn-kw", kw);
      if (num) return span("vk-syn-num", num);
      if (key) return span("vk-syn-type", key);
      return m;
    });
  }

  function highlightCode(code, lang) {
    /* Always escape HTML FIRST so raw tags can never survive into output. */
    var safe = esc(code);
    var norm = normalizeLang(lang);
    if (!norm) return safe;
    if (norm === "css") return highlightCss(safe);
    if (norm === "html") return highlightHtml(safe);
    if (norm === "json") return highlightJson(safe);
    if (norm === "toml") return highlightToml(safe);

    var spec = LANG_SPECS[norm];
    if (!spec) return safe;

    var comSrc = spec.comment === "hash"
      ? "#[^\\n]*"
      : spec.comment === "sql"
        ? "--[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/"
        : "\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/";
    var strSrc = norm === "rs"
      ? '"(?:\\\\.|[^"\\\\])*"'
      : norm === "sh" || norm === "bash"
        ? '"(?:\\\\.|[^"\\\\])*"|\'[^\'\\n]*\''
        : '"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'|`(?:\\\\.|[^`\\\\])*`';

    var re = new RegExp(
      "(&(?:amp|lt|gt|quot|#39);)" +
      "|(" + comSrc + ")" +
      "|(" + strSrc + ")" +
      "|(\\b0[xXoObB][0-9a-fA-F_]+\\b|\\b\\d+(?:_\\d+)*(?:\\.\\d+(?:_\\d+)*)?(?:[eE][+-]?\\d+)?\\b)" +
      "|(\\b[A-Za-z_][A-Za-z0-9_]*\\b)",
      "g"
    );

    return safe.replace(re, function (m, ent, com, str, num, ident) {
      if (ent) return ent;
      if (com) return span("vk-syn-com", com);
      if (str) return span("vk-syn-str", str);
      if (num) return span("vk-syn-num", num);
      if (ident) {
        var lookup = spec.caseInsensitive ? ident.toUpperCase() : ident;
        if (spec.kw[lookup]) return span("vk-syn-kw", ident);
        if (spec.types[lookup]) return span("vk-syn-type", ident);
        if (!spec.caseInsensitive && /^[A-Z][A-Za-z0-9_]*$/.test(ident) && /[a-z]/.test(ident)) {
          return span("vk-syn-type", ident);
        }
      }
      return m;
    });
  }

  /* ---------- MOVED-BLOCK DETECTION (O(N) 3-line shingle index) ---------- */
  function isTrivialCode(s) {
    return !/[A-Za-z0-9]/.test(s);
  }

  function hasSubstantiveShingle(arr, idx) {
    var count = 0;
    if (!isTrivialCode(arr[idx])) count++;
    if (!isTrivialCode(arr[idx + 1])) count++;
    if (!isTrivialCode(arr[idx + 2])) count++;
    return count >= 2;
  }

  function detectMoves(dels, adds) {
    var TH = 3;
    var md = Object.create(null);
    var ma = Object.create(null);
    if (dels.length < TH || adds.length < TH || dels.length + adds.length > 1500) {
      return { movedDels: md, movedAdds: ma };
    }
    var delNorm = dels.map(function (d) { return normWs(d.code); });
    var addNorm = adds.map(function (a) { return normWs(a.code); });

    /* Index consecutive 3-line substantive add shingles for O(1) lookup */
    var addIndex = Object.create(null);
    for (var ai = 0; ai <= adds.length - TH; ai++) {
      if (!adds[ai + 1].consecutive || !adds[ai + 2].consecutive) continue;
      if (!hasSubstantiveShingle(addNorm, ai)) continue;
      var k3 = addNorm[ai] + "\u0000" + addNorm[ai + 1] + "\u0000" + addNorm[ai + 2];
      if (!addIndex[k3]) addIndex[k3] = [];
      if (addIndex[k3].length < 8) addIndex[k3].push(ai);
    }

    for (var di = 0; di <= dels.length - TH; di++) {
      if (md[di] || !dels[di + 1].consecutive || !dels[di + 2].consecutive) continue;
      if (!hasSubstantiveShingle(delNorm, di)) continue;
      var dk3 = delNorm[di] + "\u0000" + delNorm[di + 1] + "\u0000" + delNorm[di + 2];
      var candidates = addIndex[dk3];
      if (!candidates) continue;

      for (var ci = 0; ci < candidates.length; ci++) {
        var aStart = candidates[ci];
        if (ma[aStart] || ma[aStart + 1] || ma[aStart + 2]) continue;
        var len = TH;
        while (
          di + len < dels.length &&
          aStart + len < adds.length &&
          dels[di + len].consecutive &&
          adds[aStart + len].consecutive &&
          !md[di + len] &&
          !ma[aStart + len] &&
          delNorm[di + len] === addNorm[aStart + len]
        ) {
          len++;
        }
        for (var k = 0; k < len; k++) {
          md[di + k] = true;
          ma[aStart + k] = true;
        }
        di += len - 1;
        break;
      }
    }
    return { movedDels: md, movedAdds: ma };
  }

  /* ---------- COMMENTS & WIDTH HELPERS ---------- */
  function readGlobalComments() {
    var el = document.getElementById("vk-comments-json");
    if (!el) return {};
    try {
      return JSON.parse(el.textContent || "{}") || {};
    } catch (e) {
      console.error("Visual Kit: failed to parse vk-comments-json", e);
      return {};
    }
  }

  function resolveComments(el, opts, globalComments) {
    if (opts && Array.isArray(opts.comments)) return opts.comments;
    if (el) {
      var attr = el.getAttribute("data-comments");
      if (attr) {
        var trimmed = attr.trim();
        if (trimmed.charAt(0) === "[") {
          try { return JSON.parse(trimmed); } catch (e) { console.error("VK: invalid data-comments", e); }
        } else {
          var ref = document.getElementById(trimmed);
          if (ref) {
            try { return JSON.parse(ref.textContent || "[]"); } catch (e) { console.error("VK: invalid comments ref", e); }
          }
        }
      }
      var key = el.getAttribute("data-vk-diff");
      if (key && globalComments && Array.isArray(globalComments[key])) {
        return globalComments[key];
      }
    }
    return [];
  }

  function indexComments(list) {
    var byOld = Object.create(null);
    var byNew = Object.create(null);
    (list || []).forEach(function (c) {
      if (!c || c.line == null) return;
      var ln = Number(c.line);
      if (!isFinite(ln)) return;
      var bucket = c.side === "old" ? byOld : byNew;
      if (!bucket[ln]) bucket[ln] = [];
      bucket[ln].push(c);
    });
    return { byOld: byOld, byNew: byNew };
  }

  function renderCommentRows(comments, colSpan) {
    if (!comments || !comments.length) return "";
    return comments.map(function (c) {
      var author = c.author ? "<strong>" + esc(c.author) + ":</strong> " : "";
      return '<tr class="vk-diff-comment"><td colspan="' + colSpan + '">' + author + esc(c.text || "") + "</td></tr>";
    }).join("");
  }

  function measureWidth(el) {
    var w = 0;
    if (el && el.getBoundingClientRect) w = el.getBoundingClientRect().width;
    if (!w && el && el.clientWidth) w = el.clientWidth;
    if (!w && el && el.closest) {
      var root = el.closest(".vk-card, [data-vk-workbench], .vk-root");
      if (root) {
        w = (root.getBoundingClientRect && root.getBoundingClientRect().width) || root.clientWidth || 0;
      }
    }
    if (!w && typeof window !== "undefined") w = window.innerWidth || 0;
    return w;
  }

  /* ---------- DIFF PARSING & RENDERING ---------- */
  function renderDiff(target, diffInput, opts) {
    var el = typeof target === "string"
      ? (document.getElementById(target) || document.querySelector(target))
      : target;
    if (!el) return;
    opts = opts || {};

    var hideImports = opts.hideImports !== undefined ? Boolean(opts.hideImports) : !opts.showImports;
    var hideWhitespace = opts.hideWhitespace !== undefined ? Boolean(opts.hideWhitespace) : !opts.showWhitespace;
    var requestedView = opts.view || el.getAttribute("data-view") || "unified";
    var useSplit = requestedView === "split" && measureWidth(el) >= 600;
    var lang = detectLang(el, opts);
    var globalComments = opts._globalComments || readGlobalComments();
    var commentIdx = indexComments(resolveComments(el, opts, globalComments));

    var raw = Array.isArray(diffInput) ? diffInput : String(diffInput || "").split("\n");
    if (!raw.length || (raw.length === 1 && !raw[0])) {
      el.innerHTML = '<div style="padding:10px 12px;color:var(--vk-fg-muted);font-size:12px;">No diff data</div>';
      return;
    }

    var hasHunkHeader = raw.some(function (l) { return l.startsWith("@@"); });

    /* Collapse pure whitespace-only del/add pairs BEFORE parsing while preserving exact line counts */
    var collapsed = [];
    if (hideWhitespace) {
      var inHunkWs = !hasHunkHeader;
      for (var i = 0; i < raw.length; i++) {
        if (raw[i].startsWith("diff ")) {
          inHunkWs = false;
          continue;
        }
        if (raw[i].startsWith("@@")) {
          inHunkWs = true;
          collapsed.push(raw[i]);
          continue;
        }
        if (!inHunkWs) continue;
        if (raw[i].startsWith("-")) {
          var dr = [raw[i]];
          var j = i + 1;
          while (j < raw.length && raw[j].startsWith("-")) { dr.push(raw[j]); j++; }
          var ar = [];
          var k = j;
          while (k < raw.length && raw[k].startsWith("+")) { ar.push(raw[k]); k++; }
          if (dr.length === ar.length && dr.length > 0 && dr.every(function (d, idx) { return isWsOnly(d, ar[idx]); })) {
            ar.forEach(function (a) { collapsed.push(" " + a.slice(1)); });
            i = k - 1;
            continue;
          }
        }
        collapsed.push(raw[i]);
      }
    } else {
      collapsed = raw;
    }

    /* Parse EVERY hunk line strictly by leading sigil so git headers are skipped and deleted `-- ` lines survive */
    var dels = [];
    var adds = [];
    var parsed = [];
    var inHunk = !hasHunkHeader;
    var oL = hasHunkHeader ? 0 : 1;
    var nL = hasHunkHeader ? 0 : 1;
    var prevD = false;
    var prevA = false;

    collapsed.forEach(function (line) {
      if (line.startsWith("diff ")) {
        inHunk = false;
        prevD = false;
        prevA = false;
        return;
      }
      if (line.startsWith("@@")) {
        inHunk = true;
        var m = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)/);
        if (m) { oL = parseInt(m[1], 10); nL = parseInt(m[2], 10); }
        parsed.push({ type: "hunk", text: line });
        prevD = false;
        prevA = false;
        return;
      }
      if (!inHunk) return;
      if (line.startsWith("\\ No newline")) return;
      if (line.startsWith("+")) {
        var isImpA = isImportLine(line);
        var ae = { type: "add", code: line.slice(1), newLine: nL, consecutive: prevA, idx: adds.length, isImport: isImpA };
        adds.push(ae);
        parsed.push(ae);
        nL++;
        prevA = true;
        prevD = false;
      } else if (line.startsWith("-")) {
        var isImpD = isImportLine(line);
        var de = { type: "del", code: line.slice(1), oldLine: oL, consecutive: prevD, idx: dels.length, isImport: isImpD };
        dels.push(de);
        parsed.push(de);
        oL++;
        prevD = true;
        prevA = false;
      } else {
        var isImpC = isImportLine(line);
        parsed.push({ type: "ctx", code: line.startsWith(" ") ? line.slice(1) : line, oldLine: oL, newLine: nL, isImport: isImpC });
        oL++;
        nL++;
        prevD = false;
        prevA = false;
      }
    });

    if (!parsed.length) {
      el.innerHTML = '<div style="padding:10px 12px;color:var(--vk-fg-muted);font-size:12px;">No diff hunks</div>';
      return;
    }

    /* Filter imports ONLY after exact line numbers are assigned, preserving commented lines & folding runs */
    var visible = [];
    if (hideImports) {
      var hiddenRun = 0;
      var flushHidden = function () {
        if (hiddenRun > 0) {
          visible.push({ type: "folded", count: hiddenRun });
          hiddenRun = 0;
        }
      };
      parsed.forEach(function (item) {
        var hasComment = (item.oldLine != null && commentIdx.byOld[item.oldLine]) ||
                         (item.newLine != null && commentIdx.byNew[item.newLine]);
        if (item.isImport && !hasComment) {
          hiddenRun++;
          return;
        }
        flushHidden();
        visible.push(item);
      });
      flushHidden();
    } else {
      visible = parsed;
    }

    var mv = detectMoves(dels, adds);
    var rows = [];

    if (useSplit) {
      for (var pIdx = 0; pIdx < visible.length; pIdx++) {
        var item = visible[pIdx];
        if (item.type === "hunk") {
          rows.push('<tr class="vk-diff-hunk"><td colspan="4">' + esc(item.text) + "</td></tr>");
          continue;
        }
        if (item.type === "folded") {
          rows.push('<tr class="vk-diff-hunk"><td colspan="4">\u2026 ' + item.count + " import line" + (item.count === 1 ? "" : "s") + " hidden</td></tr>");
          continue;
        }
        if (item.type === "ctx") {
          var hiCtx = highlightCode(item.code, lang);
          rows.push(
            '<tr><td class="vk-diff-ln">' + item.oldLine + '</td><td class="vk-diff-split-col"> ' + hiCtx +
            '</td><td class="vk-diff-ln">' + item.newLine + '</td><td class="vk-diff-split-col"> ' + hiCtx + "</td></tr>"
          );
          var ctxComments = [].concat(commentIdx.byOld[item.oldLine] || [], commentIdx.byNew[item.newLine] || []);
          if (ctxComments.length) rows.push(renderCommentRows(ctxComments, 4));
          continue;
        }
        /* Pair adjacent del and add runs side-by-side */
        var delRun = [];
        while (pIdx < visible.length && visible[pIdx].type === "del") {
          delRun.push(visible[pIdx]);
          pIdx++;
        }
        var addRun = [];
        while (pIdx < visible.length && visible[pIdx].type === "add") {
          addRun.push(visible[pIdx]);
          pIdx++;
        }
        pIdx--;
        var pairLen = Math.max(delRun.length, addRun.length);
        for (var r = 0; r < pairLen; r++) {
          var d = delRun[r];
          var a = addRun[r];
          var leftBg = d ? (mv.movedDels[d.idx] ? "var(--vk-moved-tint)" : "var(--vk-danger-tint)") : "";
          var rightBg = a ? (mv.movedAdds[a.idx] ? "var(--vk-moved-tint)" : "var(--vk-success-tint)") : "";
          var leftStyle = leftBg ? ' style="background:' + leftBg + '"' : "";
          var rightStyle = rightBg ? ' style="background:' + rightBg + '"' : "";
          var leftCell = d
            ? '<td class="vk-diff-ln"' + leftStyle + ">" + d.oldLine + '</td><td class="vk-diff-split-col"' + leftStyle + ">" + (mv.movedDels[d.idx] ? "~" : "-") + highlightCode(d.code, lang) + "</td>"
            : '<td class="vk-diff-ln"></td><td class="vk-diff-split-col"></td>';
          var rightCell = a
            ? '<td class="vk-diff-ln"' + rightStyle + ">" + a.newLine + '</td><td class="vk-diff-split-col"' + rightStyle + ">" + (mv.movedAdds[a.idx] ? "~" : "+") + highlightCode(a.code, lang) + "</td>"
            : '<td class="vk-diff-ln"></td><td class="vk-diff-split-col"></td>';
          rows.push("<tr>" + leftCell + rightCell + "</tr>");
          var pairComments = [];
          if (d && commentIdx.byOld[d.oldLine]) pairComments = pairComments.concat(commentIdx.byOld[d.oldLine]);
          if (a && commentIdx.byNew[a.newLine]) pairComments = pairComments.concat(commentIdx.byNew[a.newLine]);
          if (pairComments.length) rows.push(renderCommentRows(pairComments, 4));
        }
      }
    } else {
      visible.forEach(function (p) {
        if (p.type === "hunk") {
          rows.push('<tr class="vk-diff-hunk"><td class="vk-diff-ln"></td><td class="vk-diff-ln"></td><td>' + esc(p.text) + "</td></tr>");
          return;
        }
        if (p.type === "folded") {
          rows.push('<tr class="vk-diff-hunk"><td class="vk-diff-ln"></td><td class="vk-diff-ln"></td><td>\u2026 ' + p.count + " import line" + (p.count === 1 ? "" : "s") + " hidden</td></tr>");
          return;
        }
        if (p.type === "add") {
          var cls = mv.movedAdds[p.idx] ? "vk-diff-moved" : "vk-diff-add";
          var prefix = mv.movedAdds[p.idx] ? "~" : "+";
          rows.push('<tr class="' + cls + '"><td class="vk-diff-ln"></td><td class="vk-diff-ln">' + p.newLine + "</td><td>" + prefix + highlightCode(p.code, lang) + "</td></tr>");
          if (commentIdx.byNew[p.newLine]) rows.push(renderCommentRows(commentIdx.byNew[p.newLine], 3));
          return;
        }
        if (p.type === "del") {
          var cls2 = mv.movedDels[p.idx] ? "vk-diff-moved" : "vk-diff-del";
          var prefix2 = mv.movedDels[p.idx] ? "~" : "-";
          rows.push('<tr class="' + cls2 + '"><td class="vk-diff-ln">' + p.oldLine + '</td><td class="vk-diff-ln"></td><td>' + prefix2 + highlightCode(p.code, lang) + "</td></tr>");
          if (commentIdx.byOld[p.oldLine]) rows.push(renderCommentRows(commentIdx.byOld[p.oldLine], 3));
          return;
        }
        rows.push('<tr><td class="vk-diff-ln">' + p.oldLine + '</td><td class="vk-diff-ln">' + p.newLine + "</td><td> " + highlightCode(p.code, lang) + "</td></tr>");
        var cmts = [].concat(commentIdx.byOld[p.oldLine] || [], commentIdx.byNew[p.newLine] || []);
        if (cmts.length) rows.push(renderCommentRows(cmts, 3));
      });
    }

    el.dataset.vkRenderedView = useSplit ? "split" : "unified";
    el.innerHTML = '<div class="vk-diff-scroll"><table class="vk-diff-table"><tbody>' + rows.join("") + "</tbody></table></div>";
  }

  /* ---------- PR WORKBENCH CONTROLLER ([data-vk-workbench]) ---------- */
  function readStorage(key) {
    try {
      var raw = window.sessionStorage.getItem(key);
      return raw ? JSON.parse(raw) : {};
    } catch (e) {
      return {};
    }
  }

  function writeStorage(key, value) {
    try {
      window.sessionStorage.setItem(key, JSON.stringify(value));
    } catch (e) {
      /* Sandboxed iframe or storage disabled; ignore cleanly. */
    }
  }

  function initWorkbench(wb, diffs, globalComments) {
    if (!wb || wb.dataset.vkWbReady === "true") return;
    wb.dataset.vkWbReady = "true";

    var cards = Array.prototype.slice.call(wb.querySelectorAll("details.vk-card"));
    var state = {
      category: "all",
      query: "",
      view: "unified",
      hideImports: true,
      hideWhitespace: true
    };

    var storageKey = "vk-wb-reviewed:" + (document.title || "visual") + ":" + (window.location ? window.location.pathname : "");
    var savedReviewed = readStorage(storageKey);

    /* Ensure toolbar exists */
    var bar = wb.querySelector(".vk-wb-bar");
    if (!bar) {
      bar = document.createElement("div");
      bar.className = "vk-wb-bar";
      wb.insertBefore(bar, wb.firstChild);
    }

    var counts = { all: cards.length, core: 0, tests: 0, mechanical: 0 };
    cards.forEach(function (card) {
      var cat = (card.getAttribute("data-category") || "core").toLowerCase();
      if (Object.prototype.hasOwnProperty.call(counts, cat)) counts[cat]++;
    });

    if (!bar.children.length) {
      var cats = [
        ["all", "All"],
        ["core", "Core"],
        ["tests", "Tests"],
        ["mechanical", "Mechanical"]
      ];
      var catChips = cats.map(function (pair) {
        var id = pair[0];
        var label = pair[1] + " (" + counts[id] + ")";
        return '<button type="button" class="vk-chip" data-vk-wb-cat="' + id + '" aria-pressed="' + (id === "all") + '">' + esc(label) + "</button>";
      }).join("");

      bar.innerHTML =
        '<div class="vk-toolbar-group" role="group" aria-label="File category filter">' + catChips + "</div>" +
        '<div class="vk-toolbar-group">' +
          '<input type="search" class="vk-search" data-vk-wb-search placeholder="Filter files..." aria-label="Filter files">' +
          '<button type="button" class="vk-chip" data-vk-wb-toggle="split" aria-pressed="false">Split view</button>' +
          '<button type="button" class="vk-chip" data-vk-wb-toggle="imports" aria-pressed="true">Hide imports</button>' +
          '<button type="button" class="vk-chip" data-vk-wb-toggle="whitespace" aria-pressed="true">Hide whitespace</button>' +
          '<span class="vk-progress" data-vk-wb-progress aria-live="polite">Reviewed: 0 / ' + cards.length + "</span>" +
        "</div>";
    }

    var progressEl = bar.querySelector("[data-vk-wb-progress]") || wb.querySelector(".vk-progress");

    function cardId(card, idx) {
      return card.getAttribute("data-file") || (card.querySelector(".vk-card-title") || {}).textContent || ("card-" + idx);
    }

    function updateProgress() {
      var boxes = Array.prototype.slice.call(wb.querySelectorAll("input[type='checkbox'][data-vk-reviewed]"));
      var done = 0;
      boxes.forEach(function (box) {
        if (box.checked) done++;
      });
      if (progressEl) {
        progressEl.textContent = "Reviewed: " + done + " / " + boxes.length;
      }
    }

    function applyFilters() {
      var q = state.query.trim().toLowerCase();
      cards.forEach(function (card) {
        var cat = (card.getAttribute("data-category") || "core").toLowerCase();
        var catMatch = state.category === "all" || cat === state.category;
        var summaryEl = card.querySelector("summary");
        var hay = ((card.getAttribute("data-file") || "") + " " + (summaryEl ? summaryEl.textContent : "")).toLowerCase();
        var textMatch = !q || hay.indexOf(q) !== -1;
        card.hidden = !(catMatch && textMatch);
      });
    }

    function rerenderDiffs() {
      wb.querySelectorAll("[data-vk-diff]").forEach(function (node) {
        var key = node.getAttribute("data-vk-diff");
        if (key && Object.prototype.hasOwnProperty.call(diffs, key)) {
          renderDiff(node, diffs[key], {
            view: state.view,
            hideImports: state.hideImports,
            hideWhitespace: state.hideWhitespace,
            _globalComments: globalComments
          });
        }
      });
    }

    /* Wire reviewed checkboxes & restore from sessionStorage */
    cards.forEach(function (card, idx) {
      var box = card.querySelector("input[type='checkbox'][data-vk-reviewed]");
      if (!box) return;
      var id = cardId(card, idx);
      if (savedReviewed[id]) {
        box.checked = true;
        card.dataset.reviewed = "true";
      }
      var label = box.closest("label");
      if (label) {
        label.addEventListener("click", function (ev) { ev.stopPropagation(); });
      }
      box.addEventListener("click", function (ev) { ev.stopPropagation(); });
      box.addEventListener("change", function () {
        card.dataset.reviewed = box.checked ? "true" : "false";
        savedReviewed[id] = box.checked;
        writeStorage(storageKey, savedReviewed);
        updateProgress();
      });
    });
    updateProgress();

    /* Wire category chips */
    bar.querySelectorAll("[data-vk-wb-cat]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        state.category = btn.getAttribute("data-vk-wb-cat") || "all";
        bar.querySelectorAll("[data-vk-wb-cat]").forEach(function (b) {
          b.setAttribute("aria-pressed", String(b === btn));
        });
        applyFilters();
      });
    });

    /* Wire search input */
    var searchInput = bar.querySelector("[data-vk-wb-search], .vk-search");
    if (searchInput) {
      searchInput.addEventListener("input", function () {
        state.query = searchInput.value || "";
        applyFilters();
      });
    }

    /* Wire global toggles */
    bar.querySelectorAll("[data-vk-wb-toggle]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var kind = btn.getAttribute("data-vk-wb-toggle");
        if (kind === "split") {
          state.view = state.view === "split" ? "unified" : "split";
          btn.setAttribute("aria-pressed", String(state.view === "split"));
        } else if (kind === "imports") {
          state.hideImports = !state.hideImports;
          btn.setAttribute("aria-pressed", String(state.hideImports));
        } else if (kind === "whitespace") {
          state.hideWhitespace = !state.hideWhitespace;
          btn.setAttribute("aria-pressed", String(state.hideWhitespace));
        }
        rerenderDiffs();
      });
    });

    /* Re-evaluate split fallback when container crosses 600px */
    if (typeof ResizeObserver === "function") {
      var lastWide = measureWidth(wb) >= 600;
      new ResizeObserver(function () {
        var nowWide = measureWidth(wb) >= 600;
        if (nowWide !== lastWide) {
          lastWide = nowWide;
          if (state.view === "split") rerenderDiffs();
        }
      }).observe(wb);
    }

    /* Keyboard j / k navigation across visible card summaries */
    document.addEventListener("keydown", function (ev) {
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      if (ev.key !== "j" && ev.key !== "k") return;
      var active = document.activeElement;
      if (active) {
        var tag = active.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || active.isContentEditable) return;
      }
      var visibleSummaries = cards
        .filter(function (c) { return !c.hidden; })
        .map(function (c) { return c.querySelector(":scope > summary"); })
        .filter(Boolean);
      if (!visibleSummaries.length) return;
      var curIdx = visibleSummaries.indexOf(active);
      var nextIdx;
      if (ev.key === "j") {
        nextIdx = curIdx === -1 ? 0 : Math.min(visibleSummaries.length - 1, curIdx + 1);
      } else {
        nextIdx = curIdx === -1 ? visibleSummaries.length - 1 : Math.max(0, curIdx - 1);
      }
      visibleSummaries[nextIdx].focus();
      ev.preventDefault();
    });

    rerenderDiffs();
  }

  window.VK.highlightCode = highlightCode;
  window.VK.renderDiff = renderDiff;
  window.VK.initWorkbench = initWorkbench;

  document.addEventListener("DOMContentLoaded", function () {
    var payloadEl = document.getElementById("vk-diffs-json");
    var diffs = {};
    if (payloadEl) {
      try {
        diffs = JSON.parse(payloadEl.textContent || "{}") || {};
      } catch (err) {
        console.error("Visual Kit: failed to parse vk-diffs-json", err);
      }
    }
    var globalComments = readGlobalComments();

    var workbenches = document.querySelectorAll("[data-vk-workbench]");
    workbenches.forEach(function (wb) {
      initWorkbench(wb, diffs, globalComments);
    });

    /* Render standalone [data-vk-diff] nodes outside any workbench */
    document.querySelectorAll("[data-vk-diff]").forEach(function (node) {
      if (node.closest && node.closest("[data-vk-workbench]")) return;
      var key = node.getAttribute("data-vk-diff");
      if (key && Object.prototype.hasOwnProperty.call(diffs, key)) {
        renderDiff(node, diffs[key], {
          showImports: node.hasAttribute("data-show-imports"),
          showWhitespace: node.hasAttribute("data-show-whitespace"),
          view: node.getAttribute("data-view") || "unified",
          _globalComments: globalComments
        });
      }
    });
  });
})();
