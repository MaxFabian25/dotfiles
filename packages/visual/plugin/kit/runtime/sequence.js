/* Visual Kit v2 sequence runtime: declarative SVG sequence diagram with
 * lifelines, sync/async/return/self/note steps, responsive narrow wrapping
 * (>= 12px SVG text), and an interactive keyboard-accessible step scrubber. */
window.VK = window.VK || {};

(function initSequenceRuntime() {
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

  /* Wrap label into at most 2 lines for narrow actor boxes without dropping below 12px. */
  function wrapTwoLines(str, maxChars) {
    var s = String(str == null ? "" : str).trim();
    if (s.length <= maxChars) return [s];
    var words = s.split(/\s+/);
    if (words.length === 1) {
      return [truncate(s, maxChars)];
    }
    var line1 = "";
    var idx = 0;
    while (idx < words.length) {
      var cand = line1 ? line1 + " " + words[idx] : words[idx];
      if (cand.length <= maxChars) {
        line1 = cand;
        idx++;
      } else {
        break;
      }
    }
    if (!line1) {
      line1 = truncate(words[0], maxChars);
      idx = 1;
    }
    var rest = words.slice(idx).join(" ");
    if (!rest) return [line1];
    return [line1, truncate(rest, maxChars)];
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
    return "var(--vk-raised)";
  }

  function badgeClass(tone) {
    if (tone === "ok") return "vk-badge vk-badge-ok";
    if (tone === "warn") return "vk-badge vk-badge-warn";
    if (tone === "danger") return "vk-badge vk-badge-danger";
    return "vk-badge";
  }

  function prefersReducedMotion() {
    return typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  function renderSequence(container, specOverride) {
    if (!container) return;
    var spec = specOverride || (window.VK.readSpec ? window.VK.readSpec(container, "data-vk-sequence") : null);
    if (!spec || !Array.isArray(spec.actors) || !spec.actors.length) return;

    var actors = spec.actors;
    var steps = Array.isArray(spec.steps) ? spec.steps : [];
    var actorIndex = {};
    var actorMap = {};
    var hasSub = false;
    var i;
    for (i = 0; i < actors.length; i++) {
      actorIndex[actors[i].id] = i;
      actorMap[actors[i].id] = actors[i];
      if (actors[i].sub) hasSub = true;
    }

    var uid = "vk-seq-" + (++instanceCounter);
    var state = {
      step: 0,
      showAll: false,
      playing: false,
      timerId: null
    };

    container.innerHTML = "";
    container.setAttribute("data-vk-hydrated", "true");

    /* Scrubber toolbar */
    var toolbar = document.createElement("div");
    toolbar.className = "vk-toolbar";

    var navGroup = document.createElement("div");
    navGroup.className = "vk-toolbar-group";
    navGroup.setAttribute("role", "group");
    navGroup.setAttribute("aria-label", "Sequence playback controls");

    var prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "vk-btn";
    prevBtn.textContent = "Prev";

    var nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "vk-btn";
    nextBtn.textContent = "Next";

    var playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "vk-btn";
    playBtn.setAttribute("aria-pressed", "false");
    playBtn.textContent = "Play";

    var showAllBtn = document.createElement("button");
    showAllBtn.type = "button";
    showAllBtn.className = "vk-chip";
    showAllBtn.setAttribute("aria-pressed", "false");
    showAllBtn.textContent = "Show all";

    navGroup.appendChild(prevBtn);
    navGroup.appendChild(nextBtn);
    navGroup.appendChild(playBtn);
    navGroup.appendChild(showAllBtn);

    var metaGroup = document.createElement("div");
    metaGroup.className = "vk-toolbar-group";
    var counterEl = document.createElement("span");
    counterEl.className = "vk-badge";
    counterEl.setAttribute("aria-live", "polite");
    metaGroup.appendChild(counterEl);

    toolbar.appendChild(navGroup);
    toolbar.appendChild(metaGroup);
    container.appendChild(toolbar);

    /* Canvas + SVG */
    var canvas = document.createElement("div");
    canvas.className = "vk-canvas";
    canvas.tabIndex = 0;
    canvas.setAttribute("aria-label", "Sequence diagram canvas. Use Left and Right arrow keys to step.");
    var svg = svgEl("svg", {
      role: "img",
      "aria-label": spec.ariaLabel || ("Sequence diagram with " + actors.length + " actors and " + steps.length + " steps")
    });
    canvas.appendChild(svg);
    container.appendChild(canvas);

    /* Inspector bar */
    var inspector = document.createElement("div");
    inspector.className = "vk-inspector-bar";
    inspector.setAttribute("aria-live", "polite");
    container.appendChild(inspector);

    function stopPlayback() {
      if (state.timerId != null) {
        window.clearInterval(state.timerId);
        state.timerId = null;
      }
      state.playing = false;
      playBtn.setAttribute("aria-pressed", "false");
      playBtn.textContent = "Play";
    }

    function startPlayback() {
      if (!steps.length) return;
      if (state.step >= steps.length - 1) {
        state.step = 0;
      }
      state.playing = true;
      playBtn.setAttribute("aria-pressed", "true");
      playBtn.textContent = "Pause";
      var intervalMs = prefersReducedMotion() ? 1600 : 1050;
      if (redrawSvg) redrawSvg();
      state.timerId = window.setInterval(function () {
        if (!document.body.contains(container)) {
          stopPlayback();
          return;
        }
        if (state.step < steps.length - 1) {
          state.step++;
          if (redrawSvg) redrawSvg();
        } else {
          stopPlayback();
          if (redrawSvg) redrawSvg();
        }
      }, intervalMs);
    }

    function computeMetrics(w) {
      var narrow = w < 460;
      var padX = narrow ? 8 : 16;
      var topY = 12;
      var headH = narrow ? 46 : (hasSub ? 50 : 38);
      var lifeTop = topY + headH + 10;
      var colW = (w - padX * 2) / Math.max(1, actors.length);
      var boxW = Math.min(narrow ? 118 : 156, Math.max(58, Math.floor(colW - (narrow ? 6 : 14))));

      var actorX = [];
      for (var ai = 0; ai < actors.length; ai++) {
        actorX.push(padX + colW * (ai + 0.5));
      }

      var rowY = [];
      var rowH = [];
      var curY = lifeTop + 8;
      for (var si = 0; si < steps.length; si++) {
        var kind = steps[si].kind || (steps[si].from === steps[si].to ? "self" : "sync");
        var hStep = kind === "self" ? 56 : kind === "note" ? 44 : 46;
        rowY.push(curY);
        rowH.push(hStep);
        curY += hStep;
      }

      var lifeBottom = Math.max(lifeTop + 40, curY + 8);
      var totalH = lifeBottom + 14;
      return {
        narrow: narrow,
        padX: padX,
        topY: topY,
        headH: headH,
        lifeTop: lifeTop,
        lifeBottom: lifeBottom,
        colW: colW,
        boxW: boxW,
        actorX: actorX,
        rowY: rowY,
        rowH: rowH,
        totalH: totalH
      };
    }

    function addMarkers(defs) {
      var tones = [
        { id: "default", color: "var(--vk-border-strong)" },
        { id: "accent", color: "var(--vk-accent)" },
        { id: "ok", color: "var(--vk-success)" },
        { id: "warn", color: "var(--vk-warn)" },
        { id: "danger", color: "var(--vk-danger)" }
      ];
      for (var t = 0; t < tones.length; t++) {
        /* Filled arrowhead for sync */
        var mkSolid = svgEl("marker", {
          id: uid + "-solid-" + tones[t].id,
          viewBox: "0 0 10 10",
          refX: "8.5",
          refY: "5",
          markerWidth: "7",
          markerHeight: "7",
          orient: "auto-start-reverse"
        });
        mkSolid.appendChild(svgEl("path", {
          d: "M 1 1.5 L 9 5 L 1 8.5 z",
          fill: tones[t].color
        }));
        defs.appendChild(mkSolid);

        /* Open V arrowhead for async / return */
        var mkOpen = svgEl("marker", {
          id: uid + "-open-" + tones[t].id,
          viewBox: "0 0 10 10",
          refX: "8.5",
          refY: "5",
          markerWidth: "7.5",
          markerHeight: "7.5",
          orient: "auto-start-reverse"
        });
        mkOpen.appendChild(svgEl("path", {
          d: "M 1.5 1.5 L 8.5 5 L 1.5 8.5",
          fill: "none",
          stroke: tones[t].color,
          "stroke-width": "1.7",
          "stroke-linecap": "round",
          "stroke-linejoin": "round"
        }));
        defs.appendChild(mkOpen);
      }
    }

    function syncControlsAndInspector() {
      var total = steps.length;
      if (!total) {
        prevBtn.disabled = true;
        nextBtn.disabled = true;
        playBtn.disabled = true;
        counterEl.textContent = "0 steps";
        inspector.innerHTML = '<div><span style="color:var(--vk-fg-muted)">No sequence steps defined.</span></div>';
        return;
      }

      prevBtn.disabled = state.step <= 0;
      nextBtn.disabled = state.step >= total - 1;
      playBtn.disabled = total <= 1;
      showAllBtn.setAttribute("aria-pressed", String(state.showAll));
      counterEl.textContent = "Step " + (state.step + 1) + " / " + total;

      var s = steps[state.step];
      var kind = s.kind || (s.from === s.to ? "self" : "sync");
      var fromName = actorMap[s.from] ? (actorMap[s.from].label || s.from) : (s.from || "");
      var toName = actorMap[s.to] ? (actorMap[s.to].label || s.to) : (s.to || "");
      var route = kind === "note"
        ? (fromName || "Note")
        : (kind === "self" || s.from === s.to)
          ? (fromName + " \u21bb")
          : (fromName + " \u2192 " + toName);

      var leftHtml = '<div><strong>' + (state.step + 1) + ". " + esc(s.label || "") + "</strong>" +
        ' <span class="vk-code-inline">' + esc(route) + "</span>";
      if (s.detail) {
        leftHtml += '<div style="margin-top:3px;color:var(--vk-fg-muted)">' + esc(s.detail) + "</div>";
      }
      leftHtml += "</div>";

      var rightParts = [];
      if (s.badge) {
        rightParts.push('<span class="' + badgeClass(s.tone) + '">' + esc(s.badge) + "</span>");
      }
      rightParts.push('<span class="vk-badge">' + esc(kind) + "</span>");

      inspector.innerHTML = leftHtml + '<div class="vk-inspector-meta">' + rightParts.join("") + "</div>";
    }

    var redrawSvg = null;

    function draw(svgNode, w) {
      var m = computeMetrics(w);
      while (svgNode.firstChild) svgNode.removeChild(svgNode.firstChild);

      var defs = svgEl("defs");
      addMarkers(defs);
      svgNode.appendChild(defs);

      var lifeLayer = svgEl("g", { "data-layer": "lifelines" });
      var stepLayer = svgEl("g", { "data-layer": "steps" });
      var actorLayer = svgEl("g", { "data-layer": "actors" });
      svgNode.appendChild(lifeLayer);
      svgNode.appendChild(stepLayer);
      svgNode.appendChild(actorLayer);

      /* Determine active actors for current step */
      var curStep = steps[state.step];
      var activeFrom = curStep ? curStep.from : null;
      var activeTo = curStep ? curStep.to : null;

      /* Lifelines + actor header boxes */
      for (var ai = 0; ai < actors.length; ai++) {
        var act = actors[ai];
        var cx = m.actorX[ai];
        var isActiveActor = act.id === activeFrom || act.id === activeTo;

        lifeLayer.appendChild(svgEl("line", {
          x1: cx.toFixed(1),
          y1: m.lifeTop.toFixed(1),
          x2: cx.toFixed(1),
          y2: m.lifeBottom.toFixed(1),
          stroke: isActiveActor ? "var(--vk-accent)" : "var(--vk-hairline)",
          "stroke-width": isActiveActor ? "1.6" : "1.2",
          "stroke-dasharray": "4 4",
          opacity: isActiveActor ? "0.85" : "0.9"
        }));

        var bx = cx - m.boxW / 2;
        var ag = svgEl("g");
        ag.appendChild(svgEl("rect", {
          x: bx.toFixed(1),
          y: m.topY.toFixed(1),
          width: m.boxW.toFixed(1),
          height: m.headH.toFixed(1),
          rx: "7",
          fill: isActiveActor ? "var(--vk-accent-tint)" : "var(--vk-surface)",
          stroke: isActiveActor ? "var(--vk-accent)" : "var(--vk-border-strong)",
          "stroke-width": isActiveActor ? "1.8" : "1.2"
        }));

        var maxChars = Math.max(5, Math.floor((m.boxW - 10) / 7.2));
        if (m.narrow) {
          var lines = wrapTwoLines(act.label || act.id, maxChars);
          if (lines.length === 2) {
            ag.appendChild(svgEl("text", {
              x: cx.toFixed(1),
              y: (m.topY + 19).toFixed(1),
              "text-anchor": "middle",
              fill: isActiveActor ? "var(--vk-accent-text)" : "var(--vk-fg)",
              "font-family": "var(--vk-font-sans)",
              "font-size": "12",
              "font-weight": "600"
            }, lines[0]));
            ag.appendChild(svgEl("text", {
              x: cx.toFixed(1),
              y: (m.topY + 35).toFixed(1),
              "text-anchor": "middle",
              fill: isActiveActor ? "var(--vk-accent-text)" : "var(--vk-fg)",
              "font-family": "var(--vk-font-sans)",
              "font-size": "12",
              "font-weight": "600"
            }, lines[1]));
          } else {
            ag.appendChild(svgEl("text", {
              x: cx.toFixed(1),
              y: (m.topY + m.headH / 2 + 4.5).toFixed(1),
              "text-anchor": "middle",
              fill: isActiveActor ? "var(--vk-accent-text)" : "var(--vk-fg)",
              "font-family": "var(--vk-font-sans)",
              "font-size": "12",
              "font-weight": "600"
            }, lines[0]));
          }
        } else {
          var lbl = truncate(act.label || act.id, maxChars);
          ag.appendChild(svgEl("text", {
            x: cx.toFixed(1),
            y: (act.sub ? m.topY + 21 : m.topY + m.headH / 2 + 4.5).toFixed(1),
            "text-anchor": "middle",
            fill: isActiveActor ? "var(--vk-accent-text)" : "var(--vk-fg)",
            "font-family": "var(--vk-font-sans)",
            "font-size": "13",
            "font-weight": "600"
          }, lbl));
          if (act.sub) {
            ag.appendChild(svgEl("text", {
              x: cx.toFixed(1),
              y: (m.topY + 38).toFixed(1),
              "text-anchor": "middle",
              fill: "var(--vk-fg-muted)",
              "font-family": "var(--vk-font-mono)",
              "font-size": "12"
            }, truncate(act.sub, maxChars)));
          }
        }
        actorLayer.appendChild(ag);
      }

      /* Render steps */
      for (var si = 0; si < steps.length; si++) {
        var st = steps[si];
        var kind = st.kind || (st.from === st.to ? "self" : "sync");
        var isCurrent = si === state.step;
        var isFuture = !state.showAll && si > state.step;
        if (isFuture) continue;
        var yTop = m.rowY[si];
        var hRow = m.rowH[si];
        var yMid = yTop + Math.floor(hRow * 0.58);

        var sg = svgEl("g", {
          "data-step-index": String(si),
          style: "cursor:pointer"
        });

        /* Full-row hit target and active highlight band */
        sg.appendChild(svgEl("rect", {
          x: "2",
          y: yTop.toFixed(1),
          width: (w - 4).toFixed(1),
          height: (hRow - 2).toFixed(1),
          rx: "6",
          fill: isCurrent ? "var(--vk-accent-tint)" : "transparent",
          stroke: isCurrent ? "var(--vk-accent)" : "none",
          "stroke-width": isCurrent ? "1" : "0",
          "stroke-opacity": "0.55"
        }));

        var colorKey = isCurrent
          ? (st.tone && (st.tone === "ok" || st.tone === "warn" || st.tone === "danger") ? st.tone : "accent")
          : (st.tone && (st.tone === "ok" || st.tone === "warn" || st.tone === "danger") ? st.tone : "default");
        var strokeCol = colorKey === "accent" ? "var(--vk-accent)" : toneColor(st.tone);

        var fi = actorIndex[st.from];
        var ti = actorIndex[st.to];
        var fx = fi != null ? m.actorX[fi] : m.actorX[0];
        var tx = ti != null ? m.actorX[ti] : fx;
        var stepPrefix = (si + 1) + ". ";

        if (kind === "note") {
          var noteX1 = Math.min(fx, tx);
          var noteX2 = Math.max(fx, tx);
          var noteW = Math.min(w - 20, Math.max(m.narrow ? 170 : 210, noteX2 - noteX1 + m.boxW * 0.6));
          var noteCx = (noteX1 + noteX2) / 2;
          var nx = Math.max(10, Math.min(w - noteW - 10, noteCx - noteW / 2));
          var ny = yTop + 6;
          var nh = hRow - 14;

          sg.appendChild(svgEl("rect", {
            x: nx.toFixed(1),
            y: ny.toFixed(1),
            width: noteW.toFixed(1),
            height: nh.toFixed(1),
            rx: "6",
            fill: isCurrent ? "var(--vk-surface)" : toneFill(st.tone),
            stroke: isCurrent ? "var(--vk-accent)" : (st.tone ? toneColor(st.tone) : "var(--vk-hairline)"),
            "stroke-width": isCurrent ? "1.5" : "1"
          }));

          var noteChars = Math.max(10, Math.floor((noteW - 16) / 7.2));
          sg.appendChild(svgEl("text", {
            x: (nx + noteW / 2).toFixed(1),
            y: (ny + nh / 2 + 4).toFixed(1),
            "text-anchor": "middle",
            fill: "var(--vk-fg)",
            "font-family": "var(--vk-font-sans)",
            "font-size": "12",
            "font-weight": isCurrent ? "600" : "500"
          }, truncate(stepPrefix + (st.label || ""), noteChars)));
        } else if (kind === "self" || fx === tx) {
          var loopDir = (fx + 52 > w - 10) ? -1 : 1;
          var loopW = Math.min(34, Math.max(22, m.colW * 0.38));
          var ly1 = yTop + 18;
          var ly2 = yTop + 42;
          var lxOut = fx + loopDir * loopW;
          var selfPath = "M " + fx.toFixed(1) + " " + ly1.toFixed(1) +
            " L " + lxOut.toFixed(1) + " " + ly1.toFixed(1) +
            " L " + lxOut.toFixed(1) + " " + ly2.toFixed(1) +
            " L " + (fx + loopDir * 3).toFixed(1) + " " + ly2.toFixed(1);

          sg.appendChild(svgEl("path", {
            d: selfPath,
            fill: "none",
            stroke: strokeCol,
            "stroke-width": isCurrent ? "2" : "1.5",
            "marker-end": "url(#" + uid + "-solid-" + colorKey + ")"
          }));

          var selfTextX = loopDir > 0 ? Math.min(w - 10, fx + 8) : Math.max(10, fx - 8);
          var selfAnchor = loopDir > 0 ? "start" : "end";
          var availSelf = loopDir > 0 ? (w - selfTextX - 10) : (selfTextX - 10);
          var selfChars = Math.max(8, Math.floor(availSelf / 7.2));
          sg.appendChild(svgEl("text", {
            x: selfTextX.toFixed(1),
            y: (ly1 - 4).toFixed(1),
            "text-anchor": selfAnchor,
            fill: isCurrent ? "var(--vk-fg)" : "var(--vk-fg-muted)",
            "font-family": "var(--vk-font-sans)",
            "font-size": "12",
            "font-weight": isCurrent ? "600" : "500"
          }, truncate(stepPrefix + (st.label || ""), selfChars)));
        } else {
          var dir = tx > fx ? 1 : -1;
          var xStart = fx + dir * 2;
          var xEnd = tx - dir * 4;
          var isDashed = kind === "async" || kind === "return";
          var markerKind = isDashed ? "open" : "solid";

          sg.appendChild(svgEl("line", {
            x1: xStart.toFixed(1),
            y1: yMid.toFixed(1),
            x2: xEnd.toFixed(1),
            y2: yMid.toFixed(1),
            stroke: strokeCol,
            "stroke-width": isCurrent ? "2" : "1.5",
            "stroke-dasharray": kind === "async" ? "6 3" : kind === "return" ? "4 4" : null,
            "marker-end": "url(#" + uid + "-" + markerKind + "-" + colorKey + ")"
          }));

          var spanW = Math.abs(tx - fx);
          var labelMaxChars = Math.max(8, Math.floor((spanW - 14) / 7.1));
          var midX = (fx + tx) / 2;
          var lblTxt = truncate(stepPrefix + (st.label || ""), labelMaxChars);
          var pillW = Math.min(w - 16, Math.max(36, lblTxt.length * 7 + 12));
          var pillX = Math.max(8, Math.min(w - pillW - 8, midX - pillW / 2));

          sg.appendChild(svgEl("rect", {
            x: pillX.toFixed(1),
            y: (yMid - 21).toFixed(1),
            width: pillW.toFixed(1),
            height: "18",
            rx: "4",
            fill: isCurrent ? "var(--vk-surface)" : "var(--vk-code-bg)",
            opacity: "0.94"
          }));

          sg.appendChild(svgEl("text", {
            x: (pillX + pillW / 2).toFixed(1),
            y: (yMid - 8).toFixed(1),
            "text-anchor": "middle",
            fill: isCurrent ? "var(--vk-fg)" : "var(--vk-fg-muted)",
            "font-family": "var(--vk-font-sans)",
            "font-size": "12",
            "font-weight": isCurrent ? "600" : "500"
          }, lblTxt));
        }

        (function bindStepClick(idx) {
          sg.addEventListener("click", function () {
            stopPlayback();
            state.step = idx;
            if (redrawSvg) redrawSvg();
          });
        })(si);

        stepLayer.appendChild(sg);
      }

      syncControlsAndInspector();
    }

    function stepBy(delta) {
      if (!steps.length) return;
      stopPlayback();
      var next = Math.max(0, Math.min(steps.length - 1, state.step + delta));
      if (next !== state.step) {
        state.step = next;
        if (redrawSvg) redrawSvg();
      }
    }

    prevBtn.addEventListener("click", function () { stepBy(-1); });
    nextBtn.addEventListener("click", function () { stepBy(1); });
    playBtn.addEventListener("click", function () {
      if (state.playing) stopPlayback();
      else startPlayback();
    });
    showAllBtn.addEventListener("click", function () {
      state.showAll = !state.showAll;
      if (redrawSvg) redrawSvg();
    });

    container.addEventListener("keydown", function (ev) {
      if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        stepBy(-1);
      } else if (ev.key === "ArrowRight") {
        ev.preventDefault();
        stepBy(1);
      } else if (ev.key === "Home") {
        ev.preventDefault();
        stopPlayback();
        state.step = 0;
        if (redrawSvg) redrawSvg();
      } else if (ev.key === "End" && steps.length) {
        ev.preventDefault();
        stopPlayback();
        state.step = steps.length - 1;
        if (redrawSvg) redrawSvg();
      }
    });

    redrawSvg = window.VK.fitSvg(
      svg,
      function (w) { return computeMetrics(w).totalH; },
      draw
    );
  }

  function hydrateAll() {
    var els = document.querySelectorAll("[data-vk-sequence]");
    for (var i = 0; i < els.length; i++) {
      if (els[i].getAttribute("data-vk-hydrated") !== "true") {
        renderSequence(els[i]);
      }
    }
  }

  window.VK.renderSequence = renderSequence;
  document.addEventListener("DOMContentLoaded", hydrateAll);
})();
