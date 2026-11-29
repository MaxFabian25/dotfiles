# Visual Kit v2 HTML guide

Read this file when generating an interactive HTML visual from `show-me`. Command paths below are relative to this skill's folder (`../../` reaches the plugin root from `skills/show-me/`).

## Build and check commands

```bash
python3 ../../scripts/build.py \
  --input /abs/path/body.html \
  --output /abs/path/visual.html \
  --title "Short descriptive title" \
  --style nova \
  --mode t3

python3 ../../scripts/check.py --browser /abs/path/visual.html
```

- **`--style`**: `nova` (default, cobalt accent + Geist Sans and Mono), `vega` (quiet monochrome zinc for dense code/diffs), or `maia` (warm stone + Geist Serif headings for reading guides).
- **`--mode`**: `t3` (default, transparent `html`/`body` for `html_render`) or `standalone` (centered 980 px page with a built-in Light/Dark + Nova/Vega/Maia appearance bar).
- **`--features`**: auto-detected from `data-vk-*` attributes in `body.html`, or pass explicitly (`core,stepper,diagram,graph,sequence,fsm,chart,diff,playground`).
- **`check.py --browser`**: verifies Geist font resolution, rendered WCAG 2.1 contrast (`>= 4.5:1` text), zero JS errors, hydrated engines, zero horizontal overflow, and rendered text `>= 12 px` at both 390 px and 728 px.

## Declarative engines (write JSON, not raw SVG)

Every declarative block reads JSON from an embedded `<script type="application/json">` inside the container. When hand-writing inline JSON that contains `</script` or `<!--`, escape `<` as `\u003c` so the HTML parser does not close the script tag early (`build.py` escapes `--diffs` JSON automatically).

### 1. Directed architecture graph (`data-vk-graph`)

Automatic layered DAG layout (horizontal desktop, vertical mobile) with smooth Bezier edges, group filter chips, and click-to-trace upstream/downstream blast radius.

```html
<section class="vk-panel">
  <div class="vk-panel-head">
    <div><h2 class="vk-title">Request pipeline</h2><p class="vk-sub">Click any node to trace upstream callers and downstream dependents.</p></div>
  </div>
  <div data-vk-graph>
    <script type="application/json">
    {
      "ariaLabel": "Request pipeline architecture",
      "groups": [{"id": "edge", "label": "Edge"}, {"id": "core", "label": "Core"}],
      "nodes": [
        {"id": "api", "label": "HTTP Router", "sub": "router.ts:18", "group": "edge", "desc": "Validates payload with Schema.", "path": "src/http/router.ts:18"},
        {"id": "svc", "label": "Order Service", "sub": "orders.ts:44", "group": "core", "desc": "Runs idempotent state transition.", "path": "src/domain/orders.ts:44"},
        {"id": "db", "label": "Postgres", "sub": "sql.ts:12", "group": "core", "tone": "ok", "desc": "Serializable transaction.", "path": "src/db/sql.ts:12"}
      ],
      "edges": [
        {"from": "api", "to": "svc", "label": "decoded cmd"},
        {"from": "svc", "to": "db", "label": "tx write"}
      ]
    }
    </script>
  </div>
</section>
```

### 2. Scrubbable sequence diagram (`data-vk-sequence`)

Actors, lifelines, sync/async/return/self/note arrows with Prev/Next/Play/Show-all scrubber and arrow-key stepping.

```html
<section class="vk-panel">
  <div class="vk-panel-head"><div><h2 class="vk-title">Token refresh exchange</h2></div></div>
  <div data-vk-sequence>
    <script type="application/json">
    {
      "ariaLabel": "Token refresh sequence",
      "actors": [{"id": "cli", "label": "Client"}, {"id": "api", "label": "API"}, {"id": "auth", "label": "Auth"}],
      "steps": [
        {"from": "cli", "to": "api", "label": "GET /items", "kind": "sync", "detail": "Sends expired access token."},
        {"from": "api", "to": "cli", "label": "401 expired", "kind": "return", "tone": "warn", "detail": "Middleware rejects expired JWT."},
        {"from": "cli", "to": "auth", "label": "POST /refresh", "kind": "sync", "detail": "Rotates refresh token once."},
        {"from": "auth", "to": "cli", "label": "new token pair", "kind": "return", "tone": "ok", "detail": "Retries original request."}
      ]
    }
    </script>
  </div>
</section>
```

### 3. Live interactive state machine (`data-vk-fsm`)

Click legal event buttons to fire transitions live, inspect guards and actions, and step back or reset the trace log.

