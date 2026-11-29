/* Visual Kit v2 FSM runtime: declarative interactive finite-state machine with
 * responsive circular/grid SVG layout (>= 12px text), curved Bezier transitions,
 * self-loops, legal/disabled event triggers, undo/reset, inspector, and trace log. */
window.VK = window.VK || {};

(function initFsmRuntime() {
  var SVG_NS = "http://www.w3.org/2000/svg";
  var instanceCounter = 0;

  function esc(s) {
    return window.VK && typeof window.VK.esc === "function"
      ? window.VK.esc(s)
      : String(s == null ? "" : s)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;");
  }

  function svgEl(tag, attrs, text) {
    var el = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      var keys = Object.keys(attrs);
      for (var i = 0; i < keys.length; i++) {
        if (attrs[keys[i]] != null) {
          el.setAttribute(keys[i], String(attrs[keys[i]]));
        }
      }
    }
    if (text != null) el.textContent = String(text);
    return el;
  }

  function truncate(str, maxChars) {
    var s = String(str == null ? "" : str);
    if (maxChars < 4) return s.slice(0, Math.max(1, maxChars));
    return s.length > maxChars ? s.slice(0, maxChars - 1) + "\u2026" : s;
  }

  function toneColor(tone) {
    if (tone === "ok") return "var(--vk-success)";
    if (tone === "warn") return "var(--vk-warn)";
    if (tone === "danger") return "var(--vk-danger)";
    return "var(--vk-border-strong)";
  }

  function toneFill(tone) {
    if (tone === "ok") return "var(--vk-success-tint)";
    if (tone === "warn") return "var(--vk-warn-tint)";
    if (tone === "danger") return "var(--vk-danger-tint)";
    return "var(--vk-surface)";
  }

  function badgeClass(tone) {
    if (tone === "ok") return "vk-badge vk-badge-ok";
    if (tone === "warn") return "vk-badge vk-badge-warn";
    if (tone === "danger") return "vk-badge vk-badge-danger";
    return "vk-badge";
  }

  /* Intersect ray from box center (cx, cy) toward (tx, ty) with box boundary (+ pad). */
  function rectEdgePoint(box, tx, ty, pad) {
    var cx = box.cx;
    var cy = box.cy;
    var dx = tx - cx;
    var dy = ty - cy;
    if (Math.abs(dx) < 0.001 && Math.abs(dy) < 0.001) {
      return { x: cx, y: cy };
    }
    var hw = box.w / 2 + (pad || 0);
    var hh = box.h / 2 + (pad || 0);
    var sx = Math.abs(dx) > 0.001 ? hw / Math.abs(dx) : Infinity;
    var sy = Math.abs(dy) > 0.001 ? hh / Math.abs(dy) : Infinity;
    var t = Math.min(sx, sy);
    return { x: cx + dx * t, y: cy + dy * t };
  }

  function renderFsm(container, specOverride) {
    if (!container) return;
    var spec = specOverride || (window.VK.readSpec ? window.VK.readSpec(container, "data-vk-fsm") : null);
    if (!spec || !Array.isArray(spec.states) || !spec.states.length) return;

    var states = spec.states;
    var transitions = Array.isArray(spec.transitions) ? spec.transitions : [];
    var stateMap = {};
    var i;
    for (i = 0; i < states.length; i++) {
      stateMap[states[i].id] = states[i];
    }

    var initialId = stateMap[spec.initial] ? spec.initial : states[0].id;

    /* Collect unique event names in declaration order */
    var eventNames = [];
    var seenEvents = {};
    for (i = 0; i < transitions.length; i++) {
      var evName = transitions[i].event;
      if (evName && !seenEvents[evName]) {
        seenEvents[evName] = true;
        eventNames.push(evName);
      }
    }

    var uid = "vk-fsm-" + (++instanceCounter);
    var vm = {
      current: initialId,
      history: [], /* [{ from, to, event, guard, action, trIndex }] */
      lastTrIndex: -1
    };

    container.innerHTML = "";
    container.setAttribute("data-vk-hydrated", "true");

    /* Toolbar: current state badge + event triggers + Undo/Reset */
    var toolbar = document.createElement("div");
    toolbar.className = "vk-toolbar";

    var eventGroup = document.createElement("div");
    eventGroup.className = "vk-toolbar-group";
    eventGroup.setAttribute("role", "group");
    eventGroup.setAttribute("aria-label", "Trigger state machine events");

    var stateBadge = document.createElement("span");
    stateBadge.className = "vk-badge";
    stateBadge.setAttribute("aria-live", "polite");
    eventGroup.appendChild(stateBadge);

    var eventBtnMap = {};
    for (i = 0; i < eventNames.length; i++) {
      var eBtn = document.createElement("button");
      eBtn.type = "button";
      eBtn.className = "vk-chip";
      eBtn.setAttribute("data-vk-event", eventNames[i]);
      eBtn.textContent = eventNames[i];
      eventGroup.appendChild(eBtn);
      eventBtnMap[eventNames[i]] = eBtn;
    }

    var actionGroup = document.createElement("div");
    actionGroup.className = "vk-toolbar-group";

    var undoBtn = document.createElement("button");
    undoBtn.type = "button";
    undoBtn.className = "vk-btn";
    undoBtn.textContent = "Undo";

    var resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "vk-btn";
    resetBtn.textContent = "Reset";

    actionGroup.appendChild(undoBtn);
    actionGroup.appendChild(resetBtn);

    toolbar.appendChild(eventGroup);
    toolbar.appendChild(actionGroup);
    container.appendChild(toolbar);

    /* Canvas + SVG */
    var canvas = document.createElement("div");
    canvas.className = "vk-canvas";
    var svg = svgEl("svg", {
      role: "img",
      "aria-label": spec.ariaLabel || ("Finite state machine with " + states.length + " states and " + transitions.length + " transitions")
    });
    canvas.appendChild(svg);
    container.appendChild(canvas);

    /* Inspector bar */
    var inspector = document.createElement("div");
    inspector.className = "vk-inspector-bar";
    inspector.setAttribute("aria-live", "polite");
    container.appendChild(inspector);

    /* Trace log */
    var traceEl = document.createElement("div");
    traceEl.className = "vk-trace";
    traceEl.setAttribute("aria-label", "Transition trace history");
    container.appendChild(traceEl);

    function findLegalTransition(eventName) {
      for (var t = 0; t < transitions.length; t++) {
        if (transitions[t].from === vm.current && transitions[t].event === eventName) {
          return { tr: transitions[t], index: t };
        }
      }
      return null;
    }

    function computeLayout(w) {
      var n = states.length;
      var wide = w >= 500;
      var pos = {};
      var totalH = 220;
      var nodeH = 42;

      if (wide && n >= 3 && n <= 6) {
        /* Clean elliptical layout starting at left so flow reads clockwise */
        var nodeW = Math.min(144, Math.max(106, Math.floor((w - 80) / Math.min(n, 4))));
        var rx = Math.max(110, Math.min(w / 2 - nodeW / 2 - 28, 220));
        var ry = Math.min(110, 74 + n * 7);
        var centerX = w / 2;
        var centerY = ry + nodeH / 2 + 44;
        totalH = Math.ceil(centerY + ry + nodeH / 2 + 34);

        for (var k = 0; k < n; k++) {
          var angle = Math.PI + (2 * Math.PI * k) / n;
          var cx = centerX + rx * Math.cos(angle);
          var cy = centerY + ry * Math.sin(angle);
          pos[states[k].id] = {
            cx: cx,
            cy: cy,
            x: cx - nodeW / 2,
            y: cy - nodeH / 2,
            w: nodeW,
            h: nodeH
          };
        }
      } else {
        /* 2-column (narrow) or 3-column (wide) grid with generous space for curves + labels */
        var cols = wide ? Math.min(3, n) : Math.min(2, n);
        var rows = Math.ceil(n / cols);
        var padX = wide ? 24 : 14;
        var colGap = wide ? 54 : 34;
        var rowGap = 76;
        var padTop = 44;
        var padBottom = 32;
        var nW = Math.min(156, Math.max(96, Math.floor((w - padX * 2 - (cols - 1) * colGap) / cols)));

        for (var idx = 0; idx < n; idx++) {
          var r = Math.floor(idx / cols);
          var c = idx % cols;
          var itemsInRow = r === rows - 1 ? n - r * cols : cols;
          var rowW = itemsInRow * nW + Math.max(0, itemsInRow - 1) * colGap;
          var startX = Math.max(padX, Math.floor((w - rowW) / 2));
          var x = startX + c * (nW + colGap);
          var y = padTop + r * (nodeH + rowGap);
          pos[states[idx].id] = {
            cx: x + nW / 2,
            cy: y + nodeH / 2,
            x: x,
            y: y,
            w: nW,
            h: nodeH
          };
        }
        totalH = padTop + rows * nodeH + Math.max(0, rows - 1) * rowGap + padBottom;
      }

      return { pos: pos, height: totalH, wide: wide };
    }

    function addMarkers(defs) {
      var variants = [
        { id: "default", color: "var(--vk-border-strong)" },
        { id: "accent", color: "var(--vk-accent)" },
        { id: "dim", color: "var(--vk-hairline)" }
      ];
      for (var v = 0; v < variants.length; v++) {
        var mk = svgEl("marker", {
          id: uid + "-arr-" + variants[v].id,
          viewBox: "0 0 10 10",
          refX: "8.5",
          refY: "5",
          markerWidth: "7",
          markerHeight: "7",
          orient: "auto-start-reverse"
        });
        mk.appendChild(svgEl("path", {
          d: "M 1 1.5 L 9 5 L 1 8.5 z",
          fill: variants[v].color
        }));
        defs.appendChild(mk);
      }
    }

    function syncUi() {
      var curState = stateMap[vm.current] || states[0];
      stateBadge.className = badgeClass(curState.tone);
      stateBadge.textContent = "State: " + (curState.label || curState.id);

      /* Update event buttons: legal vs disabled */
      for (var ei = 0; ei < eventNames.length; ei++) {
        var ev = eventNames[ei];
        var btn = eventBtnMap[ev];
        var hit = findLegalTransition(ev);
        if (hit) {
          btn.disabled = false;
          btn.setAttribute("data-legal", "true");
        } else {
          btn.disabled = true;
          btn.removeAttribute("data-legal");
        }
      }

      undoBtn.disabled = vm.history.length === 0;
      resetBtn.disabled = vm.history.length === 0 && vm.current === initialId;

      /* Inspector bar */
      var leftParts = ['<strong>' + esc(curState.label || curState.id) + "</strong>"];
      if (curState.terminal) {
        leftParts.push(' <span class="vk-badge">terminal</span>');
      }
      if (curState.desc) {
        leftParts.push('<div style="margin-top:3px;color:var(--vk-fg-muted)">' + esc(curState.desc) + "</div>");
      }

      var rightParts = [];
      if (vm.history.length > 0) {
        var last = vm.history[vm.history.length - 1];
        rightParts.push('<span class="vk-badge">Last: ' + esc(last.event) + "</span>");
        if (last.guard) {
          rightParts.push('<span class="vk-code-inline">[' + esc(last.guard) + "]</span>");
        }
        if (last.action) {
          rightParts.push('<span class="vk-code-inline">/ ' + esc(last.action) + "</span>");
        }
      } else {
        rightParts.push('<span class="vk-badge">Initial state</span>');
      }

      inspector.innerHTML =
        "<div>" + leftParts.join("") + "</div>" +
        '<div class="vk-inspector-meta">' + rightParts.join("") + "</div>";

      /* Trace pills */
      var initLabel = stateMap[initialId] ? (stateMap[initialId].label || initialId) : initialId;
      var pills = ['<span class="vk-trace-step">' + esc(initLabel) + "</span>"];
      for (var h = 0; h < vm.history.length; h++) {
        var item = vm.history[h];
        var toLabel = stateMap[item.to] ? (stateMap[item.to].label || item.to) : item.to;
        pills.push('<span aria-hidden="true">\u2192</span>');
        pills.push('<span class="vk-trace-step">' + esc(item.event) + " \u2192 " + esc(toLabel) + "</span>");
      }
      traceEl.innerHTML = pills.join("");
    }

    var redrawSvg = null;

    function draw(svgNode, w) {
      var layout = computeLayout(w);
      var pos = layout.pos;

      while (svgNode.firstChild) svgNode.removeChild(svgNode.firstChild);

      var defs = svgEl("defs");
      addMarkers(defs);
      svgNode.appendChild(defs);

      var edgeLayer = svgEl("g", { "data-layer": "transitions" });
      var nodeLayer = svgEl("g", { "data-layer": "states" });
      var labelLayer = svgEl("g", { "data-layer": "labels" });
      svgNode.appendChild(edgeLayer);
      svgNode.appendChild(nodeLayer);
      svgNode.appendChild(labelLayer);

      /* Group transitions by directed pair for parallel curve offsets */
      var pairCounts = {};
      var pairSeen = {};
      var hasReverse = {};
      var ti;
      for (ti = 0; ti < transitions.length; ti++) {
        var tr0 = transitions[ti];
        var key0 = tr0.from + "->" + tr0.to;
        pairCounts[key0] = (pairCounts[key0] || 0) + 1;
        hasReverse[tr0.to + "->" + tr0.from] = true;
      }

      /* Draw transitions */
      for (ti = 0; ti < transitions.length; ti++) {
        var tr = transitions[ti];
        var a = pos[tr.from];
        var b = pos[tr.to];
        if (!a || !b) continue;

        var isLast = ti === vm.lastTrIndex;
        var isLegal = tr.from === vm.current;
        var markerKey = isLast ? "accent" : isLegal ? "default" : "dim";
        var strokeCol = isLast
          ? "var(--vk-accent)"
          : isLegal
            ? "var(--vk-border-strong)"
            : "var(--vk-hairline)";
        var opacity = isLast || isLegal ? "1" : "0.55";

        var key = tr.from + "->" + tr.to;
        var idxInPair = pairSeen[key] || 0;
        pairSeen[key] = idxInPair + 1;

        var d, mx, my;
        if (tr.from === tr.to) {
          /* Self-loop arching above the state */
          var loopLift = 28 + idxInPair * 16;
          var sx1 = a.cx + a.w * 0.22;
          var sy1 = a.y;
          var sx2 = a.cx - a.w * 0.22;
          var sy2 = a.y;
          var c1x = sx1 + 18;
          var c1y = sy1 - loopLift;
          var c2x = sx2 - 18;
          var c2y = sy2 - loopLift;
          d = "M " + sx1.toFixed(1) + " " + sy1.toFixed(1) +
            " C " + c1x.toFixed(1) + " " + c1y.toFixed(1) +
            ", " + c2x.toFixed(1) + " " + c2y.toFixed(1) +
            ", " + sx2.toFixed(1) + " " + (sy2 - 2).toFixed(1);
          mx = a.cx;
          my = sy1 - loopLift * 0.78;
        } else {
          var dx = b.cx - a.cx;
          var dy = b.cy - a.cy;
          var dist = Math.sqrt(dx * dx + dy * dy) || 1;
          var nx = -dy / dist;
          var ny = dx / dist;

          var bidir = !!hasReverse[key];
          var count = pairCounts[key] || 1;
          var baseBend = bidir ? (layout.wide ? 62 : 44) : 16;
          var bend = baseBend + idxInPair * 24 - (count > 1 && !bidir ? ((count - 1) * 12) : 0);

          var ctrlX = (a.cx + b.cx) / 2 + nx * bend;
          var ctrlY = (a.cy + b.cy) / 2 + ny * bend;

          var pStart = rectEdgePoint(a, ctrlX, ctrlY, 1);
          var pEnd = rectEdgePoint(b, ctrlX, ctrlY, 4);

          d = "M " + pStart.x.toFixed(1) + " " + pStart.y.toFixed(1) +
            " Q " + ctrlX.toFixed(1) + " " + ctrlY.toFixed(1) +
            ", " + pEnd.x.toFixed(1) + " " + pEnd.y.toFixed(1);

          var tLabel = bidir ? 0.34 : 0.5;
          var invT = 1 - tLabel;
          mx = invT * invT * pStart.x + 2 * invT * tLabel * ctrlX + tLabel * tLabel * pEnd.x;
          my = invT * invT * pStart.y + 2 * invT * tLabel * ctrlY + tLabel * tLabel * pEnd.y;
        }

        edgeLayer.appendChild(svgEl("path", {
          d: d,
          fill: "none",
          stroke: strokeCol,
          "stroke-width": isLast ? "2.4" : isLegal ? "1.6" : "1.2",
          "marker-end": "url(#" + uid + "-arr-" + markerKey + ")",
          opacity: opacity
        }));

        if (tr.event) {
          var evTxt = truncate(tr.event, layout.wide ? 16 : 12);
          var pillW = Math.max(30, evTxt.length * 7 + 12);
          var px = Math.max(4, Math.min(w - pillW - 4, mx - pillW / 2));
          var py = Math.max(4, my - 10);
          var lg = svgEl("g");
          lg.appendChild(svgEl("rect", {
            x: px.toFixed(1),
            y: py.toFixed(1),
            width: pillW.toFixed(1),
            height: "20",
            rx: "4",
            fill: isLast ? "var(--vk-accent-tint)" : "var(--vk-code-bg)",
            stroke: isLast ? "var(--vk-accent)" : "var(--vk-hairline)",
            "stroke-width": "1"
          }));
          lg.appendChild(svgEl("text", {
            x: (px + pillW / 2).toFixed(1),
            y: (py + 14).toFixed(1),
            "text-anchor": "middle",
            fill: isLast ? "var(--vk-accent-text)" : isLegal ? "var(--vk-fg)" : "var(--vk-fg-muted)",
            "font-family": "var(--vk-font-mono)",
            "font-size": "12",
            "font-weight": isLast ? "600" : "500"
          }, evTxt));
          labelLayer.appendChild(lg);
        }
      }

      /* Draw state nodes */
      for (var si = 0; si < states.length; si++) {
        var st = states[si];
        var box = pos[st.id];
        if (!box) continue;

        var isActive = st.id === vm.current;
        var fill = isActive ? "var(--vk-accent-tint)" : toneFill(st.tone);
        var stroke = isActive
          ? "var(--vk-accent)"
          : (st.tone ? toneColor(st.tone) : "var(--vk-border-strong)");

        var ng = svgEl("g", { "data-state-id": st.id });

        /* Active state outer ring highlight */
        if (isActive) {
          ng.appendChild(svgEl("rect", {
            x: (box.x - 4).toFixed(1),
            y: (box.y - 4).toFixed(1),
            width: (box.w + 8).toFixed(1),
            height: (box.h + 8).toFixed(1),
            rx: "14",
            fill: "none",
            stroke: "var(--vk-accent)",
            "stroke-width": "2.5",
            "stroke-opacity": "0.4"
          }));
        }

        ng.appendChild(svgEl("rect", {
          x: box.x.toFixed(1),
          y: box.y.toFixed(1),
          width: box.w.toFixed(1),
          height: box.h.toFixed(1),
          rx: "10",
          fill: fill,
          stroke: stroke,
          "stroke-width": isActive ? "2.2" : "1.4"
        }));

        /* Terminal / accepting state inner ring */
        if (st.terminal) {
          ng.appendChild(svgEl("rect", {
            x: (box.x + 4).toFixed(1),
            y: (box.y + 4).toFixed(1),
            width: (box.w - 8).toFixed(1),
            height: (box.h - 8).toFixed(1),
            rx: "7",
            fill: "none",
            stroke: stroke,
            "stroke-width": "1"
          }));
        }

        var maxChars = Math.max(7, Math.floor((box.w - 16) / 7.5));
        ng.appendChild(svgEl("text", {
          x: box.cx.toFixed(1),
          y: (box.cy + 4.5).toFixed(1),
          "text-anchor": "middle",
          fill: isActive ? "var(--vk-accent-text)" : "var(--vk-fg)",
          "font-family": "var(--vk-font-sans)",
          "font-size": layout.wide ? "13" : "12",
          "font-weight": "600"
        }, truncate(st.label || st.id, maxChars)));

        nodeLayer.appendChild(ng);
      }

      syncUi();
    }

    function fireEvent(eventName) {
      var hit = findLegalTransition(eventName);
      if (!hit) return;
      var tr = hit.tr;
      vm.history.push({
        from: tr.from,
        to: tr.to,
        event: tr.event,
        guard: tr.guard || "",
        action: tr.action || "",
        trIndex: hit.index
      });
      vm.current = tr.to;
      vm.lastTrIndex = hit.index;
      if (redrawSvg) redrawSvg();
    }

    eventGroup.addEventListener("click", function (ev) {
      var btn = ev.target.closest("[data-vk-event]");
      if (!btn || btn.disabled) return;
      fireEvent(btn.getAttribute("data-vk-event"));
    });

    undoBtn.addEventListener("click", function () {
      if (!vm.history.length) return;
      var popped = vm.history.pop();
      vm.current = popped.from;
      vm.lastTrIndex = vm.history.length ? vm.history[vm.history.length - 1].trIndex : -1;
      if (redrawSvg) redrawSvg();
    });

    resetBtn.addEventListener("click", function () {
      vm.current = initialId;
      vm.history = [];
      vm.lastTrIndex = -1;
      if (redrawSvg) redrawSvg();
    });

    redrawSvg = window.VK.fitSvg(
      svg,
      function (w) { return computeLayout(w).height; },
      draw
    );
  }

  function hydrateAll() {
    var els = document.querySelectorAll("[data-vk-fsm]");
    for (var i = 0; i < els.length; i++) {
      if (els[i].getAttribute("data-vk-hydrated") !== "true") {
        renderFsm(els[i]);
      }
    }
  }

  window.VK.renderFsm = renderFsm;
  document.addEventListener("DOMContentLoaded", hydrateAll);
})();
