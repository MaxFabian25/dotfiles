# `effect-visual` JSON spec guide

Read this file when generating an interactive HTML visual from `show-me`. Visuals are compiled from strict Effect Schema JSON specs by the `effect-visual` CLI (`MaxFabian25/effect-visual`), producing a self-contained `@effect/ui` HTML5 file with WCAG-audited OKLCH themes (`nova`, `vega`, `maia`) and Geist typography.

## Commands

```bash
effect-visual compile \
  --input /abs/path/spec.json \
  --output /abs/path/visual.html \
  --style nova \
  --mode t3 \
  --check

effect-visual check --browser /abs/path/visual.html
```

- **`--style`**: `nova` (default, cobalt accent + Geist Sans and Mono), `vega` (monochrome zinc for dense code/diffs), or `maia` (warm stone + Geist Serif headings).
- **`--mode`**: `t3` (default, transparent `html`/`body` for `html_render`, 512 KB cap) or `standalone` (980 px centered page with Light/Auto/Dark + Nova/Vega/Maia controls).
- **Strict schema decoding**: `effect-visual compile` validates with `{ onExcessProperty: "error" }`, so unknown keys fail immediately with exact diagnostics.

## Top-level `VisualDocument`

```json
{
  "title": "Short descriptive title",
  "style": "nova",
  "mode": "t3",
  "blocks": []
}
```

## Declarative `VisualBlock` `_tag` kinds

### 1. `Graph` (layered DAG with zoom, scroll, group filters, and blast radius)

```json
{
  "_tag": "Graph",
  "title": "Request pipeline",
  "subtitle": "Click any node to trace upstream callers and downstream dependents.",
  "ariaLabel": "Request pipeline architecture",
  "groups": [{ "id": "edge", "label": "Edge" }, { "id": "core", "label": "Core" }],
  "nodes": [
    { "id": "api", "label": "HTTP Router", "sub": "router.ts:18", "group": "edge", "desc": "Validates payload with Schema.", "path": "src/http/router.ts:18" },
    { "id": "svc", "label": "Order Service", "sub": "orders.ts:44", "group": "core", "desc": "Runs idempotent state transition.", "path": "src/domain/orders.ts:44" },
    { "id": "db", "label": "Postgres", "sub": "sql.ts:12", "group": "core", "tone": "ok", "desc": "Serializable transaction.", "path": "src/db/sql.ts:12" }
  ],
  "edges": [
    { "from": "api", "to": "svc", "label": "decoded cmd" },
    { "from": "svc", "to": "db", "label": "tx write" }
  ]
}
```

### 2. `Sequence` (scrubbable message timeline)

```json
{
  "_tag": "Sequence",
  "title": "Token refresh exchange",
  "ariaLabel": "Token refresh sequence",
  "actors": [{ "id": "cli", "label": "Client" }, { "id": "api", "label": "API" }, { "id": "auth", "label": "Auth" }],
  "steps": [
    { "from": "cli", "to": "api", "label": "GET /items", "kind": "sync", "detail": "Sends expired access token." },
    { "from": "api", "to": "cli", "label": "401 expired", "kind": "return", "tone": "warn", "detail": "Middleware rejects expired JWT." },
    { "from": "cli", "to": "auth", "label": "POST /refresh", "kind": "sync", "detail": "Rotates refresh token once." },
    { "from": "auth", "to": "cli", "label": "new token pair", "kind": "return", "tone": "ok", "detail": "Retries original request." }
  ]
}
```

### 3. `Fsm` (live interactive state machine)

