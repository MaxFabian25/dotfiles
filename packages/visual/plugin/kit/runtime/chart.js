/* Visual Kit v2 declarative chart engine.
 * Hydrates [data-vk-chart] using window.VK helpers (esc, readSpec, fitSvg, formatDelta).
 * Supports bar, hbar, grouped, stacked, line, area, waterfall, and sparkline charts. */
window.VK = window.VK || {};

(function initCharts() {
  var PALETTE = [
    "var(--vk-chart-1)",
    "var(--vk-chart-2)",
    "var(--vk-chart-3)",
    "var(--vk-chart-4)",
    "var(--vk-chart-5)",
    "var(--vk-chart-6)"
  ];

  function esc(s) {
    return window.VK.esc ? window.VK.esc(s) : String(s == null ? "" : s);
  }

  function seriesColor(s, idx) {
    return (s && s.color) ? s.color : PALETTE[idx % PALETTE.length];
  }

  function formatNum(val, unit, signed) {
    var n = Number(val);
    if (!isFinite(n)) return String(val == null ? "" : val);
    var rounded = Math.abs(n) >= 100 ? Math.round(n * 10) / 10 : Math.round(n * 100) / 100;
    var sign = "";
    if (rounded < 0) sign = "\u2212";
    else if (signed && rounded > 0) sign = "+";
    var absStr = Math.abs(rounded).toLocaleString();
    var suffix = unit ? (unit === "%" ? "%" : " " + unit) : "";
    return sign + absStr + suffix;
  }

  function trunc(str, maxChars) {
    var s = String(str == null ? "" : str);
    if (maxChars < 4) maxChars = 4;
    return s.length > maxChars ? s.slice(0, maxChars - 1) + "\u2026" : s;
  }

  function niceTicks(minVal, maxVal, count) {
    if (count < 2) count = 2;
    if (minVal === maxVal) {
      if (minVal === 0) { minVal = 0; maxVal = 10; }
      else { minVal = Math.min(0, minVal * 0.8); maxVal = Math.max(0, maxVal * 1.2); }
    }
    var range = maxVal - minVal;
    var rough = range / (count - 1);
    var mag = Math.pow(10, Math.floor(Math.log(Math.abs(rough)) / Math.LN10));
    var norm = rough / mag;
    var step;
    if (norm <= 1.2) step = 1 * mag;
    else if (norm <= 2.5) step = 2 * mag;
    else if (norm <= 5.5) step = 5 * mag;
    else step = 10 * mag;

    var start = Math.floor(minVal / step) * step;
    var end = Math.ceil(maxVal / step) * step;
    var ticks = [];
    for (var v = start; v <= end + step * 0.001; v += step) {
      ticks.push(Math.round(v * 1e6) / 1e6);
      if (ticks.length > 12) break;
    }
    return { min: start, max: end, ticks: ticks };
  }

  function buildLegend(items) {
    if (!items || !items.length) return "";
    return '<div class="vk-chart-legend" aria-hidden="true">' + items.map(function (it) {
      return '<span class="vk-legend-item">' +
        '<span class="vk-legend-swatch" style="background:' + esc(it.color) + '"></span>' +
        '<span>' + esc(it.name) + "</span></span>";
    }).join("") + "</div>";
  }

  function buildDataTable(spec, categories, series) {
    if (spec.type === "sparkline" || spec.showTable === false) return "";
    var headCells = "<th>Category</th>" + series.map(function (s) {
      return '<th class="vk-num">' + esc(s.name || "Value") + "</th>";
    }).join("");

    var rows = categories.map(function (cat, i) {
      var cells = "<td>" + esc(cat) + "</td>" + series.map(function (s) {
        var v = s.values && i < s.values.length ? s.values[i] : "";
        return '<td class="vk-num">' + esc(formatNum(v, spec.unit, spec.signed)) + "</td>";
      }).join("");
      return "<tr>" + cells + "</tr>";
    }).join("");

    return '<details class="vk-data-fold">' +
      "<summary>Data table</summary>" +
      '<div class="vk-table-wrap"><table class="vk-table">' +
      "<thead><tr>" + headCells + "</tr></thead>" +
      "<tbody>" + rows + "</tbody>" +
      "</table></div></details>";
  }

  function defaultAriaLabel(spec, categories, series) {
    if (spec.ariaLabel) return spec.ariaLabel;
    var names = series.map(function (s) { return s.name; }).filter(Boolean).join(", ");
    var label = (spec.type || "bar") + " chart";
    if (names) label += ": " + names;
    if (categories.length) label += " across " + categories.length + " categories";
    return label;
  }

  function computeTickStep(count, plotW, labels) {
    if (count <= 1) return 1;
    var maxLen = 0;
    for (var i = 0; i < labels.length; i++) {
      var l = String(labels[i] || "").length;
      if (l > maxLen) maxLen = l;
    }
    var charPx = 7.2;
    var estW = Math.min(110, Math.max(44, maxLen * charPx + 14));
    var maxTicks = Math.max(2, Math.floor(plotW / estW));
    return Math.max(1, Math.ceil(count / maxTicks));
  }

  function svgRefLineHorizontal(y, x1, x2, label) {
    var out = '<line x1="' + x1 + '" y1="' + y + '" x2="' + x2 + '" y2="' + y + '" ' +
      'stroke="var(--vk-border-strong)" stroke-width="1.5" stroke-dasharray="5 4" />';
    if (label) {
      out += '<text x="' + (x2 - 4) + '" y="' + (y - 6) + '" text-anchor="end" ' +
        'font-size="12" font-family="var(--vk-font-sans)" fill="var(--vk-fg-muted)">' +
        esc(label) + "</text>";
    }
    return out;
  }

  function svgRefLineVertical(x, y1, y2, label) {
    var out = '<line x1="' + x + '" y1="' + y1 + '" x2="' + x + '" y2="' + y2 + '" ' +
      'stroke="var(--vk-border-strong)" stroke-width="1.5" stroke-dasharray="5 4" />';
    if (label) {
      out += '<text x="' + (x + 5) + '" y="' + (y1 + 12) + '" text-anchor="start" ' +
        'font-size="12" font-family="var(--vk-font-sans)" fill="var(--vk-fg-muted)">' +
        esc(label) + "</text>";
    }
    return out;
  }

  function drawBar(svg, w, h, spec, categories, series, readoutEl) {
    var s = series[0] || { name: "", values: [] };
    var vals = s.values || [];
    var n = Math.max(categories.length, vals.length);
    var color = seriesColor(s, 0);

    var minV = 0;
    var maxV = 0;
    for (var i = 0; i < n; i++) {
      var v = Number(vals[i] || 0);
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    if (spec.referenceLine && isFinite(Number(spec.referenceLine.value))) {
      var rv = Number(spec.referenceLine.value);
      if (rv < minV) minV = rv;
      if (rv > maxV) maxV = rv;
    }
    var scale = niceTicks(minV, maxV, 4);
    var padTop = 26;
    var padBottom = 30;
    var padLeft = 10;
    var padRight = 10;
    var plotW = Math.max(40, w - padLeft - padRight);
    var plotH = Math.max(40, h - padTop - padBottom);
    var span = (scale.max - scale.min) || 1;

    function yPos(val) {
      return padTop + ((scale.max - val) / span) * plotH;
    }

    var yZero = yPos(0);
    var slotW = plotW / Math.max(1, n);
    var barW = Math.max(6, Math.min(48, slotW * 0.64));
    var tickStep = computeTickStep(n, plotW, categories);
    var maxLabelChars = Math.max(4, Math.floor((slotW * tickStep - 6) / 7));

    var out = [];
    // Subtle gridlines
    scale.ticks.forEach(function (t) {
      var gy = yPos(t);
      out.push('<line x1="' + padLeft + '" y1="' + gy.toFixed(1) + '" x2="' + (w - padRight) + '" y2="' + gy.toFixed(1) + '" stroke="var(--vk-hairline)" stroke-width="1" />');
    });

    // Baseline
    out.push('<line x1="' + padLeft + '" y1="' + yZero.toFixed(1) + '" x2="' + (w - padRight) + '" y2="' + yZero.toFixed(1) + '" stroke="var(--vk-border-strong)" stroke-width="1.25" />');

    // Bars + direct labels + x ticks
    for (var j = 0; j < n; j++) {
      var val = Number(vals[j] || 0);
      var cx = padLeft + slotW * (j + 0.5);
      var bx = cx - barW / 2;
      var yv = yPos(val);
      var by = val >= 0 ? yv : yZero;
      var bh = Math.max(1, Math.abs(yv - yZero));
      var cat = categories[j] != null ? String(categories[j]) : String(j + 1);
      var formatted = formatNum(val, spec.unit, spec.signed);

      out.push('<rect x="' + bx.toFixed(1) + '" y="' + by.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="3" fill="' + esc(color) + '" data-idx="' + j + '" />');

      if (slotW >= 34) {
        var ly = val >= 0 ? (by - 6) : (by + bh + 14);
        out.push('<text x="' + cx.toFixed(1) + '" y="' + ly.toFixed(1) + '" text-anchor="middle" font-size="12" font-family="var(--vk-font-mono)" style="font-variant-numeric:tabular-nums" fill="var(--vk-fg)">' + esc(formatted) + "</text>");
      }

      if (j % tickStep === 0) {
        out.push('<text x="' + cx.toFixed(1) + '" y="' + (h - 8) + '" text-anchor="middle" font-size="12" font-family="var(--vk-font-sans)" fill="var(--vk-fg-muted)">' + esc(trunc(cat, maxLabelChars)) + "</text>");
      }
    }

    if (spec.referenceLine && isFinite(Number(spec.referenceLine.value))) {
      var refY = yPos(Number(spec.referenceLine.value));
      out.push(svgRefLineHorizontal(refY.toFixed(1), padLeft, w - padRight, spec.referenceLine.label || formatNum(spec.referenceLine.value, spec.unit, spec.signed)));
    }

    svg.innerHTML = out.join("");

    if (readoutEl && slotW < 34) {
      readoutEl.textContent = "Hover a bar to inspect exact values";
      svg.querySelectorAll("rect[data-idx]").forEach(function (r) {
        r.addEventListener("mouseenter", function () {
          var idx = Number(r.getAttribute("data-idx"));
          readoutEl.textContent = (categories[idx] || (idx + 1)) + ": " + formatNum(vals[idx], spec.unit, spec.signed);
        });
      });
    }
  }

  function drawHBar(svg, w, h, spec, categories, series) {
    var s = series[0] || { name: "", values: [] };
    var vals = s.values || [];
    var n = Math.max(categories.length, vals.length);
    var color = seriesColor(s, 0);

    var minV = 0;
    var maxV = 0;
    var maxCatLen = 0;
    var maxValLen = 0;
    for (var i = 0; i < n; i++) {
      var v = Number(vals[i] || 0);
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
      var cl = String(categories[i] || "").length;
      if (cl > maxCatLen) maxCatLen = cl;
      var vl = formatNum(v, spec.unit, spec.signed).length;
      if (vl > maxValLen) maxValLen = vl;
    }
    if (spec.referenceLine && isFinite(Number(spec.referenceLine.value))) {
      var rv = Number(spec.referenceLine.value);
      if (rv < minV) minV = rv;
      if (rv > maxV) maxV = rv;
    }

    var scale = niceTicks(minV, maxV, 4);
    var padLeft = Math.min(Math.floor(w * 0.42), Math.max(72, Math.ceil(maxCatLen * 7.2) + 12));
    var padRight = Math.min(110, Math.max(54, Math.ceil(maxValLen * 7.4) + 14));
    var padTop = spec.referenceLine && spec.referenceLine.label ? 22 : 10;
    var padBottom = 10;
    var plotW = Math.max(60, w - padLeft - padRight);
    var plotH = Math.max(40, h - padTop - padBottom);
    var span = (scale.max - scale.min) || 1;

    function xPos(val) {
      return padLeft + ((val - scale.min) / span) * plotW;
    }

    var xZero = xPos(0);
    var rowH = plotH / Math.max(1, n);
    var barH = Math.max(12, Math.min(22, rowH * 0.64));
    var maxChars = Math.max(5, Math.floor((padLeft - 10) / 7.2));

    var out = [];
    out.push('<line x1="' + xZero.toFixed(1) + '" y1="' + padTop + '" x2="' + xZero.toFixed(1) + '" y2="' + (h - padBottom) + '" stroke="var(--vk-border-strong)" stroke-width="1.25" />');

    for (var j = 0; j < n; j++) {
      var val = Number(vals[j] || 0);
      var cy = padTop + rowH * (j + 0.5);
      var by = cy - barH / 2;
      var xv = xPos(val);
      var bx = val >= 0 ? xZero : xv;
      var bw = Math.max(2, Math.abs(xv - xZero));
      var cat = categories[j] != null ? String(categories[j]) : String(j + 1);
      var formatted = formatNum(val, spec.unit, spec.signed);

      out.push('<text x="' + (padLeft - 8) + '" y="' + (cy + 4).toFixed(1) + '" text-anchor="end" font-size="12" font-family="var(--vk-font-sans)" fill="var(--vk-fg-muted)">' + esc(trunc(cat, maxChars)) + "</text>");
      out.push('<rect x="' + bx.toFixed(1) + '" y="' + by.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + barH.toFixed(1) + '" rx="3" fill="' + esc(color) + '" />');

      var valX = val >= 0 ? (bx + bw + 6) : (bx - 6);
      var anchor = val >= 0 ? "start" : "end";
      out.push('<text x="' + valX.toFixed(1) + '" y="' + (cy + 4).toFixed(1) + '" text-anchor="' + anchor + '" font-size="12" font-family="var(--vk-font-mono)" style="font-variant-numeric:tabular-nums" fill="var(--vk-fg)">' + esc(formatted) + "</text>");
    }

    if (spec.referenceLine && isFinite(Number(spec.referenceLine.value))) {
      var refX = xPos(Number(spec.referenceLine.value));
      out.push(svgRefLineVertical(refX.toFixed(1), padTop, h - padBottom, spec.referenceLine.label || formatNum(spec.referenceLine.value, spec.unit, spec.signed)));
    }

    svg.innerHTML = out.join("");
  }

  function drawGrouped(svg, w, h, spec, categories, series, readoutEl) {
    var n = categories.length;
    var sCount = series.length || 1;
    var minV = 0;
    var maxV = 0;
    series.forEach(function (s) {
      (s.values || []).forEach(function (raw) {
        var v = Number(raw || 0);
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      });
    });
    if (spec.referenceLine && isFinite(Number(spec.referenceLine.value))) {
      var rv = Number(spec.referenceLine.value);
      if (rv < minV) minV = rv;
      if (rv > maxV) maxV = rv;
    }

    var scale = niceTicks(minV, maxV, 4);
    var padTop = 24;
    var padBottom = 30;
    var padLeft = 48;
    var padRight = 10;
    var plotW = Math.max(40, w - padLeft - padRight);
    var plotH = Math.max(40, h - padTop - padBottom);
    var span = (scale.max - scale.min) || 1;

    function yPos(val) {
      return padTop + ((scale.max - val) / span) * plotH;
    }

    var yZero = yPos(0);
    var groupW = plotW / Math.max(1, n);
    var innerW = groupW * 0.76;
    var gap = 2;
    var barW = Math.max(4, (innerW - gap * (sCount - 1)) / sCount);
    var tickStep = computeTickStep(n, plotW, categories);
    var maxLabelChars = Math.max(4, Math.floor((groupW * tickStep - 6) / 7));

    var out = [];
    scale.ticks.forEach(function (t) {
      var gy = yPos(t);
      out.push('<line x1="' + padLeft + '" y1="' + gy.toFixed(1) + '" x2="' + (w - padRight) + '" y2="' + gy.toFixed(1) + '" stroke="var(--vk-hairline)" stroke-width="1" />');
      out.push('<text x="' + (padLeft - 6) + '" y="' + (gy + 4).toFixed(1) + '" text-anchor="end" font-size="12" font-family="var(--vk-font-mono)" style="font-variant-numeric:tabular-nums" fill="var(--vk-fg-muted)">' + esc(formatNum(t, "", false)) + "</text>");
    });

    out.push('<line x1="' + padLeft + '" y1="' + yZero.toFixed(1) + '" x2="' + (w - padRight) + '" y2="' + yZero.toFixed(1) + '" stroke="var(--vk-border-strong)" stroke-width="1.25" />');

    for (var i = 0; i < n; i++) {
      var gx = padLeft + groupW * i;
      var startX = gx + (groupW - (barW * sCount + gap * (sCount - 1))) / 2;
      for (var si = 0; si < sCount; si++) {
        var val = Number((series[si].values && series[si].values[i]) || 0);
        var bx = startX + si * (barW + gap);
        var yv = yPos(val);
        var by = val >= 0 ? yv : yZero;
        var bh = Math.max(1, Math.abs(yv - yZero));
        out.push('<rect x="' + bx.toFixed(1) + '" y="' + by.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="2" fill="' + esc(seriesColor(series[si], si)) + '" />');
        if (barW >= 28) {
          var ly = val >= 0 ? (by - 5) : (by + bh + 13);
          out.push('<text x="' + (bx + barW / 2).toFixed(1) + '" y="' + ly.toFixed(1) + '" text-anchor="middle" font-size="12" font-family="var(--vk-font-mono)" style="font-variant-numeric:tabular-nums" fill="var(--vk-fg)">' + esc(formatNum(val, spec.unit, spec.signed)) + "</text>");
        }
      }
      if (i % tickStep === 0) {
        out.push('<text x="' + (gx + groupW / 2).toFixed(1) + '" y="' + (h - 8) + '" text-anchor="middle" font-size="12" font-family="var(--vk-font-sans)" fill="var(--vk-fg-muted)">' + esc(trunc(categories[i], maxLabelChars)) + "</text>");
      }
      // Hit overlay for interactive readout
      out.push('<rect x="' + gx.toFixed(1) + '" y="' + padTop + '" width="' + groupW.toFixed(1) + '" height="' + plotH + '" fill="transparent" tabindex="0" data-cat-idx="' + i + '" aria-label="' + esc(categories[i]) + '" />');
    }

    if (spec.referenceLine && isFinite(Number(spec.referenceLine.value))) {
      out.push(svgRefLineHorizontal(yPos(Number(spec.referenceLine.value)).toFixed(1), padLeft, w - padRight, spec.referenceLine.label || formatNum(spec.referenceLine.value, spec.unit, spec.signed)));
    }

    svg.innerHTML = out.join("");
    bindCategoryReadout(svg, readoutEl, categories, series, spec, false);
  }

  function drawStacked(svg, w, h, spec, categories, series, readoutEl) {
    var n = categories.length;
    var sCount = series.length || 1;
    var minV = 0;
    var maxV = 0;
    var posTotals = [];
    var negTotals = [];

    for (var i = 0; i < n; i++) {
      var pSum = 0;
      var nSum = 0;
      for (var si = 0; si < sCount; si++) {
        var v = Number((series[si].values && series[si].values[i]) || 0);
        if (v >= 0) pSum += v;
        else nSum += v;
      }
      posTotals.push(pSum);
      negTotals.push(nSum);
      if (pSum > maxV) maxV = pSum;
      if (nSum < minV) minV = nSum;
    }
    if (spec.referenceLine && isFinite(Number(spec.referenceLine.value))) {
      var rv = Number(spec.referenceLine.value);
      if (rv < minV) minV = rv;
      if (rv > maxV) maxV = rv;
    }

    var scale = niceTicks(minV, maxV, 4);
    var padTop = 26;
    var padBottom = 30;
    var padLeft = 48;
    var padRight = 10;
    var plotW = Math.max(40, w - padLeft - padRight);
    var plotH = Math.max(40, h - padTop - padBottom);
    var span = (scale.max - scale.min) || 1;

    function yPos(val) {
      return padTop + ((scale.max - val) / span) * plotH;
    }

    var yZero = yPos(0);
    var slotW = plotW / Math.max(1, n);
    var barW = Math.max(8, Math.min(48, slotW * 0.62));
    var tickStep = computeTickStep(n, plotW, categories);
    var maxLabelChars = Math.max(4, Math.floor((slotW * tickStep - 6) / 7));

    var out = [];
    scale.ticks.forEach(function (t) {
      var gy = yPos(t);
      out.push('<line x1="' + padLeft + '" y1="' + gy.toFixed(1) + '" x2="' + (w - padRight) + '" y2="' + gy.toFixed(1) + '" stroke="var(--vk-hairline)" stroke-width="1" />');
      out.push('<text x="' + (padLeft - 6) + '" y="' + (gy + 4).toFixed(1) + '" text-anchor="end" font-size="12" font-family="var(--vk-font-mono)" style="font-variant-numeric:tabular-nums" fill="var(--vk-fg-muted)">' + esc(formatNum(t, "", false)) + "</text>");
    });
    out.push('<line x1="' + padLeft + '" y1="' + yZero.toFixed(1) + '" x2="' + (w - padRight) + '" y2="' + yZero.toFixed(1) + '" stroke="var(--vk-border-strong)" stroke-width="1.25" />');

    for (var ci = 0; ci < n; ci++) {
      var cx = padLeft + slotW * (ci + 0.5);
      var bx = cx - barW / 2;
      var posBase = 0;
      var negBase = 0;

      for (var k = 0; k < sCount; k++) {
        var val = Number((series[k].values && series[k].values[ci]) || 0);
        if (val === 0) continue;
        var yTop, yBot;
        if (val > 0) {
          yTop = yPos(posBase + val);
          yBot = yPos(posBase);
          posBase += val;
        } else {
          yTop = yPos(negBase);
          yBot = yPos(negBase + val);
          negBase += val;
        }
        var bh = Math.max(1, yBot - yTop);
        out.push('<rect x="' + bx.toFixed(1) + '" y="' + yTop.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="1.5" fill="' + esc(seriesColor(series[k], k)) + '" />');
      }

      if (slotW >= 38 && posTotals[ci] > 0) {
        out.push('<text x="' + cx.toFixed(1) + '" y="' + (yPos(posTotals[ci]) - 6).toFixed(1) + '" text-anchor="middle" font-size="12" font-family="var(--vk-font-mono)" style="font-variant-numeric:tabular-nums" fill="var(--vk-fg)">' + esc(formatNum(posTotals[ci], spec.unit, spec.signed)) + "</text>");
      }

      if (ci % tickStep === 0) {
        out.push('<text x="' + cx.toFixed(1) + '" y="' + (h - 8) + '" text-anchor="middle" font-size="12" font-family="var(--vk-font-sans)" fill="var(--vk-fg-muted)">' + esc(trunc(categories[ci], maxLabelChars)) + "</text>");
      }

      out.push('<rect x="' + (padLeft + slotW * ci).toFixed(1) + '" y="' + padTop + '" width="' + slotW.toFixed(1) + '" height="' + plotH + '" fill="transparent" tabindex="0" data-cat-idx="' + ci + '" aria-label="' + esc(categories[ci]) + '" />');
    }

    if (spec.referenceLine && isFinite(Number(spec.referenceLine.value))) {
      out.push(svgRefLineHorizontal(yPos(Number(spec.referenceLine.value)).toFixed(1), padLeft, w - padRight, spec.referenceLine.label || formatNum(spec.referenceLine.value, spec.unit, spec.signed)));
    }

    svg.innerHTML = out.join("");
    bindCategoryReadout(svg, readoutEl, categories, series, spec, true);
  }

  function bindCategoryReadout(svg, readoutEl, categories, series, spec, includeTotal) {
    if (!readoutEl || !categories.length) return;
    function show(idx) {
      var parts = series.map(function (s) {
        var v = Number((s.values && s.values[idx]) || 0);
        return (s.name ? s.name + ": " : "") + formatNum(v, spec.unit, spec.signed);
      });
      if (includeTotal && series.length > 1) {
        var sum = series.reduce(function (acc, s) { return acc + Number((s.values && s.values[idx]) || 0); }, 0);
        parts.push("Total: " + formatNum(sum, spec.unit, spec.signed));
      }
      readoutEl.textContent = (categories[idx] || (idx + 1)) + " \u2014 " + parts.join(" \u00b7 ");
    }
    show(categories.length - 1);
    svg.querySelectorAll("[data-cat-idx]").forEach(function (hit) {
      var idx = Number(hit.getAttribute("data-cat-idx"));
      hit.addEventListener("mouseenter", function () { show(idx); });
      hit.addEventListener("focus", function () { show(idx); });
      hit.addEventListener("click", function () { show(idx); });
    });
  }

  function drawLineOrArea(svg, w, h, spec, categories, series, readoutEl) {
    var isArea = spec.type === "area";
    var n = categories.length;
    if (!n) {
      series.forEach(function (s) { if ((s.values || []).length > n) n = s.values.length; });
    }
    var minV = Infinity;
    var maxV = -Infinity;
    series.forEach(function (s) {
      (s.values || []).forEach(function (raw) {
        var v = Number(raw);
        if (!isFinite(v)) return;
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      });
    });
    if (spec.referenceLine && isFinite(Number(spec.referenceLine.value))) {
      var rv = Number(spec.referenceLine.value);
      if (rv < minV) minV = rv;
      if (rv > maxV) maxV = rv;
    }
    if (!isFinite(minV)) { minV = 0; maxV = 10; }
    if (isArea && minV > 0) minV = 0;

    var scale = niceTicks(minV, maxV, 4);
    var padTop = 18;
    var padBottom = 30;
    var padLeft = 52;
    var padRight = 16;
    var plotW = Math.max(40, w - padLeft - padRight);
    var plotH = Math.max(40, h - padTop - padBottom);
    var span = (scale.max - scale.min) || 1;

    function xPos(i) {
      return n <= 1 ? padLeft + plotW / 2 : padLeft + (i / (n - 1)) * plotW;
    }
    function yPos(val) {
      return padTop + ((scale.max - val) / span) * plotH;
    }

    var baseY = yPos(Math.max(scale.min, Math.min(scale.max, 0)));
    var tickStep = computeTickStep(n, plotW, categories);
    var maxLabelChars = Math.max(4, Math.floor((plotW / Math.max(1, Math.ceil(n / tickStep)) - 6) / 7));

    var out = [];
    // Gridlines + Y-axis labels
    scale.ticks.forEach(function (t) {
      var gy = yPos(t);
      out.push('<line x1="' + padLeft + '" y1="' + gy.toFixed(1) + '" x2="' + (w - padRight) + '" y2="' + gy.toFixed(1) + '" stroke="var(--vk-hairline)" stroke-width="1" />');
      out.push('<text x="' + (padLeft - 8) + '" y="' + (gy + 4).toFixed(1) + '" text-anchor="end" font-size="12" font-family="var(--vk-font-mono)" style="font-variant-numeric:tabular-nums" fill="var(--vk-fg-muted)">' + esc(formatNum(t, "", false)) + "</text>");
    });

    // Reference line
    if (spec.referenceLine && isFinite(Number(spec.referenceLine.value))) {
      var refY = yPos(Number(spec.referenceLine.value));
      out.push(svgRefLineHorizontal(refY.toFixed(1), padLeft, w - padRight, spec.referenceLine.label || formatNum(spec.referenceLine.value, spec.unit, spec.signed)));
    }

    // Active hover vertical guide line
    out.push('<line class="vk-chart-guide" x1="0" y1="' + padTop + '" x2="0" y2="' + (padTop + plotH) + '" stroke="var(--vk-border-strong)" stroke-width="1" stroke-dasharray="3 3" opacity="0" />');

    // Area fills first so lines sit cleanly on top
    if (isArea) {
      series.forEach(function (s, si) {
        var vals = s.values || [];
        var pts = [];
        for (var i = 0; i < vals.length; i++) {
          var v = Number(vals[i]);
          if (!isFinite(v)) continue;
          pts.push(xPos(i).toFixed(1) + "," + yPos(v).toFixed(1));
        }
        if (pts.length >= 2) {
          var firstX = xPos(0).toFixed(1);
          var lastX = xPos(vals.length - 1).toFixed(1);
          var poly = firstX + "," + baseY.toFixed(1) + " " + pts.join(" ") + " " + lastX + "," + baseY.toFixed(1);
          out.push('<polygon points="' + poly + '" fill="' + esc(seriesColor(s, si)) + '" fill-opacity="0.16" />');
        }
      });
    }

    // Polylines + point circles
    series.forEach(function (s, si) {
      var col = seriesColor(s, si);
      var vals = s.values || [];
      var pts = [];
      for (var i = 0; i < vals.length; i++) {
        var v = Number(vals[i]);
        if (!isFinite(v)) continue;
        pts.push(xPos(i).toFixed(1) + "," + yPos(v).toFixed(1));
      }
      if (pts.length >= 2) {
        out.push('<polyline fill="none" stroke="' + esc(col) + '" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" points="' + pts.join(" ") + '" />');
      }
      for (var j = 0; j < vals.length; j++) {
        var vj = Number(vals[j]);
        if (!isFinite(vj)) continue;
        out.push('<circle class="vk-pt" data-pt-idx="' + j + '" cx="' + xPos(j).toFixed(1) + '" cy="' + yPos(vj).toFixed(1) + '" r="3.5" fill="var(--vk-surface)" stroke="' + esc(col) + '" stroke-width="2" />');
      }
    });

    // X-axis category labels
    for (var ci = 0; ci < n; ci++) {
      if (ci % tickStep === 0 || (ci === n - 1 && n > 1 && (ci % tickStep) >= Math.ceil(tickStep * 0.6))) {
        var anchor = ci === 0 ? "start" : ci === n - 1 ? "end" : "middle";
        out.push('<text x="' + xPos(ci).toFixed(1) + '" y="' + (h - 8) + '" text-anchor="' + anchor + '" font-size="12" font-family="var(--vk-font-sans)" fill="var(--vk-fg-muted)">' + esc(trunc(categories[ci] != null ? categories[ci] : (ci + 1), maxLabelChars)) + "</text>");
      }
    }

    // Interactive focus/hover columns
    var hitW = n <= 1 ? plotW : plotW / (n - 1);
    for (var hi = 0; hi < n; hi++) {
      var hx = Math.max(padLeft, xPos(hi) - hitW / 2);
      var hw = Math.min(w - padRight - hx, hi === 0 || hi === n - 1 ? hitW / 2 : hitW);
      if (n === 1) { hx = padLeft; hw = plotW; }
      var catLabel = categories[hi] != null ? String(categories[hi]) : String(hi + 1);
      out.push('<rect x="' + hx.toFixed(1) + '" y="' + padTop + '" width="' + Math.max(8, hw).toFixed(1) + '" height="' + plotH + '" fill="transparent" tabindex="0" data-hit-idx="' + hi + '" aria-label="Inspect ' + esc(catLabel) + '" style="cursor:crosshair" />');
    }

    svg.innerHTML = out.join("");

    var guide = svg.querySelector(".vk-chart-guide");
    function selectIdx(idx) {
      if (guide) {
        var gx = xPos(idx).toFixed(1);
        guide.setAttribute("x1", gx);
        guide.setAttribute("x2", gx);
        guide.setAttribute("opacity", "1");
      }
      svg.querySelectorAll(".vk-pt").forEach(function (c) {
        c.setAttribute("r", Number(c.getAttribute("data-pt-idx")) === idx ? "5" : "3.5");
      });
      if (readoutEl) {
        var cat = categories[idx] != null ? String(categories[idx]) : String(idx + 1);
        var parts = series.map(function (s) {
          var v = Number((s.values && s.values[idx]) || 0);
          return (s.name ? s.name + ": " : "") + formatNum(v, spec.unit, spec.signed);
        });
        readoutEl.textContent = cat + " \u2014 " + parts.join(" \u00b7 ");
      }
    }

    if (n > 0) selectIdx(n - 1);

    svg.querySelectorAll("[data-hit-idx]").forEach(function (hit) {
      var idx = Number(hit.getAttribute("data-hit-idx"));
      hit.addEventListener("mouseenter", function () { selectIdx(idx); });
      hit.addEventListener("focus", function () { selectIdx(idx); });
      hit.addEventListener("click", function () { selectIdx(idx); });
    });
  }

  function drawWaterfall(svg, w, h, spec, categories, series) {
    var s = series[0] || { name: "", values: [] };
    var rawVals = s.values || [];
    var n = Math.max(categories.length, rawVals.length);
    if (!n) return;

    var totalsSet = {};
    if (Array.isArray(spec.totals)) {
      spec.totals.forEach(function (ti) { totalsSet[ti] = true; });
    }

    var bars = [];
    var running = 0;
    for (var i = 0; i < n; i++) {
      var v = Number(rawVals[i] || 0);
      var label = categories[i] != null ? String(categories[i]) : String(i + 1);
      var isFirst = i === 0;
      var isLastExplicitTotal = (i === n - 1 && n >= 2 && (totalsSet[i] || Math.abs(v - running) < 1e-6));
      var isTotal = isFirst || isLastExplicitTotal || Boolean(totalsSet[i]);

      if (isFirst) {
        running = v;
        bars.push({ label: label, start: 0, end: v, value: v, kind: "total" });
      } else if (isTotal) {
        bars.push({ label: label, start: 0, end: v, value: v, kind: "total" });
        running = v;
      } else {
        var next = running + v;
        bars.push({ label: label, start: running, end: next, value: v, kind: v >= 0 ? "pos" : "neg" });
        running = next;
      }
    }

    // If the last bar wasn't a closing total, append one automatically
    if (bars.length >= 2 && bars[bars.length - 1].kind !== "total") {
      bars.push({ label: "Total", start: 0, end: running, value: running, kind: "total" });
    }

    var minV = 0;
    var maxV = 0;
    bars.forEach(function (b) {
      if (b.start < minV) minV = b.start;
      if (b.end < minV) minV = b.end;
      if (b.start > maxV) maxV = b.start;
      if (b.end > maxV) maxV = b.end;
    });

    var scale = niceTicks(minV, maxV, 4);
    var padTop = 26;
    var padBottom = 30;
    var padLeft = 10;
    var padRight = 10;
    var plotW = Math.max(40, w - padLeft - padRight);
    var plotH = Math.max(40, h - padTop - padBottom);
    var span = (scale.max - scale.min) || 1;

    function yPos(val) {
      return padTop + ((scale.max - val) / span) * plotH;
    }

    var yZero = yPos(0);
    var count = bars.length;
    var slotW = plotW / count;
    var barW = Math.max(8, Math.min(48, slotW * 0.6));
    var labels = bars.map(function (b) { return b.label; });
    var tickStep = computeTickStep(count, plotW, labels);
    var maxLabelChars = Math.max(4, Math.floor((slotW * tickStep - 6) / 7));

    var out = [];
    out.push('<line x1="' + padLeft + '" y1="' + yZero.toFixed(1) + '" x2="' + (w - padRight) + '" y2="' + yZero.toFixed(1) + '" stroke="var(--vk-border-strong)" stroke-width="1.25" />');

    for (var j = 0; j < count; j++) {
      var b = bars[j];
      var cx = padLeft + slotW * (j + 0.5);
      var bx = cx - barW / 2;
      var y1 = yPos(Math.max(b.start, b.end));
      var y2 = yPos(Math.min(b.start, b.end));
      var bh = Math.max(2, y2 - y1);
      var fill = b.kind === "total" ? "var(--vk-chart-1)" : b.kind === "pos" ? "var(--vk-success)" : "var(--vk-danger)";

      // Connector hairline from previous bar's end to this bar
      if (j > 0) {
        var prevCx = padLeft + slotW * (j - 0.5);
        var connY = yPos(bars[j - 1].end);
        out.push('<line x1="' + (prevCx + barW / 2).toFixed(1) + '" y1="' + connY.toFixed(1) + '" x2="' + bx.toFixed(1) + '" y2="' + connY.toFixed(1) + '" stroke="var(--vk-border-strong)" stroke-width="1" stroke-dasharray="2 2" />');
      }

      out.push('<rect x="' + bx.toFixed(1) + '" y="' + y1.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="3" fill="' + fill + '" />');

      if (slotW >= 34) {
        var isSigned = b.kind !== "total";
        var formatted = formatNum(b.value, spec.unit, isSigned);
        var ly = b.value >= 0 ? (y1 - 6) : (y2 + 14);
        out.push('<text x="' + cx.toFixed(1) + '" y="' + ly.toFixed(1) + '" text-anchor="middle" font-size="12" font-family="var(--vk-font-mono)" style="font-variant-numeric:tabular-nums" fill="var(--vk-fg)">' + esc(formatted) + "</text>");
      }

      if (j % tickStep === 0) {
        out.push('<text x="' + cx.toFixed(1) + '" y="' + (h - 8) + '" text-anchor="middle" font-size="12" font-family="var(--vk-font-sans)" fill="var(--vk-fg-muted)">' + esc(trunc(b.label, maxLabelChars)) + "</text>");
      }
    }

    svg.innerHTML = out.join("");
  }

  function drawSparkline(svg, w, h, spec, series) {
    var s = series[0] || { name: "", values: [] };
    var vals = (s.values || []).map(Number).filter(isFinite);
    if (!vals.length) return;
    var col = seriesColor(s, 0);

    var minV = Math.min.apply(null, vals);
    var maxV = Math.max.apply(null, vals);
    var span = (maxV - minV) || 1;
    var padX = 6;
    var padY = 6;
    var plotW = Math.max(20, w - padX * 2);
    var plotH = Math.max(12, h - padY * 2);

    var pts = vals.map(function (v, i) {
      var x = vals.length === 1 ? padX + plotW / 2 : padX + (i / (vals.length - 1)) * plotW;
      var y = padY + ((maxV - v) / span) * plotH;
      return { x: x, y: y };
    });

    var polyStr = pts.map(function (p) { return p.x.toFixed(1) + "," + p.y.toFixed(1); }).join(" ");
    var areaStr = pts[0].x.toFixed(1) + "," + (padY + plotH).toFixed(1) + " " + polyStr + " " + pts[pts.length - 1].x.toFixed(1) + "," + (padY + plotH).toFixed(1);

    var out = [];
    if (pts.length >= 2) {
      out.push('<polygon points="' + areaStr + '" fill="' + esc(col) + '" fill-opacity="0.14" />');
      out.push('<polyline fill="none" stroke="' + esc(col) + '" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" points="' + polyStr + '" />');
    }
    var first = pts[0];
    var last = pts[pts.length - 1];
    out.push('<circle cx="' + first.x.toFixed(1) + '" cy="' + first.y.toFixed(1) + '" r="3" fill="var(--vk-surface)" stroke="' + esc(col) + '" stroke-width="1.8" />');
    out.push('<circle cx="' + last.x.toFixed(1) + '" cy="' + last.y.toFixed(1) + '" r="3.5" fill="' + esc(col) + '" />');
    svg.innerHTML = out.join("");
  }

  function renderChart(el, specOverride) {
    if (!el) return;
    var spec = specOverride || (window.VK.readSpec ? window.VK.readSpec(el, "data-vk-chart") : null);
    if (!spec || !Array.isArray(spec.series) || !spec.series.length) return;

    var type = spec.type || "bar";
    var series = spec.series;
    var maxLen = 0;
    series.forEach(function (s) {
      if (s.values && s.values.length > maxLen) maxLen = s.values.length;
    });
    var categories = Array.isArray(spec.categories) && spec.categories.length
      ? spec.categories
      : Array.from({ length: maxLen }, function (_, i) { return String(i + 1); });

    var ariaLabel = defaultAriaLabel(spec, categories, series);

    var legendHtml = "";
    if (type === "grouped" || type === "stacked" || ((type === "line" || type === "area") && series.length > 1)) {
      legendHtml = buildLegend(series.map(function (s, i) {
        return { name: s.name || ("Series " + (i + 1)), color: seriesColor(s, i) };
      }));
    } else if (type === "waterfall") {
      legendHtml = buildLegend([
        { name: "Total", color: "var(--vk-chart-1)" },
        { name: "Increase", color: "var(--vk-success)" },
        { name: "Decrease", color: "var(--vk-danger)" }
      ]);
    }

    var needsReadout = type === "line" || type === "area" || type === "grouped" || type === "stacked" || type === "bar";
    var sparkSummaryHtml = "";
    if (type === "sparkline") {
      var sv = (series[0].values || []).map(Number).filter(isFinite);
      if (sv.length >= 2) {
        var startV = sv[0];
        var endV = sv[sv.length - 1];
        var diff = endV - startV;
        var deltaCls = diff > 0 ? "vk-delta-pos" : diff < 0 ? "vk-delta-neg" : "";
        var deltaText = window.VK.formatDelta ? window.VK.formatDelta(Math.round(diff * 100) / 100, spec.unit) : formatNum(diff, spec.unit, true);
        sparkSummaryHtml = '<div class="vk-chart-readout">' +
          esc(formatNum(startV, spec.unit, spec.signed)) + " \u2192 " +
          esc(formatNum(endV, spec.unit, spec.signed)) +
          ' <span class="' + deltaCls + '">(' + esc(deltaText) + ")</span></div>";
      }
    }

    var tableHtml = buildDataTable(spec, categories, series);
    var sourceHtml = spec.source ? '<div class="vk-chart-source">' + esc(spec.source) + "</div>" : "";

    el.innerHTML =
      '<div class="vk-chart-box">' +
        legendHtml +
        '<svg role="img" aria-label="' + esc(ariaLabel) + '"></svg>' +
        (needsReadout ? '<div class="vk-chart-readout" aria-live="polite"></div>' : "") +
        sparkSummaryHtml +
      "</div>" +
      sourceHtml +
      tableHtml;

    var svg = el.querySelector("svg");
    var readoutEl = el.querySelector(".vk-chart-readout");
    if (!svg || !window.VK.fitSvg) return;

    var heightSpec;
    if (type === "hbar") {
      var minH = Math.max(110, categories.length * 34 + (spec.referenceLine && spec.referenceLine.label ? 32 : 20));
      heightSpec = spec.height ? Math.max(spec.height, minH) : minH;
    } else if (type === "sparkline") {
      heightSpec = spec.height || 44;
    } else {
      heightSpec = spec.height || 230;
    }

    window.VK.fitSvg(svg, heightSpec, function (targetSvg, w, h) {
      if (type === "bar") drawBar(targetSvg, w, h, spec, categories, series, readoutEl);
      else if (type === "hbar") drawHBar(targetSvg, w, h, spec, categories, series);
      else if (type === "grouped") drawGrouped(targetSvg, w, h, spec, categories, series, readoutEl);
      else if (type === "stacked") drawStacked(targetSvg, w, h, spec, categories, series, readoutEl);
      else if (type === "line" || type === "area") drawLineOrArea(targetSvg, w, h, spec, categories, series, readoutEl);
      else if (type === "waterfall") drawWaterfall(targetSvg, w, h, spec, categories, series);
      else if (type === "sparkline") drawSparkline(targetSvg, w, h, spec, series);
      else drawBar(targetSvg, w, h, spec, categories, series, readoutEl);
    });
  }

  function hydrateAll() {
    document.querySelectorAll("[data-vk-chart]").forEach(function (el) {
      renderChart(el);
    });
  }

  window.VK.renderChart = renderChart;

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", hydrateAll);
  } else {
    hydrateAll();
  }
})();
