/* Visual Kit v2 stepper runtime: APG tablist with spring sliding pill indicator,
 * full keyboard navigation, polite live-region announcements, step highlights, and Prev/Next controls. */
window.VK = window.VK || {};

(function initSteppers() {
  function initStepper(root) {
    if (!root || root._vkStepperInit) return;
    var tabs = Array.from(root.querySelectorAll('[role="tab"][data-step]'));
    var panels = Array.from(root.querySelectorAll("[data-step-panel]"));
    if (!tabs.length) return;
    root._vkStepperInit = true;

    var tablist = root.querySelector('[role="tablist"]') || tabs[0].parentElement;
    var prevBtns = Array.from(root.querySelectorAll("[data-vk-prev]"));
    var nextBtns = Array.from(root.querySelectorAll("[data-vk-next]"));

    var liveRegion = root.querySelector(".vk-sr-only[aria-live]");
    if (!liveRegion) {
      liveRegion = document.createElement("div");
      liveRegion.className = "vk-sr-only";
      liveRegion.setAttribute("aria-live", "polite");
      liveRegion.setAttribute("aria-atomic", "true");
      root.appendChild(liveRegion);
    }

    var activeIndex = 0;

    function syncIndicator() {
      if (tablist && window.VK.syncTabIndicator) {
        window.VK.syncTabIndicator(tablist);
      }
    }

    function syncHighlights(stepId) {
      root.querySelectorAll("[data-step-highlight]").forEach(function (el) {
        var raw = el.getAttribute("data-step-highlight") || "";
        var ids = raw.split(",").map(function (s) { return s.trim(); }).filter(Boolean);
        var on = ids.indexOf(stepId) !== -1;
        el.setAttribute("data-active", on ? "true" : "false");
      });
    }

    function syncNavButtons() {
      var atStart = activeIndex <= 0;
      var atEnd = activeIndex >= tabs.length - 1;
      prevBtns.forEach(function (btn) { btn.disabled = atStart; });
      nextBtns.forEach(function (btn) { btn.disabled = atEnd; });
    }

    function activate(stepId, moveFocus, announce) {
      var foundIdx = -1;
      tabs.forEach(function (t, i) {
        var on = t.dataset.step === stepId;
        if (on) foundIdx = i;
        t.setAttribute("aria-selected", String(on));
        t.tabIndex = on ? 0 : -1;
        if (on && moveFocus) t.focus();
      });

      if (foundIdx === -1) return;
      activeIndex = foundIdx;

      panels.forEach(function (p) {
        p.hidden = p.dataset.stepPanel !== stepId;
      });

      syncHighlights(stepId);
      syncNavButtons();
      syncIndicator();

      if (announce) {
        var label = (tabs[activeIndex].textContent || "").trim();
        liveRegion.textContent = "Step " + (activeIndex + 1) + " of " + tabs.length + (label ? ": " + label : "");
      }

      root.dispatchEvent(new CustomEvent("vk:step", {
        detail: { step: stepId, index: activeIndex, total: tabs.length },
        bubbles: true
      }));
    }

    tabs.forEach(function (tab, idx) {
      tab.addEventListener("click", function () {
        activate(tab.dataset.step, false, true);
      });
      tab.addEventListener("keydown", function (e) {
        if (e.key === "ArrowRight") {
          e.preventDefault();
          activate(tabs[(idx + 1) % tabs.length].dataset.step, true, true);
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          activate(tabs[(idx - 1 + tabs.length) % tabs.length].dataset.step, true, true);
        } else if (e.key === "Home") {
          e.preventDefault();
          activate(tabs[0].dataset.step, true, true);
        } else if (e.key === "End") {
          e.preventDefault();
          activate(tabs[tabs.length - 1].dataset.step, true, true);
        }
      });
    });

    prevBtns.forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (activeIndex > 0) {
          activate(tabs[activeIndex - 1].dataset.step, false, true);
        }
      });
    });

    nextBtns.forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (activeIndex < tabs.length - 1) {
          activate(tabs[activeIndex + 1].dataset.step, false, true);
        }
      });
    });

    if (tablist) {
      if (typeof ResizeObserver === "function") {
        new ResizeObserver(function () {
          syncIndicator();
        }).observe(tablist);
      }
      window.addEventListener("resize", syncIndicator);
    }

    var initial = tabs.find(function (t) { return t.getAttribute("aria-selected") === "true"; }) || tabs[0];
    activate(initial.dataset.step, false, false);
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(syncIndicator);
    }
  }

  function hydrateAll() {
    document.querySelectorAll("[data-vk-stepper]").forEach(initStepper);
  }

  window.VK.initStepper = initStepper;

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", hydrateAll);
  } else {
    hydrateAll();
  }
})();