```json
{
  "_tag": "Fsm",
  "title": "Circuit breaker states",
  "ariaLabel": "Circuit breaker finite state machine",
  "initial": "closed",
  "states": [
    { "id": "closed", "label": "Closed", "tone": "ok", "desc": "Traffic flows normally." },
    { "id": "open", "label": "Open", "tone": "danger", "desc": "Fails fast for 30 s." },
    { "id": "half", "label": "Half-open", "tone": "warn", "desc": "Admits one probe request." }
  ],
  "transitions": [
    { "from": "closed", "to": "open", "event": "5xx_threshold", "guard": "failures >= 5", "action": "start 30 s timer" },
    { "from": "open", "to": "half", "event": "cooldown_done", "action": "arm probe" },
    { "from": "half", "to": "closed", "event": "probe_200", "action": "reset failures" },
    { "from": "half", "to": "open", "event": "probe_5xx", "action": "restart timer" }
  ]
}
```

### 4. `Chart` (`bar`, `hbar`, `grouped`, `stacked`, `line`, `area`, `waterfall`, `sparkline`)

```json
{
  "_tag": "Chart",
  "title": "Latency drops 48% after caching",
  "ariaLabel": "P95 latency before and after caching in milliseconds",
  "chartType": "grouped",
  "unit": "ms",
  "categories": ["Auth", "Search", "Checkout"],
  "series": [
    { "name": "Before", "values": [140, 320, 210] },
    { "name": "After", "values": [72, 165, 112] }
  ],
  "source": "Load test, 1,000 requests per route."
}
```

### 5. `Playground` (controls, chained outputs, and optional embedded linked chart)

```json
{
  "_tag": "Playground",
  "title": "Retry backoff estimator",
  "presets": [{ "label": "Fast", "values": { "base": 100, "retries": 3, "jitter": true } }],
  "controls": [
    { "_tag": "Range", "id": "base", "label": "Base delay", "min": 50, "max": 500, "step": 50, "value": 200, "unit": "ms" },
    { "_tag": "Range", "id": "retries", "label": "Retries", "min": 1, "max": 5, "step": 1, "value": 3 },
    { "_tag": "Toggle", "id": "jitter", "label": "Full jitter", "value": true }
  ],
  "outputs": [
    { "id": "worst", "label": "Worst-case wait", "expr": "base * (2 ^ retries - 1)", "unit": "ms" },
    { "id": "avg", "label": "Expected wait", "expr": "jitter ? worst / 2 : worst", "unit": "ms" }
  ],
  "chart": {
    "ariaLabel": "Expected delay per attempt in milliseconds",
    "chartType": "bar",
    "unit": "ms",
    "categories": ["Attempt 1", "Attempt 2", "Attempt 3"],
    "series": [{ "name": "Delay", "values": ["jitter ? base / 2 : base", "jitter ? base : base * 2", "jitter ? base * 2 : base * 4"] }]
  }
}
```

### 6. `Compare`, `Stepper`, and `Panel`

- **`Compare`**: `{ "_tag": "Compare", "title": "...", "beforeLabel": "Before", "afterLabel": "After", "rows": [{ "label": "P95", "before": 320, "after": 165, "unit": "ms", "higherIsBetter": false }] }`
- **`Stepper`**: `{ "_tag": "Stepper", "title": "...", "steps": [{ "id": "s1", "label": "1. Parse", "summary": "...", "code": "...", "lang": "ts" }] }`
- **`Panel`**: `{ "_tag": "Panel", "title": "...", "paragraphs": ["..."], "code": "...", "lang": "ts", "callout": { "tone": "warn", "text": "..." }, "checklist": ["..."] }`

## Visual restraint and prompt handback

- Keep colours bound to theme tokens (never hardcode light or dark palette literals). Use a single series colour for one measure and distinct series colours only for persistent identity; avoid decorative borders or strokes on filled quantitative marks.
- Restrict weights to `400` and `500`, apply `tabular-nums` to changing numbers, and size SVGs to their container without shrinking a fixed `viewBox` below 11–12 px visible text.
- When a `Playground` lets the user tune parameters to feed back into a design or code decision, include a concise natural-language summary covering only non-default choices and pairing qualitative phrasing with exact values.
