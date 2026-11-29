/* Visual Kit v2 graph runtime: declarative layered DAG/dependency graph with
 * responsive LR/TB layout, smooth cubic Bezier edges, group filters, and
 * interactive upstream + downstream blast-radius tracing. */
window.VK = window.VK || {};

(function initGraphRuntime() {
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

  /* Compute cycle-safe topological ranks for layered layout. */
  function computeRanks(nodes, edges) {
    var idSet = {};
    var outMap = {};
    var i;
    for (i = 0; i < nodes.length; i++) {
      idSet[nodes[i].id] = true;
      outMap[nodes[i].id] = [];
    }
    for (i = 0; i < edges.length; i++) {
      var e = edges[i];
      if (idSet[e.from] && idSet[e.to] && e.from !== e.to) {
        outMap[e.from].push(e.to);
      }
    }

    /* Break cycles via DFS back-edge detection. */
    var visitState = {}; /* 0/undef = unvisited, 1 = visiting, 2 = done */
    var dagOut = {};
    var inDeg = {};
    for (i = 0; i < nodes.length; i++) {
      dagOut[nodes[i].id] = [];
      inDeg[nodes[i].id] = 0;
    }

    function dfs(u) {
      visitState[u] = 1;
      var nbrs = outMap[u] || [];
      for (var j = 0; j < nbrs.length; j++) {
        var v = nbrs[j];
        if (visitState[v] === 1) {
          continue; /* Back-edge: skip for ranking */
        }
        dagOut[u].push(v);
        inDeg[v] = (inDeg[v] || 0) + 1;
        if (!visitState[v]) dfs(v);
      }
      visitState[u] = 2;
    }

    for (i = 0; i < nodes.length; i++) {
      if (!visitState[nodes[i].id]) dfs(nodes[i].id);
    }

    /* Kahn topological longest-path ranking, capped to nodes.length. */
    var rank = {};
    var queue = [];
    for (i = 0; i < nodes.length; i++) {
      var nid = nodes[i].id;
      rank[nid] = 0;
      if (inDeg[nid] === 0) queue.push(nid);
    }

    var maxCap = Math.max(0, nodes.length - 1);
    var head = 0;
    while (head < queue.length) {
      var cur = queue[head++];
      var nexts = dagOut[cur] || [];
      for (var k = 0; k < nexts.length; k++) {
        var nxt = nexts[k];
        var cand = Math.min(maxCap, rank[cur] + 1);
        if (cand > rank[nxt]) rank[nxt] = cand;
        inDeg[nxt]--;
        if (inDeg[nxt] === 0) queue.push(nxt);
      }
    }

    var buckets = [];
    var maxRank = 0;
    for (i = 0; i < nodes.length; i++) {
      var r = rank[nodes[i].id] || 0;
      if (r > maxRank) maxRank = r;
    }
    for (i = 0; i <= maxRank; i++) buckets.push([]);
    for (i = 0; i < nodes.length; i++) {
      buckets[rank[nodes[i].id] || 0].push(nodes[i]);
    }
    return { rank: rank, buckets: buckets };
  }

  function buildAdjacency(nodes, edges) {
    var outAdj = {};
    var inAdj = {};
    var i;
    for (i = 0; i < nodes.length; i++) {
      outAdj[nodes[i].id] = [];
      inAdj[nodes[i].id] = [];
    }
    for (i = 0; i < edges.length; i++) {
      var e = edges[i];
      if (outAdj[e.from] && inAdj[e.to]) {
        outAdj[e.from].push(e.to);
        inAdj[e.to].push(e.from);
      }
    }
    return { outAdj: outAdj, inAdj: inAdj };
  }

  function bfsReach(startId, adj) {
    var seen = {};
    var queue = [startId];
    var head = 0;
    while (head < queue.length) {
      var cur = queue[head++];
      var list = adj[cur] || [];
      for (var i = 0; i < list.length; i++) {
        var nxt = list[i];
        if (nxt !== startId && !seen[nxt]) {
          seen[nxt] = true;
          queue.push(nxt);
        }
      }
    }
    return seen;
  }

  function renderGraph(container, specOverride) {
    if (!container) return;
    var spec = specOverride || (window.VK.readSpec ? window.VK.readSpec(container, "data-vk-graph") : null);
    if (!spec || !Array.isArray(spec.nodes) || !spec.nodes.length) return;

    var nodes = spec.nodes;
    var edges = Array.isArray(spec.edges) ? spec.edges : [];
    var groups = Array.isArray(spec.groups) ? spec.groups : [];
    var nodeMap = {};
    var hasSub = false;
    var i;
    for (i = 0; i < nodes.length; i++) {
      nodeMap[nodes[i].id] = nodes[i];
      if (nodes[i].sub || nodes[i].badge) hasSub = true;
    }

    var adj = buildAdjacency(nodes, edges);
    var layoutInfo = computeRanks(nodes, edges);
    var buckets = layoutInfo.buckets;
    var numRanks = buckets.length;
    var uid = "vk-g-" + (++instanceCounter);

    var state = {
      selectedId: null,
      activeGroup: null
    };

    /* Build container structure */
    container.innerHTML = "";
    container.setAttribute("data-vk-hydrated", "true");

    /* Toolbar: group filters (if any) + reset button */
    var toolbar = document.createElement("div");
    toolbar.className = "vk-toolbar";

    var leftGroup = document.createElement("div");
    leftGroup.className = "vk-toolbar-group";
    if (groups.length) {
      leftGroup.setAttribute("role", "group");
      leftGroup.setAttribute("aria-label", "Filter by group");
      var allBtn = document.createElement("button");
      allBtn.type = "button";
      allBtn.className = "vk-chip";
      allBtn.setAttribute("data-vk-group", "");
      allBtn.setAttribute("aria-pressed", "true");
      allBtn.textContent = "All";
      leftGroup.appendChild(allBtn);

      for (i = 0; i < groups.length; i++) {
        var gBtn = document.createElement("button");
        gBtn.type = "button";
        gBtn.className = "vk-chip";
        gBtn.setAttribute("data-vk-group", groups[i].id);
        gBtn.setAttribute("aria-pressed", "false");
        gBtn.textContent = groups[i].label || groups[i].id;
        leftGroup.appendChild(gBtn);
      }
    } else if (spec.title) {
      var titleSpan = document.createElement("span");
      titleSpan.className = "vk-badge";
      titleSpan.textContent = spec.title;
      leftGroup.appendChild(titleSpan);
    }

    var rightGroup = document.createElement("div");
    rightGroup.className = "vk-toolbar-group";
    var resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "vk-btn";
    resetBtn.textContent = "Reset";
    resetBtn.disabled = true;
    rightGroup.appendChild(resetBtn);

    toolbar.appendChild(leftGroup);
    toolbar.appendChild(rightGroup);
    container.appendChild(toolbar);

    /* Canvas + SVG */
    var canvas = document.createElement("div");
    canvas.className = "vk-canvas";
    var svg = svgEl("svg", {
      role: "img",
      "aria-label": spec.ariaLabel || spec.title || ("Dependency graph with " + nodes.length + " nodes and " + edges.length + " edges")
    });
    canvas.appendChild(svg);
    container.appendChild(canvas);

    /* Accessible keyboard node selector strip */
    var nodeBar = document.createElement("div");
    nodeBar.className = "vk-toolbar";
    nodeBar.style.marginBottom = "8px";
    var nodeChipsWrap = document.createElement("div");
    nodeChipsWrap.className = "vk-toolbar-group";
    nodeChipsWrap.setAttribute("role", "group");
    nodeChipsWrap.setAttribute("aria-label", "Inspect graph nodes");
    var nodeChipMap = {};
    for (i = 0; i < nodes.length; i++) {
      var nBtn = document.createElement("button");
      nBtn.type = "button";
      nBtn.className = "vk-chip";
      nBtn.setAttribute("data-vk-node-id", nodes[i].id);
      nBtn.setAttribute("aria-pressed", "false");
      nBtn.textContent = nodes[i].label || nodes[i].id;
      nodeChipsWrap.appendChild(nBtn);
      nodeChipMap[nodes[i].id] = nBtn;
    }
    nodeBar.appendChild(nodeChipsWrap);
    container.appendChild(nodeBar);

    /* Inspector bar */
    var inspector = document.createElement("div");
    inspector.className = "vk-inspector-bar";
    inspector.setAttribute("aria-live", "polite");
    container.appendChild(inspector);

    function computeTrace() {
      if (!state.selectedId || !nodeMap[state.selectedId]) {
        return { active: false, upstream: {}, downstream: {} };
      }
      return {
        active: true,
        upstream: bfsReach(state.selectedId, adj.inAdj),
        downstream: bfsReach(state.selectedId, adj.outAdj)
      };
    }

    function updateInspector(trace) {
      if (!trace.active) {
        var groupText = "";
        if (state.activeGroup) {
          var gLabel = state.activeGroup;
          for (var g = 0; g < groups.length; g++) {
            if (groups[g].id === state.activeGroup) {
              gLabel = groups[g].label || groups[g].id;
              break;
            }
          }
          groupText = ' <span class="vk-badge">' + esc(gLabel) + "</span>";
        }
        inspector.innerHTML =
          '<div><strong>' + esc(spec.title || "Graph overview") + "</strong>" + groupText +
          ' <span style="color:var(--vk-fg-muted)">Select a node to trace upstream callers and downstream dependents.</span></div>' +
          '<div class="vk-inspector-meta">' +
          '<span class="vk-badge">' + nodes.length + " nodes</span>" +
          '<span class="vk-badge">' + edges.length + " edges</span>" +
          "</div>";
        return;
      }

      var node = nodeMap[state.selectedId];
      var upCount = Object.keys(trace.upstream).length;
      var downCount = Object.keys(trace.downstream).length;
      var directIn = (adj.inAdj[node.id] || []).length;
      var directOut = (adj.outAdj[node.id] || []).length;

      var leftParts = ['<strong>' + esc(node.label || node.id) + "</strong>"];
      if (node.badge) {
        leftParts.push(' <span class="' + badgeClass(node.tone) + '">' + esc(node.badge) + "</span>");
      }
      if (node.path) {
        leftParts.push(' <code class="vk-code-inline">' + esc(node.path) + "</code>");
      }
      if (node.desc) {
        leftParts.push('<div style="margin-top:3px;color:var(--vk-fg-muted)">' + esc(node.desc) + "</div>");
      }

      inspector.innerHTML =
        "<div>" + leftParts.join("") + "</div>" +
        '<div class="vk-inspector-meta">' +
        '<span class="vk-badge">In: ' + directIn + " (" + upCount + " upstream)</span>" +
        '<span class="vk-badge">Out: ' + directOut + " (" + downCount + " downstream)</span>" +
        "</div>";
    }

    function syncControls() {
      resetBtn.disabled = !state.selectedId && !state.activeGroup;
      var gBtns = leftGroup.querySelectorAll("[data-vk-group]");
      for (var k = 0; k < gBtns.length; k++) {
        var val = gBtns[k].getAttribute("data-vk-group") || null;
        gBtns[k].setAttribute("aria-pressed", String(val === state.activeGroup));
      }
      for (var j = 0; j < nodes.length; j++) {
        var nid = nodes[j].id;
        var chip = nodeChipMap[nid];
        if (chip) {
          chip.setAttribute("aria-pressed", String(state.selectedId === nid));
          if (state.activeGroup && nodes[j].group !== state.activeGroup) {
            chip.style.opacity = "0.45";
          } else {
            chip.style.opacity = "1";
          }
        }
      }
    }

    function computeGeometry(w) {
      var minHorizW = numRanks * 136 + Math.max(0, numRanks - 1) * 40 + 28;
      var wide = w >= 520 && w >= minHorizW;
      var padX = wide ? 14 : 10;
      var padY = 16;
      var nodeH = hasSub ? 54 : 42;
      var pos = {};
      var totalH = 180;

      if (wide) {
        var maxInBucket = 1;
        for (var r = 0; r < numRanks; r++) {
          if (buckets[r].length > maxInBucket) maxInBucket = buckets[r].length;
        }
        var colGap = numRanks > 4 ? 32 : 46;
        var availW = w - padX * 2 - Math.max(0, numRanks - 1) * colGap;
        var nodeW = Math.min(184, Math.max(100, Math.floor(availW / Math.max(1, numRanks))));
        var usedW = numRanks * nodeW + Math.max(0, numRanks - 1) * colGap;
        var startX = Math.max(padX, Math.floor((w - usedW) / 2));
        var rowGap = 18;
        totalH = Math.max(160, padY * 2 + maxInBucket * nodeH + Math.max(0, maxInBucket - 1) * rowGap);

        for (var c = 0; c < numRanks; c++) {
          var list = buckets[c];
          var colH = list.length * nodeH + Math.max(0, list.length - 1) * rowGap;
          var startY = Math.floor((totalH - colH) / 2);
          var x = startX + c * (nodeW + colGap);
          for (var m = 0; m < list.length; m++) {
            pos[list[m].id] = {
              x: x,
              y: startY + m * (nodeH + rowGap),
              w: nodeW,
              h: nodeH,
              rank: c
            };
          }
        }
      } else {
        /* Narrow (< 520px): top-to-bottom ranks, max 2 nodes per sub-row so boxes stay wide & >= 12px. */
        var gapX = 12;
        var subRowGap = 12;
        var rankGap = 38;
        var curY = padY;

        for (var rb = 0; rb < numRanks; rb++) {
          var items = buckets[rb];
          var perRow = items.length === 1 ? 1 : 2;
          var subRows = Math.ceil(items.length / perRow);
          for (var sr = 0; sr < subRows; sr++) {
            var slice = items.slice(sr * perRow, sr * perRow + perRow);
            var cols = slice.length;
            var nW = Math.min(260, Math.floor((w - padX * 2 - (cols - 1) * gapX) / cols));
            var rowW = cols * nW + (cols - 1) * gapX;
            var sx = Math.max(padX, Math.floor((w - rowW) / 2));
            for (var si = 0; si < slice.length; si++) {
              pos[slice[si].id] = {
                x: sx + si * (nW + gapX),
                y: curY,
                w: nW,
                h: nodeH,
                rank: rb
              };
            }
            curY += nodeH + (sr < subRows - 1 ? subRowGap : 0);
          }
          if (rb < numRanks - 1) curY += rankGap;
        }
        totalH = Math.max(150, curY + padY);
      }

      return { wide: wide, pos: pos, height: totalH };
    }

    function addMarkers(defs) {
      var variants = [
        { id: "default", color: "var(--vk-border-strong)" },
        { id: "accent", color: "var(--vk-accent)" },
        { id: "ok", color: "var(--vk-success)" },
        { id: "warn", color: "var(--vk-warn)" },
        { id: "danger", color: "var(--vk-danger)" },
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

    var redrawSvg = null;

    function draw(svgNode, w) {
      var geom = computeGeometry(w);
      var pos = geom.pos;
      var wide = geom.wide;
      var trace = computeTrace();

      while (svgNode.firstChild) svgNode.removeChild(svgNode.firstChild);

      var defs = svgEl("defs");
      addMarkers(defs);
      svgNode.appendChild(defs);

      var edgeLayer = svgEl("g", { "data-layer": "edges" });
      var nodeLayer = svgEl("g", { "data-layer": "nodes" });
      svgNode.appendChild(edgeLayer);
      svgNode.appendChild(nodeLayer);

      /* Helper: determine node visibility/emphasis */
      function nodeEmphasis(n) {
        var groupMatch = !state.activeGroup || n.group === state.activeGroup;
        if (trace.active) {
          if (n.id === state.selectedId) return "selected";
          if (trace.upstream[n.id] || trace.downstream[n.id]) return "related";
          return "dim";
        }
        return groupMatch ? "normal" : "dim";
      }

      /* Draw edges */
      for (var ei = 0; ei < edges.length; ei++) {
        var e = edges[ei];
        var a = pos[e.from];
        var b = pos[e.to];
        if (!a || !b) continue;

        var isHighlighted = false;
        var isDim = false;
        if (trace.active) {
          var fromInUp = e.from === state.selectedId || !!trace.upstream[e.from];
          var toInUp = e.to === state.selectedId || !!trace.upstream[e.to];
          var fromInDown = e.from === state.selectedId || !!trace.downstream[e.from];
          var toInDown = e.to === state.selectedId || !!trace.downstream[e.to];
          isHighlighted = (fromInUp && toInUp) || (fromInDown && toInDown);
          isDim = !isHighlighted;
        } else if (state.activeGroup) {
          var fn = nodeMap[e.from];
          var tn = nodeMap[e.to];
          var hit = (fn && fn.group === state.activeGroup) || (tn && tn.group === state.activeGroup);
          isDim = !hit;
        }

        var x1, y1, x2, y2, cx1, cy1, cx2, cy2;
        if (e.from === e.to) {
          /* Self-loop */
          x1 = a.x + a.w * 0.72;
          y1 = a.y;
          x2 = a.x + a.w * 0.28;
          y2 = a.y;
          cx1 = x1 + 16;
          cy1 = y1 - 28;
          cx2 = x2 - 16;
          cy2 = y2 - 28;
        } else if (wide) {
          if (b.rank > a.rank) {
            x1 = a.x + a.w;
            y1 = a.y + a.h / 2;
            x2 = b.x;
            y2 = b.y + b.h / 2;
            var dx = Math.max(26, (x2 - x1) * 0.48);
            cx1 = x1 + dx;
            cy1 = y1;
            cx2 = x2 - dx;
            cy2 = y2;
          } else if (b.rank === a.rank) {
            x1 = a.x + a.w;
            y1 = a.y + a.h / 2;
            x2 = b.x + b.w;
            y2 = b.y + b.h / 2;
            cx1 = x1 + 26;
            cy1 = y1;
            cx2 = x2 + 26;
            cy2 = y2;
          } else {
            /* Back-edge in LR */
            x1 = a.x + a.w / 2;
            y1 = a.y;
            x2 = b.x + b.w / 2;
            y2 = b.y;
            var lift = Math.min(a.y, b.y) - 24;
            cx1 = x1;
            cy1 = lift;
            cx2 = x2;
            cy2 = lift;
          }
        } else {
          if (b.rank > a.rank) {
            x1 = a.x + a.w / 2;
            y1 = a.y + a.h;
            x2 = b.x + b.w / 2;
            y2 = b.y;
            var dy = Math.max(20, (y2 - y1) * 0.48);
            cx1 = x1;
            cy1 = y1 + dy;
            cx2 = x2;
            cy2 = y2 - dy;
          } else if (b.rank === a.rank) {
            x1 = a.x + a.w / 2;
            y1 = a.y;
            x2 = b.x + b.w / 2;
            y2 = b.y;
            cx1 = x1;
            cy1 = y1 - 22;
            cx2 = x2;
            cy2 = y2 - 22;
          } else {
            /* Back-edge in TB */
            x1 = a.x;
            y1 = a.y + a.h / 2;
            x2 = b.x;
            y2 = b.y + b.h / 2;
            var sideX = Math.max(4, Math.min(a.x, b.x) - 22);
            cx1 = sideX;
            cy1 = y1;
            cx2 = sideX;
            cy2 = y2;
          }
        }

        var markerKey = "default";
        var strokeColor = "var(--vk-border-strong)";
        if (isDim) {
          markerKey = "dim";
          strokeColor = "var(--vk-hairline)";
        } else if (isHighlighted) {
          markerKey = e.tone && (e.tone === "ok" || e.tone === "warn" || e.tone === "danger") ? e.tone : "accent";
          strokeColor = e.tone ? toneColor(e.tone) : "var(--vk-accent)";
        } else if (e.tone) {
          markerKey = e.tone;
          strokeColor = toneColor(e.tone);
        }

        var d = "M " + x1.toFixed(1) + " " + y1.toFixed(1) +
          " C " + cx1.toFixed(1) + " " + cy1.toFixed(1) +
          ", " + cx2.toFixed(1) + " " + cy2.toFixed(1) +
          ", " + x2.toFixed(1) + " " + y2.toFixed(1);

        var path = svgEl("path", {
          d: d,
          fill: "none",
          stroke: strokeColor,
          "stroke-width": isHighlighted ? "2.2" : "1.5",
          "stroke-dasharray": e.dashed ? "5 4" : null,
          "marker-end": "url(#" + uid + "-arr-" + markerKey + ")",
          opacity: isDim ? "0.24" : "1"
        });
        edgeLayer.appendChild(path);

        if (e.label) {
          var mx = 0.125 * x1 + 0.375 * cx1 + 0.375 * cx2 + 0.125 * x2;
          var my = 0.125 * y1 + 0.375 * cy1 + 0.375 * cy2 + 0.125 * y2;
          var lblText = truncate(e.label, wide ? 16 : 14);
          var pillW = Math.max(32, lblText.length * 7 + 12);
          var lblG = svgEl("g", { opacity: isDim ? "0.24" : "1" });
          lblG.appendChild(svgEl("rect", {
            x: (mx - pillW / 2).toFixed(1),
            y: (my - 10).toFixed(1),
            width: pillW.toFixed(1),
            height: "20",
            rx: "4",
            fill: "var(--vk-code-bg)",
            stroke: isHighlighted ? strokeColor : "var(--vk-hairline)",
            "stroke-width": "1"
          }));
          lblG.appendChild(svgEl("text", {
            x: mx.toFixed(1),
            y: (my + 4).toFixed(1),
            "text-anchor": "middle",
            fill: isHighlighted ? "var(--vk-fg)" : "var(--vk-fg-muted)",
            "font-family": "var(--vk-font-mono)",
            "font-size": "12"
          }, lblText));
          edgeLayer.appendChild(lblG);
        }
      }

      /* Draw nodes */
      for (var ni = 0; ni < nodes.length; ni++) {
        var n = nodes[ni];
        var box = pos[n.id];
        if (!box) continue;

        var emp = nodeEmphasis(n);
        var isSel = emp === "selected";
        var isDimNode = emp === "dim";

        var fill = isSel ? "var(--vk-accent-tint)" : toneFill(n.tone);
        var stroke = isSel
          ? "var(--vk-accent)"
          : emp === "related"
            ? (n.tone ? toneColor(n.tone) : "var(--vk-accent)")
            : (n.tone ? toneColor(n.tone) : "var(--vk-border-strong)");

        var ng = svgEl("g", {
          "data-node-id": n.id,
          opacity: isDimNode ? "0.24" : "1",
          style: "cursor:pointer"
        });

        if (isSel) {
          ng.appendChild(svgEl("rect", {
            x: (box.x - 3).toFixed(1),
            y: (box.y - 3).toFixed(1),
            width: (box.w + 6).toFixed(1),
            height: (box.h + 6).toFixed(1),
            rx: "11",
            fill: "none",
            stroke: "var(--vk-accent)",
            "stroke-width": "2",
            "stroke-opacity": "0.4"
          }));
        }

        ng.appendChild(svgEl("rect", {
          x: box.x.toFixed(1),
          y: box.y.toFixed(1),
          width: box.w.toFixed(1),
          height: box.h.toFixed(1),
          rx: "8",
          fill: fill,
          stroke: stroke,
          "stroke-width": isSel ? "2" : "1.25"
        }));

        var maxLabelChars = Math.max(8, Math.floor((box.w - 16) / 7.6));
        var maxSubChars = Math.max(8, Math.floor((box.w - 16) / 7.2));
        var labelStr = truncate(n.label || n.id, maxLabelChars);
        var subStr = n.sub ? truncate(n.sub, maxSubChars) : (n.badge ? truncate(n.badge, maxSubChars) : "");

        ng.appendChild(svgEl("text", {
          x: (box.x + box.w / 2).toFixed(1),
          y: (subStr ? box.y + 22 : box.y + box.h / 2 + 4.5).toFixed(1),
          "text-anchor": "middle",
          fill: isSel ? "var(--vk-accent-text)" : "var(--vk-fg)",
          "font-family": "var(--vk-font-sans)",
          "font-size": "13",
          "font-weight": "600"
        }, labelStr));

        if (subStr) {
          ng.appendChild(svgEl("text", {
            x: (box.x + box.w / 2).toFixed(1),
            y: (box.y + 40).toFixed(1),
            "text-anchor": "middle",
            fill: "var(--vk-fg-muted)",
            "font-family": "var(--vk-font-mono)",
            "font-size": "12"
          }, subStr));
        }

        (function bindClick(id) {
          ng.addEventListener("click", function () {
            toggleNode(id);
          });
        })(n.id);

        nodeLayer.appendChild(ng);
      }

      updateInspector(trace);
      syncControls();
    }

    function toggleNode(id) {
      state.selectedId = state.selectedId === id ? null : id;
      if (redrawSvg) redrawSvg();
    }

    /* Wire toolbar & keyboard node chip events */
    leftGroup.addEventListener("click", function (ev) {
      var btn = ev.target.closest("[data-vk-group]");
      if (!btn) return;
      var val = btn.getAttribute("data-vk-group") || null;
      state.activeGroup = state.activeGroup === val ? null : val;
      if (redrawSvg) redrawSvg();
    });

    nodeChipsWrap.addEventListener("click", function (ev) {
      var btn = ev.target.closest("[data-vk-node-id]");
      if (!btn) return;
      toggleNode(btn.getAttribute("data-vk-node-id"));
    });

    resetBtn.addEventListener("click", function () {
      state.selectedId = null;
      state.activeGroup = null;
      if (redrawSvg) redrawSvg();
    });

    redrawSvg = window.VK.fitSvg(
      svg,
      function (w) { return computeGeometry(w).height; },
      draw
    );
  }

  function hydrateAll() {
    var els = document.querySelectorAll("[data-vk-graph]");
    for (var i = 0; i < els.length; i++) {
      if (els[i].getAttribute("data-vk-hydrated") !== "true") {
        renderGraph(els[i]);
      }
    }
  }

  window.VK.renderGraph = renderGraph;
  document.addEventListener("DOMContentLoaded", hydrateAll);
})();
