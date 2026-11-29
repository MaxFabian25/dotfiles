/* Visual Kit v2 core runtime: shared utilities, safe escaping, JSON spec loader,
 * responsive SVG fitter (1:1 CSS pixel viewBox), and standalone theme/style bar. */
window.VK = window.VK || {};

(function initCore() {
  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function readSpec(el, attrName) {
    var inlineAttr = el.getAttribute(attrName);
    if (inlineAttr && inlineAttr.trim().charAt(0) === "{") {
      try { return JSON.parse(inlineAttr); } catch (e) { console.error("VK: invalid inline JSON", e); return null; }
    }
    var script = el.querySelector('script[type="application/json"]');
    if (script) {
      try { return JSON.parse(script.textContent || "{}"); } catch (e) { console.error("VK: invalid script JSON", e); return null; }
    }
    if (inlineAttr) {
      var ref = document.getElementById(inlineAttr);
      if (ref) {
        try { return JSON.parse(ref.textContent || "{}"); } catch (e) { console.error("VK: invalid referenced JSON", e); return null; }
      }
    }
    return null;
  }

  function fitSvg(svgOrSelector, height, drawFn) {
    var svg = typeof svgOrSelector === "string"
      ? document.querySelector(svgOrSelector)
      : svgOrSelector;
    if (!svg || typeof drawFn !== "function") return;

    function render() {
      var parent = svg.parentElement;
      var avail = svg.getBoundingClientRect().width;
      if ((!avail || avail < 40) && parent) {
        var cs = getComputedStyle(parent);
        avail = parent.clientWidth - parseFloat(cs.paddingLeft || "0") - parseFloat(cs.paddingRight || "0");
      }
      var w = Math.max(240, Math.floor(avail || 640));
      var h = typeof height === "function" ? height(w) : height;
      svg.setAttribute("viewBox", "0 0 " + w + " " + h);
      svg.setAttribute("width", String(w));
      svg.setAttribute("height", String(h));
      drawFn(svg, w, h);
    }

    render();
    if (typeof ResizeObserver === "function" && svg.parentElement) {
      var lastW = 0;
      new ResizeObserver(function () {
        var cur = Math.floor(svg.parentElement.clientWidth || 0);
        if (Math.abs(cur - lastW) >= 2) {
          lastW = cur;
          render();
        }
      }).observe(svg.parentElement);
    }
    return render;
  }

  function formatDelta(val, unit) {
    var n = Number(val);
    if (!isFinite(n)) return String(val);
    var sign = n > 0 ? "+" : n < 0 ? "\u2212" : "";
    var abs = Math.abs(n).toLocaleString();
    return sign + abs + (unit ? " " + unit : "");
  }

  /* Sliding spring indicator for .vk-tabs containers */
  function syncTabIndicator(tablist) {
    if (!tablist) return;
    var active = tablist.querySelector('[role="tab"][aria-selected="true"]');
    var ind = tablist.querySelector(".vk-tab-indicator");
    if (!ind) {
      ind = document.createElement("span");
      ind.className = "vk-tab-indicator";
      ind.setAttribute("aria-hidden", "true");
      tablist.insertBefore(ind, tablist.firstChild);
    }
    if (!active) { ind.style.opacity = "0"; return; }
    var listRect = tablist.getBoundingClientRect();
    var tabRect = active.getBoundingClientRect();
    if (!tabRect.width) return;
    ind.style.opacity = "1";
    ind.style.width = tabRect.width + "px";
    ind.style.height = tabRect.height + "px";
    ind.style.transform = "translate(" + (tabRect.left - listRect.left) + "px, " + (tabRect.top - listRect.top) + "px)";
  }

  /* Optional standalone chrome switcher (only renders when body[data-mode="standalone"]) */
  function initStandaloneBar() {
    if (document.body.dataset.mode !== "standalone") return;
    if (document.querySelector(".vk-standalone-bar")) return;
    var root = document.querySelector(".vk-root");
    if (!root) return;
    var bar = document.createElement("div");
    bar.className = "vk-standalone-bar";
    bar.setAttribute("role", "region");
    bar.setAttribute("aria-label", "Appearance controls");
    var styles = ["nova", "vega", "maia"];
    var curStyle = root.dataset.style || "nova";
    var styleBtns = styles.map(function (s) {
      var label = s.charAt(0).toUpperCase() + s.slice(1);
      return '<button type="button" class="vk-pill-btn" data-vk-set-style="' + s + '" aria-pressed="' + (s === curStyle) + '">' + label + "</button>";
    }).join("");
    bar.innerHTML =
      '<div class="vk-pill-group" role="group" aria-label="Style preset">' + styleBtns + "</div>" +
      '<button type="button" class="vk-pill-btn" data-vk-toggle-scheme aria-pressed="false">Light / Dark</button>';
    root.insertBefore(bar, root.firstChild);

    bar.querySelectorAll("[data-vk-set-style]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var next = btn.getAttribute("data-vk-set-style");
        root.dataset.style = next;
        bar.querySelectorAll("[data-vk-set-style]").forEach(function (b) {
          b.setAttribute("aria-pressed", String(b.getAttribute("data-vk-set-style") === next));
        });
      });
    });

    var schemeBtn = bar.querySelector("[data-vk-toggle-scheme]");
    if (schemeBtn) {
      schemeBtn.addEventListener("click", function () {
        var htmlEl = document.documentElement;
        var darkNow = htmlEl.dataset.colorScheme
          ? htmlEl.dataset.colorScheme === "dark"
          : window.matchMedia("(prefers-color-scheme: dark)").matches;
        var next = darkNow ? "light" : "dark";
        htmlEl.dataset.colorScheme = next;
        htmlEl.style.colorScheme = next;
        schemeBtn.setAttribute("aria-pressed", String(next === "dark"));
      });
    }
  }

  window.VK.esc = esc;
  window.VK.readSpec = readSpec;
  window.VK.fitSvg = fitSvg;
  window.VK.formatDelta = formatDelta;
  window.VK.syncTabIndicator = syncTabIndicator;

  document.addEventListener("DOMContentLoaded", initStandaloneBar);
})();
