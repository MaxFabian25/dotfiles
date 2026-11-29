/* Visual Kit v2 explorable playground & compare runtime.
 * Hydrates [data-vk-playground] and [data-vk-compare] using window.VK helpers.
 * Safe recursive-descent math expression evaluator (no eval or new Function). */
window.VK = window.VK || {};

(function initPlaygrounds() {
  var uidCounter = 0;

  function esc(s) {
    return window.VK.esc ? window.VK.esc(s) : String(s == null ? "" : s);
  }

  /* ---------- SAFE RECURSIVE-DESCENT MATH EVALUATOR ---------- */
  var FUNCS = {
    min: function (args) { return args.length ? Math.min.apply(null, args) : NaN; },
    max: function (args) { return args.length ? Math.max.apply(null, args) : NaN; },
    round: function (args) {
      if (args.length >= 2) {
        var f = Math.pow(10, args[1]);
        return Math.round(args[0] * f) / f;
      }
      return Math.round(args[0]);
    },
    floor: function (args) { return Math.floor(args[0]); },
    ceil: function (args) { return Math.ceil(args[0]); },
    abs: function (args) { return Math.abs(args[0]); },
    pow: function (args) { return Math.pow(args[0], args[1]); },
    sqrt: function (args) { return Math.sqrt(args[0]); },
    log: function (args) { return Math.log(args[0]); },
    log10: function (args) { return Math.log(args[0]) / Math.LN10; },
    exp: function (args) { return Math.exp(args[0]); },
    clamp: function (args) { return Math.min(args[2], Math.max(args[1], args[0])); }
  };

  function tokenize(expr) {
    var tokens = [];
    var s = String(expr == null ? "" : expr);
    var i = 0;
    while (i < s.length) {
      var ch = s.charAt(i);
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") { i++; continue; }

      // Numbers (including decimals and scientific notation)
      if ((ch >= "0" && ch <= "9") || (ch === "." && s.charAt(i + 1) >= "0" && s.charAt(i + 1) <= "9")) {
        var numStart = i;
        while (i < s.length && s.charAt(i) >= "0" && s.charAt(i) <= "9") i++;
        if (i < s.length && s.charAt(i) === ".") {
          i++;
          while (i < s.length && s.charAt(i) >= "0" && s.charAt(i) <= "9") i++;
        }
        if (i < s.length && (s.charAt(i) === "e" || s.charAt(i) === "E")) {
          var ePos = i;
          i++;
          if (i < s.length && (s.charAt(i) === "+" || s.charAt(i) === "-")) i++;
          var expDigits = 0;
          while (i < s.length && s.charAt(i) >= "0" && s.charAt(i) <= "9") { i++; expDigits++; }
          if (!expDigits) i = ePos;
        }
        tokens.push({ type: "num", value: parseFloat(s.slice(numStart, i)) });
        continue;
      }

      // Identifiers
      if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_") {
        var idStart = i;
        while (i < s.length && /[a-zA-Z0-9_]/.test(s.charAt(i))) i++;
        tokens.push({ type: "id", value: s.slice(idStart, i) });
        continue;
      }

      // Two-char operators
      var two = s.slice(i, i + 2);
      if (two === "<=" || two === ">=" || two === "==" || two === "!=" || two === "&&" || two === "||") {
        tokens.push({ type: "op", value: two });
        i += 2;
        continue;
      }

      // Single-char operators & punctuation
      if ("+-*/%^()?,:<>!".indexOf(ch) !== -1) {
        tokens.push({ type: "op", value: ch });
        i++;
        continue;
      }

      return null; // Invalid character
    }
    tokens.push({ type: "eof", value: "" });
    return tokens;
  }

  function evalExpr(expr, vars) {
    if (typeof expr === "number") return expr;
    var tokens = tokenize(expr);
    if (!tokens) return NaN;
    var pos = 0;
    var scope = vars || {};

    function peek() { return tokens[pos]; }
    function next() { return tokens[pos++]; }
    function matchOp(op) {
      if (peek().type === "op" && peek().value === op) { pos++; return true; }
      return false;
    }

    function parseTernary() {
      var cond = parseOr();
      if (matchOp("?")) {
        var thenVal = parseTernary();
        if (!matchOp(":")) return NaN;
        var elseVal = parseTernary();
        return cond ? thenVal : elseVal;
      }
      return cond;
    }

    function parseOr() {
      var left = parseAnd();
      while (matchOp("||")) {
        var right = parseAnd();
        left = (left || right) ? 1 : 0;
      }
      return left;
    }

    function parseAnd() {
      var left = parseEquality();
      while (matchOp("&&")) {
        var right = parseEquality();
        left = (left && right) ? 1 : 0;
      }
      return left;
    }

    function parseEquality() {
      var left = parseCompare();
      while (peek().type === "op" && (peek().value === "==" || peek().value === "!=")) {
        var op = next().value;
        var right = parseCompare();
        left = (op === "==" ? left === right : left !== right) ? 1 : 0;
      }
      return left;
    }

    function parseCompare() {
      var left = parseAdd();
      while (peek().type === "op" && (peek().value === "<" || peek().value === "<=" || peek().value === ">" || peek().value === ">=")) {
        var op = next().value;
        var right = parseAdd();
        if (op === "<") left = left < right ? 1 : 0;
        else if (op === "<=") left = left <= right ? 1 : 0;
        else if (op === ">") left = left > right ? 1 : 0;
        else left = left >= right ? 1 : 0;
      }
      return left;
    }

    function parseAdd() {
      var left = parseMul();
      while (peek().type === "op" && (peek().value === "+" || peek().value === "-")) {
        var op = next().value;
        var right = parseMul();
        left = op === "+" ? left + right : left - right;
      }
      return left;
    }

    function parseMul() {
      var left = parseUnary();
      while (peek().type === "op" && (peek().value === "*" || peek().value === "/" || peek().value === "%")) {
        var op = next().value;
        var right = parseUnary();
        if (op === "*") left = left * right;
        else if (op === "/") left = right === 0 ? NaN : left / right;
        else left = right === 0 ? NaN : left % right;
      }
      return left;
    }

    function parseUnary() {
      if (matchOp("+")) return +parseUnary();
      if (matchOp("-")) return -parseUnary();
      if (matchOp("!")) return parseUnary() ? 0 : 1;
      return parsePow();
    }

    function parsePow() {
      var base = parsePrimary();
      if (matchOp("^")) {
        var exp = parseUnary();
        return Math.pow(base, exp);
      }
      return base;
    }

    function parsePrimary() {
      var tok = peek();
      if (tok.type === "num") {
        next();
        return tok.value;
      }
      if (tok.type === "id") {
        next();
        var name = tok.value;
        if (matchOp("(")) {
          var args = [];
          if (!matchOp(")")) {
            do {
              args.push(parseTernary());
            } while (matchOp(","));
            if (!matchOp(")")) return NaN;
          }
          var fn = Object.prototype.hasOwnProperty.call(FUNCS, name) ? FUNCS[name] : null;
          return typeof fn === "function" ? fn(args) : NaN;
        }
        if (Object.prototype.hasOwnProperty.call(scope, name)) {
          var v = scope[name];
          return typeof v === "boolean" ? (v ? 1 : 0) : Number(v);
        }
        if (name === "PI") return Math.PI;
        if (name === "E") return Math.E;
        if (name === "true") return 1;
        if (name === "false") return 0;
        return NaN;
      }
      if (matchOp("(")) {
        var inner = parseTernary();
        if (!matchOp(")")) return NaN;
        return inner;
      }
      return NaN;
    }

    try {
      var res = parseTernary();
      if (peek().type !== "eof") return NaN;
      return res;
    } catch (e) {
      return NaN;
    }
  }

  function formatOutput(val, outSpec) {
    var n = Number(val);
    if (!isFinite(n)) return "\u2014";
    var unit = outSpec.unit || "";
    var fmt = outSpec.format || "number";

    if (fmt === "delta") {
      var roundedDelta = Math.abs(n) >= 100 ? Math.round(n * 10) / 10 : Math.round(n * 100) / 100;
      if (window.VK.formatDelta) return window.VK.formatDelta(roundedDelta, unit);
      var sign = roundedDelta > 0 ? "+" : roundedDelta < 0 ? "\u2212" : "";
      return sign + Math.abs(roundedDelta).toLocaleString() + (unit ? " " + unit : "");
    }
    if (fmt === "percent") {
      var pct = Math.round(n * 10) / 10;
      return (pct < 0 ? "\u2212" : "") + Math.abs(pct).toLocaleString() + "%";
    }
    var rounded = Math.abs(n) >= 100 ? Math.round(n * 10) / 10 : Math.round(n * 100) / 100;
    var prefix = rounded < 0 ? "\u2212" : "";
    var suffix = unit ? (unit === "%" ? "%" : " " + unit) : "";
    return prefix + Math.abs(rounded).toLocaleString() + suffix;
  }

  function formatControlVal(ctrl, val) {
    if (ctrl.type === "toggle") return val ? "On" : "Off";
    var unit = ctrl.unit || "";
    var suffix = unit ? (unit === "%" ? "%" : " " + unit) : "";
    return String(val) + suffix;
  }

  function resolveChartSpec(chartSpec, values) {
    var cloned = JSON.parse(JSON.stringify(chartSpec));
    if (Array.isArray(cloned.series)) {
      cloned.series = cloned.series.map(function (s) {
        if (Array.isArray(s.values)) {
          s.values = s.values.map(function (v) {
            if (typeof v === "string") {
              var ev = evalExpr(v, values);
              return isFinite(ev) ? Math.round(ev * 100) / 100 : 0;
            }
            return Number(v);
          });
        }
        return s;
      });
    }
    if (cloned.referenceLine && typeof cloned.referenceLine.value === "string") {
      cloned.referenceLine.value = evalExpr(cloned.referenceLine.value, values);
    }
    return cloned;
  }

  /* ---------- PLAYGROUND ([data-vk-playground]) ---------- */
  function attachExistingInputs(el) {
    var inputs = Array.from(el.querySelectorAll("input, select"));
    if (!inputs.length) return;

    function readValues() {
      var vals = {};
      inputs.forEach(function (inp) {
        var key = inp.dataset.vkParam || inp.name || inp.id;
        if (!key) return;
        if (inp.type === "checkbox") vals[key] = inp.checked;
        else if (inp.type === "range" || inp.type === "number") vals[key] = Number(inp.value);
        else vals[key] = inp.value;
      });
      return vals;
    }

    function emit() {
      el.dispatchEvent(new CustomEvent("vk:change", { detail: { values: readValues() }, bubbles: true }));
    }

    inputs.forEach(function (inp) {
      inp.addEventListener("input", emit);
      inp.addEventListener("change", emit);
    });
    emit();
  }

  function renderPlayground(el, specOverride) {
    if (!el) return;
    var spec = specOverride || (window.VK.readSpec ? window.VK.readSpec(el, "data-vk-playground") : null);
    if (!spec || !Array.isArray(spec.controls)) {
      attachExistingInputs(el);
      return;
    }

    var prefix = "vk-pg-" + (++uidCounter) + "-";
    var defaults = {};
    var values = {};
    spec.controls.forEach(function (c) {
      var min = c.min != null ? Number(c.min) : 0;
      var rawVal;
      if (c.value != null) {
        rawVal = c.value;
      } else if (c.type === "toggle") {
        rawVal = false;
      } else if (c.type === "select" && Array.isArray(c.options) && c.options.length) {
        rawVal = typeof c.options[0] === "object" ? c.options[0].value : c.options[0];
      } else {
        rawVal = min;
      }
      var initVal = c.type === "toggle" ? Boolean(rawVal) : (c.type === "range" ? Number(rawVal) : rawVal);
      defaults[c.id] = initVal;
      values[c.id] = initVal;
    });

    var presets = Array.isArray(spec.presets) ? spec.presets : [];
    var toolbarHtml = '<div class="vk-toolbar">' +
      '<div class="vk-toolbar-group" role="group" aria-label="Presets">' +
      presets.map(function (p, i) {
        return '<button type="button" class="vk-chip" data-vk-preset="' + i + '" aria-pressed="false">' + esc(p.label) + "</button>";
      }).join("") +
      "</div>" +
      '<button type="button" class="vk-btn" data-vk-reset>Reset</button>' +
      "</div>";

    var controlsHtml = '<div class="vk-controls">' + spec.controls.map(function (c, idx) {
      var cid = prefix + "c" + idx;
      if (c.type === "toggle") {
        var pressed = Boolean(values[c.id]);
        return '<div class="vk-field">' +
          '<span class="vk-field-label"><span id="' + cid + '-lbl">' + esc(c.label) + '</span><strong data-vk-val-idx="' + idx + '">' + esc(formatControlVal(c, pressed)) + "</strong></span>" +
          '<button type="button" class="vk-btn" id="' + cid + '" data-vk-ctrl-idx="' + idx + '" aria-labelledby="' + cid + '-lbl" aria-pressed="' + String(pressed) + '">' + (pressed ? "Enabled" : "Disabled") + "</button>" +
          "</div>";
      }
      if (c.type === "select") {
        var opts = (c.options || []).map(function (o) {
          var ov = typeof o === "object" ? o.value : o;
          var ol = typeof o === "object" ? o.label : o;
          var sel = String(ov) === String(values[c.id]) ? " selected" : "";
          return '<option value="' + esc(ov) + '"' + sel + ">" + esc(ol) + "</option>";
        }).join("");
        return '<div class="vk-field">' +
          '<label class="vk-field-label" for="' + cid + '"><span>' + esc(c.label) + "</span></label>" +
          '<select class="vk-search" id="' + cid + '" data-vk-ctrl-idx="' + idx + '">' + opts + "</select>" +
          "</div>";
      }
      var min = c.min != null ? c.min : 0;
      var max = c.max != null ? c.max : 100;
      var step = c.step != null ? c.step : 1;
      return '<div class="vk-field">' +
        '<label class="vk-field-label" for="' + cid + '"><span>' + esc(c.label) + '</span><strong data-vk-val-idx="' + idx + '">' + esc(formatControlVal(c, values[c.id])) + "</strong></label>" +
        '<input type="range" id="' + cid + '" data-vk-ctrl-idx="' + idx + '" min="' + esc(min) + '" max="' + esc(max) + '" step="' + esc(step) + '" value="' + esc(values[c.id]) + '" />' +
        "</div>";
    }).join("") + "</div>";

    var outputs = Array.isArray(spec.outputs) ? spec.outputs : [];
    var outputsHtml = outputs.length
      ? '<div class="vk-kpis" aria-live="polite">' + outputs.map(function (o, idx) {
        return '<div class="vk-kpi">' +
          '<div class="vk-kpi-label">' + esc(o.label) + "</div>" +
          '<div class="vk-kpi-val" data-vk-out-idx="' + idx + '">\u2014</div>' +
          (o.note ? '<div class="vk-kpi-note">' + esc(o.note) + "</div>" : "") +
          "</div>";
      }).join("") + "</div>"
      : "";

    var chartHtml = spec.chart ? '<div class="vk-playground-chart"></div>' : "";

    el.innerHTML = toolbarHtml + controlsHtml + outputsHtml + chartHtml;

    var chartHost = el.querySelector(".vk-playground-chart");

    function syncPresetButtons() {
      el.querySelectorAll("[data-vk-preset]").forEach(function (btn) {
        var idx = Number(btn.getAttribute("data-vk-preset"));
        var p = presets[idx];
        var match = Boolean(p && p.values);
        if (match) {
          Object.keys(p.values).forEach(function (k) {
            if (String(values[k]) !== String(p.values[k])) match = false;
          });
        }
        btn.setAttribute("aria-pressed", String(match));
      });
    }

    function syncControlDom() {
      spec.controls.forEach(function (c, idx) {
        var ctrlEl = el.querySelector('[data-vk-ctrl-idx="' + idx + '"]');
        var valEl = el.querySelector('[data-vk-val-idx="' + idx + '"]');
        var cur = values[c.id];
        if (valEl) valEl.textContent = formatControlVal(c, cur);
        if (!ctrlEl) return;
        if (c.type === "toggle") {
          var on = Boolean(cur);
          ctrlEl.setAttribute("aria-pressed", String(on));
          ctrlEl.textContent = on ? "Enabled" : "Disabled";
        } else {
          ctrlEl.value = String(cur);
        }
      });
    }

    function updateOutputsAndEmit() {
      var scope = {};
      Object.keys(values).forEach(function (k) { scope[k] = values[k]; });

      outputs.forEach(function (o, idx) {
        var res = evalExpr(o.expr, scope);
        if (o.id) scope[o.id] = res;
        var outEl = el.querySelector('[data-vk-out-idx="' + idx + '"]');
        if (!outEl) return;
        outEl.textContent = formatOutput(res, o);
        outEl.classList.remove("vk-delta-pos", "vk-delta-neg");
        if (o.format === "delta" && isFinite(res)) {
          if (res > 0) outEl.classList.add("vk-delta-pos");
          else if (res < 0) outEl.classList.add("vk-delta-neg");
        }
      });

      if (chartHost && spec.chart && window.VK.renderChart) {
        window.VK.renderChart(chartHost, resolveChartSpec(spec.chart, scope));
      }

      syncPresetButtons();
      var snapshot = {};
      Object.keys(values).forEach(function (k) { snapshot[k] = values[k]; });
      el.dispatchEvent(new CustomEvent("vk:change", { detail: { values: snapshot }, bubbles: true }));
    }

    spec.controls.forEach(function (c, idx) {
      var ctrlEl = el.querySelector('[data-vk-ctrl-idx="' + idx + '"]');
      if (!ctrlEl) return;
      if (c.type === "toggle") {
        ctrlEl.addEventListener("click", function () {
          values[c.id] = !values[c.id];
          syncControlDom();
          updateOutputsAndEmit();
        });
      } else if (c.type === "select") {
        ctrlEl.addEventListener("change", function () {
          var raw = ctrlEl.value;
          var num = Number(raw);
          values[c.id] = raw !== "" && isFinite(num) ? num : raw;
          syncControlDom();
          updateOutputsAndEmit();
        });
      } else {
        ctrlEl.addEventListener("input", function () {
          values[c.id] = Number(ctrlEl.value);
          syncControlDom();
          updateOutputsAndEmit();
        });
      }
    });

    // Preset chips
    el.querySelectorAll("[data-vk-preset]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var idx = Number(btn.getAttribute("data-vk-preset"));
        var p = presets[idx];
        if (!p || !p.values) return;
        Object.keys(p.values).forEach(function (k) {
          if (Object.prototype.hasOwnProperty.call(values, k)) {
            var c = spec.controls.find(function (item) { return item.id === k; });
            values[k] = c && c.type === "toggle" ? Boolean(p.values[k]) : (c && c.type === "range" ? Number(p.values[k]) : p.values[k]);
          }
        });
        syncControlDom();
        updateOutputsAndEmit();
      });
    });

    // Reset button
    var resetBtn = el.querySelector("[data-vk-reset]");
    if (resetBtn) {
      resetBtn.addEventListener("click", function () {
        Object.keys(defaults).forEach(function (k) { values[k] = defaults[k]; });
        syncControlDom();
        updateOutputsAndEmit();
      });
    }

    updateOutputsAndEmit();
  }

  /* ---------- COMPARE ([data-vk-compare]) ---------- */
  function formatCompareVal(val, unit) {
    if (typeof val === "number" && isFinite(val)) {
      var rounded = Math.abs(val) >= 100 ? Math.round(val * 10) / 10 : Math.round(val * 100) / 100;
      var prefix = rounded < 0 ? "\u2212" : "";
      var suffix = unit ? (unit === "%" ? "%" : " " + unit) : "";
      return prefix + Math.abs(rounded).toLocaleString() + suffix;
    }
    return String(val == null ? "\u2014" : val) + (unit && typeof val !== "string" ? " " + unit : "");
  }

  function deltaMeta(beforeVal, afterVal, unit, higherIsBetter) {
    var b = Number(beforeVal);
    var a = Number(afterVal);
    if (!isFinite(b) || !isFinite(a)) return { text: "\u2014", cls: "" };
    var diff = Math.round((a - b) * 100) / 100;
    var text = window.VK.formatDelta ? window.VK.formatDelta(diff, unit) : (diff > 0 ? "+" + diff : String(diff));
    var good = higherIsBetter === false ? diff < 0 : diff > 0;
    var bad = higherIsBetter === false ? diff > 0 : diff < 0;
    var cls = good ? "vk-delta-pos" : bad ? "vk-delta-neg" : "";
    return { text: text, cls: cls };
  }

  function normalizeCompareRows(spec) {
    if (Array.isArray(spec.rows) && spec.rows.length) return spec.rows;
    var bItems = (spec.before && (spec.before.items || spec.before.metrics)) || [];
    var aItems = (spec.after && (spec.after.items || spec.after.metrics)) || [];
    var len = Math.max(bItems.length, aItems.length);
    var rows = [];
    for (var i = 0; i < len; i++) {
      var bi = bItems[i] || {};
      var ai = aItems[i] || {};
      rows.push({
        label: ai.label || bi.label || ("Metric " + (i + 1)),
        before: bi.value,
        after: ai.value,
        unit: ai.unit || bi.unit || "",
        higherIsBetter: ai.higherIsBetter != null ? ai.higherIsBetter : bi.higherIsBetter
      });
    }
    return rows;
  }

  function renderCompare(el, specOverride) {
    if (!el) return;
    var spec = specOverride || (window.VK.readSpec ? window.VK.readSpec(el, "data-vk-compare") : null);
    if (!spec) return;

    var beforeLabel = spec.beforeLabel || (spec.before && spec.before.title) || "Before";
    var afterLabel = spec.afterLabel || (spec.after && spec.after.title) || "After";
    var rows = normalizeCompareRows(spec);
    var hasCards = Boolean(spec.before && spec.after && !Array.isArray(spec.rows));
    var mode = spec.mode === "overlay" ? "overlay" : "side-by-side";
    var overlaySide = "after";

    el.innerHTML =
      '<div class="vk-toolbar">' +
        '<div class="vk-toolbar-group" role="group" aria-label="Comparison layout">' +
          '<button type="button" class="vk-chip" data-vk-cmp-mode="side-by-side" aria-pressed="true">Side-by-side</button>' +
          '<button type="button" class="vk-chip" data-vk-cmp-mode="overlay" aria-pressed="false">Overlay toggle</button>' +
        "</div>" +
        '<div class="vk-toolbar-group" role="group" aria-label="Active state" data-vk-cmp-sides hidden>' +
          '<button type="button" class="vk-btn" data-vk-cmp-side="before" aria-pressed="false">' + esc(beforeLabel) + "</button>" +
          '<button type="button" class="vk-btn" data-vk-cmp-side="after" aria-pressed="true">' + esc(afterLabel) + "</button>" +
        "</div>" +
      "</div>" +
      '<div class="vk-compare-body"></div>';

    var bodyEl = el.querySelector(".vk-compare-body");
    var sidesGroup = el.querySelector("[data-vk-cmp-sides]");

    function renderView() {
      el.querySelectorAll("[data-vk-cmp-mode]").forEach(function (btn) {
        btn.setAttribute("aria-pressed", String(btn.getAttribute("data-vk-cmp-mode") === mode));
      });
      if (sidesGroup) sidesGroup.hidden = mode !== "overlay";
      el.querySelectorAll("[data-vk-cmp-side]").forEach(function (btn) {
        btn.setAttribute("aria-pressed", String(btn.getAttribute("data-vk-cmp-side") === overlaySide));
      });

      var bodyHtml = "";
      if (mode === "side-by-side") {
        if (hasCards) {
          bodyHtml = '<div class="vk-compare-grid">' +
            renderCard(beforeLabel, spec.before.subtitle, rows, "before") +
            renderCard(afterLabel, spec.after.subtitle, rows, "after") +
          "</div>";
        } else {
          var trs = rows.map(function (r) {
            var dm = deltaMeta(r.before, r.after, r.unit, r.higherIsBetter);
            return "<tr>" +
              "<td>" + esc(r.label) + (r.note ? '<div class="vk-kpi-note">' + esc(r.note) + "</div>" : "") + "</td>" +
              '<td class="vk-num">' + esc(formatCompareVal(r.before, r.unit)) + "</td>" +
              '<td class="vk-num">' + esc(formatCompareVal(r.after, r.unit)) + "</td>" +
              '<td class="vk-num ' + dm.cls + '">' + esc(dm.text) + "</td>" +
            "</tr>";
          }).join("");
          bodyHtml = '<div class="vk-table-wrap"><table class="vk-table">' +
            '<thead><tr><th>Metric</th><th class="vk-num">' + esc(beforeLabel) + '</th><th class="vk-num">' + esc(afterLabel) + '</th><th class="vk-num">Delta</th></tr></thead>' +
            "<tbody>" + trs + "</tbody>" +
          "</table></div>";
        }
      } else {
        var activeTitle = overlaySide === "before" ? beforeLabel : afterLabel;
        var activeSub = overlaySide === "before" ? (spec.before && spec.before.subtitle) : (spec.after && spec.after.subtitle);
        bodyHtml = renderCard(activeTitle, activeSub, rows, overlaySide);
      }

      if (bodyEl) bodyEl.innerHTML = bodyHtml;
    }

    el.querySelectorAll("[data-vk-cmp-mode]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        mode = btn.getAttribute("data-vk-cmp-mode");
        renderView();
      });
    });
    el.querySelectorAll("[data-vk-cmp-side]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        overlaySide = btn.getAttribute("data-vk-cmp-side");
        renderView();
      });
    });

    function renderCard(title, subtitle, itemRows, side) {
      var listHtml = '<div class="vk-kpis">' + itemRows.map(function (r) {
        var val = side === "before" ? r.before : r.after;
        var dm = side === "after" ? deltaMeta(r.before, r.after, r.unit, r.higherIsBetter) : null;
        return '<div class="vk-kpi">' +
          '<div class="vk-kpi-label">' + esc(r.label) + "</div>" +
          '<div class="vk-kpi-val">' + esc(formatCompareVal(val, r.unit)) + "</div>" +
          (dm ? '<div class="vk-kpi-note ' + dm.cls + '">' + esc(dm.text) + " vs " + esc(beforeLabel) + "</div>" : "") +
        "</div>";
      }).join("") + "</div>";

      return '<div class="vk-panel">' +
        '<div class="vk-panel-head"><div>' +
          '<h4 class="vk-title">' + esc(title) + "</h4>" +
          (subtitle ? '<p class="vk-sub">' + esc(subtitle) + "</p>" : "") +
        "</div></div>" +
        listHtml +
      "</div>";
    }

    renderView();
  }

  function hydrateAll() {
    document.querySelectorAll("[data-vk-playground]").forEach(function (el) {
      try { renderPlayground(el); } catch (err) { console.error("Visual Kit: playground hydration failed", err); }
    });
    document.querySelectorAll("[data-vk-compare]").forEach(function (el) {
      try { renderCompare(el); } catch (err) { console.error("Visual Kit: compare hydration failed", err); }
    });
  }

  window.VK.evalExpr = evalExpr;
  window.VK.renderPlayground = renderPlayground;
  window.VK.renderCompare = renderCompare;

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", hydrateAll);
  } else {
    hydrateAll();
  }
})();