```html
<section class="vk-panel">
  <div class="vk-panel-head"><div><h2 class="vk-title">Circuit breaker states</h2></div></div>
  <div data-vk-fsm>
    <script type="application/json">
    {
      "ariaLabel": "Circuit breaker finite state machine",
      "initial": "closed",
      "states": [
        {"id": "closed", "label": "Closed", "tone": "ok", "desc": "Traffic flows normally; counts consecutive 5xx."},
        {"id": "open", "label": "Open", "tone": "danger", "desc": "Fails fast for 30 s without calling upstream."},
        {"id": "half", "label": "Half-open", "tone": "warn", "desc": "Allows one probe request to test recovery."}
      ],
      "transitions": [
        {"from": "closed", "to": "open", "event": "5xx_threshold", "guard": "failures >= 5", "action": "start 30s timer"},
        {"from": "open", "to": "half", "event": "cooldown_elapsed", "action": "arm probe"},
        {"from": "half", "to": "closed", "event": "probe_200", "action": "reset failures"},
        {"from": "half", "to": "open", "event": "probe_5xx", "action": "restart 30s timer"}
      ]
    }
    </script>
  </div>
</section>
```

### 4. Declarative charts (`data-vk-chart`)

Supports `bar`, `hbar`, `grouped`, `stacked`, `line`, `area`, `waterfall`, and `sparkline` with `VK.fitSvg` responsive 12 px sizing, `--vk-chart-1..6`, live hover/focus readout, and a built-in fold-out accessible data table.

```html
<section class="vk-panel">
  <div class="vk-panel-head"><div><h2 class="vk-title">Latency drops 48% after caching</h2></div></div>
  <div data-vk-chart>
    <script type="application/json">
    {
      "type": "grouped",
      "ariaLabel": "P95 latency before and after caching in milliseconds",
      "unit": "ms",
      "categories": ["Auth", "Search", "Checkout"],
      "series": [
        {"name": "Before", "values": [140, 320, 210]},
        {"name": "After", "values": [72, 165, 112]}
      ],
      "source": "Load test, 1,000 requests per route."
    }
    </script>
  </div>
</section>
```

### 5. Explorable playground and before/after compare (`data-vk-playground`, `data-vk-compare`)

- `data-vk-playground` binds declarative sliders, toggles, selects, and presets to safe arithmetic formula outputs (`.vk-kpis`) and an optional linked `"chart"` spec whose `series[].values` may contain formula strings (`build.py` bundles `chart.js` automatically when `"chart"` is present).
- `data-vk-compare` renders a side-by-side or toggleable Before/After comparison with automatic signed deltas (`+12`, `−48%`).

```html
<section class="vk-panel">
  <div class="vk-panel-head"><div><h2 class="vk-title">Retry backoff estimator</h2></div></div>
  <div data-vk-playground>
    <script type="application/json">
    {
      "presets": [{"label": "Fast", "values": {"base": 100, "retries": 3, "jitter": true}}],
      "controls": [
        {"id": "base", "type": "range", "label": "Base delay", "min": 50, "max": 500, "step": 50, "value": 200, "unit": "ms"},
        {"id": "retries", "type": "range", "label": "Retries", "min": 1, "max": 5, "step": 1, "value": 3},
        {"id": "jitter", "type": "toggle", "label": "Full jitter", "value": true}
      ],
      "outputs": [
        {"id": "worst", "label": "Worst-case wait", "expr": "base * (2 ^ retries - 1)", "unit": "ms"},
        {"id": "avg", "label": "Expected wait", "expr": "jitter ? worst / 2 : worst", "unit": "ms"}
      ]
    }
    </script>
  </div>
</section>

<section class="vk-panel">
  <div class="vk-panel-head"><div><h2 class="vk-title">Before vs. after cache</h2></div></div>
  <div data-vk-compare>
    <script type="application/json">
    {
      "beforeLabel": "Direct DB",
      "afterLabel": "Redis cache",
      "rows": [
        {"label": "P95 latency", "before": 320, "after": 165, "unit": "ms", "higherIsBetter": false},
        {"label": "Cache hit rate", "before": 0, "after": 89, "unit": "%", "higherIsBetter": true}
      ]
    }
    </script>
  </div>
</section>
```

### 6. Spring-animated stepper (`data-vk-stepper`)

Use `[data-vk-stepper]` with `.vk-tabs` (`role="tablist"`) and `[data-step-panel]` for guided walkthroughs with a sliding spring pill indicator, `ArrowLeft`/`ArrowRight`/`Home`/`End` keyboard nav, and `[data-step-highlight="s1,s2"]` synchronization.

```html
<section class="vk-panel" data-vk-stepper>
  <div class="vk-tabs" role="tablist" aria-label="Walkthrough steps">
    <button type="button" class="vk-tab" role="tab" data-step="s1" aria-selected="true">1. Parse</button>
    <button type="button" class="vk-tab" role="tab" data-step="s2" aria-selected="false">2. Validate</button>
  </div>
  <div data-step-panel="s1"><p>Decode raw input at the boundary.</p></div>
  <div data-step-panel="s2" hidden><p>Enforce invariants before persisting.</p></div>
</section>
```

## Visual rules

- Keep `html`, `body`, and `.vk-root` transparent in `t3` mode (zero `vh`, zero `height: 100%`, zero outer card).
- Reserve `Geist Mono` for code, file paths, diffs, and tabular figures; omit eyebrow kickers above headings, left-accent bars on rounded boxes, and entrance animations on load.
- Use `<button>` and `<details>` for all interactive controls.
