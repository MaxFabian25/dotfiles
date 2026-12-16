# Write one explanation for two destinations

Choose the example closest to the reader's question. Each link opens a complete `VisualDocument` for the [Effect UI compiler](https://github.com/MaxFabian25/effect-visual). Use the same JSON for both outputs.

| Reader's question | What to keep visible | Check a different answer |
| --- | --- | --- |
| [Can 22 hours cover five shifts?](workweek.json) | A fixed original, a trial, exact hours and the four-hour mark on each row. | Move two hours from Tuesday. Then try one from each donor. Both trials cover four days. The short day changes from Wednesday to Monday. |
| [Did the timeout undo the change?](counter.json) | The value at timeout beside the result of retrying. | Compare a lost request with a lost reply. Reusing the recorded ID yields 7 in both cases. A new ID yields 7 and 9. |
| [Why did the display skip fog?](receiver.json) | Each broadcast beside the selected station and the display at that moment. | At step three, find the previous switch. Swap those events mentally. The final display stays the same and the earlier display changes. |

## Compile and inspect

In the commands below, `spec.json` is your input file. Compile the destinations you need. The first run of the compiler may install its dependencies. The resulting pages work offline.

```bash
effect-visual compile --input spec.json --mode t3 --output inline.html --check
effect-visual compile --input spec.json --mode standalone --output report.html --check
effect-visual check --browser inline.html report.html
```

- **T3** is transparent. The compiler warns above 512,000 bytes. Keep the smallest example that still demonstrates the distinction.
- **Standalone** gives the question more space and puts appearance settings at the end. Use `--style nova` (default), `vega` or `maia` for either destination. Each uses embedded Latin Geist and Geist Mono. Check fallback glyphs for other scripts.
- **Validation.** Unknown fields fail strict decoding. Run `effect-visual schema` for the block overview. If your compiler predates `context`, update it before using these examples.
- **Browser check.** With `agent-browser`, inspect the initial render in light and dark at 390 and 728 CSS pixels. This samples text size, contrast, accessible names, page overflow and chart evidence inside nested viewports. On a clipping or overlap diagnostic, shorten a label without losing its meaning, switch to horizontal bars or split the question. Keep visible text at least 12 px.
- **Changed states.** Try the keyboard and pointer. Move one step, change an assumption, and reverse it. Compare the decisive values, units, labels, table, source and conclusion with the input in both outputs. A missing measurement must stay distinct from zero. Check the narrowest expected pane too.

## Give the page its own meaning

Use the title for the question. Supply all four nonblank fields of `context` for a freestanding explanation. Use the date of the evidence, label illustrative data, and say what the model leaves out. The compiler displays the supplied claims. You verify their accuracy.

```json
{
  "title": "Which route saved the most time?",
  "context": {
    "source": "Fictional load test, 1,000 requests per route",
    "date": "16 December 2026",
    "conclusion": "Search saved 155 ms at the 95th percentile, the biggest drop.",
    "limits": "These three routes use a warm cache. Cold starts are outside this comparison."
  },
  "blocks": [
    {
      "_tag": "Compare",
      "title": "Time by route",
      "beforeLabel": "Before",
      "afterLabel": "After",
      "rows": [
        { "label": "Auth", "before": 140, "after": 72, "unit": "ms", "higherIsBetter": false },
        { "label": "Search", "before": 320, "after": 165, "unit": "ms", "higherIsBetter": false },
        { "label": "Checkout", "before": 210, "after": 112, "unit": "ms", "higherIsBetter": false }
      ]
    }
  ]
}
```

## Block examples

Put each block in `blocks`. Choose the form by the evidence: dependencies, order, state, quantity or an adjustable assumption.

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
  "title": "Did the order go through?",
  "ariaLabel": "The store saves the order before the confirmation goes missing",
  "actors": [{ "id": "app", "label": "App" }, { "id": "shop", "label": "Store" }, { "id": "db", "label": "Database" }],
  "steps": [
    { "from": "app", "to": "shop", "label": "Order 42", "kind": "sync", "detail": "The app sends one order." },
    { "from": "shop", "to": "db", "label": "Save 42", "kind": "sync", "detail": "The store records the order." },
    { "from": "db", "to": "shop", "label": "Saved", "kind": "return", "tone": "ok", "detail": "Order 42 now exists." },
    { "from": "shop", "to": "app", "label": "Reply lost", "kind": "return", "tone": "warn", "detail": "The store sends a confirmation. It never arrives at the app." }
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
  "title": "Search latency fell from 320 to 165 ms",
  "ariaLabel": "P95 latency before and after caching in milliseconds",
  "chartType": "hbar",
  "unit": "ms",
  "categories": ["Auth", "Search", "Checkout"],
  "series": [
    { "name": "Before", "values": [140, 320, 210] },
    { "name": "After", "values": [72, 165, 112] }
  ],
  "source": "Fictional load test, 1,000 requests per route."
}
```

### 5. `Playground` (controls, chained outputs, and optional embedded linked chart)

```json
{
  "_tag": "Playground",
  "title": "How long do three retries add?",
  "presets": [{ "label": "Fast", "values": { "base": 100, "jitter": true } }],
  "controls": [
    { "_tag": "Range", "id": "base", "label": "Base delay", "min": 50, "max": 500, "step": 50, "value": 200, "unit": "ms" },
    { "_tag": "Toggle", "id": "jitter", "label": "Use a uniform random delay from zero to each limit", "value": true }
  ],
  "outputs": [
    { "id": "worst", "label": "Worst-case wait", "expr": "base * (1 + 2 + 4)", "unit": "ms" },
    { "id": "avg", "label": "Expected wait", "expr": "jitter ? worst / 2 : worst", "unit": "ms" }
  ],
  "chart": {
    "ariaLabel": "Expected delay per attempt in milliseconds",
    "chartType": "hbar",
    "unit": "ms",
    "categories": ["Attempt 1", "Attempt 2", "Attempt 3"],
    "series": [{ "name": "Delay", "values": ["jitter ? base / 2 : base", "jitter ? base : base * 2", "jitter ? base * 2 : base * 4"] }]
  }
}
```

### 6. `Compare`, `Stepper` and `Panel`

- **`Compare`** puts values side by side. Use the complete route comparison above, or one row: `{ "_tag": "Compare", "title": "Search time", "beforeLabel": "Before", "afterLabel": "After", "rows": [{ "label": "95th percentile", "before": 320, "after": 165, "unit": "ms", "higherIsBetter": false }] }`
- **`Stepper`** follows one object. Keep the deciding event as the reader moves on: `{ "_tag": "Stepper", "title": "What happened to the order?", "steps": [{ "id": "saved", "label": "Save", "summary": "The store records order 42.", "code": "42  saved" }, { "id": "lost", "label": "Timeout", "summary": "The app missed the reply. The order still exists.", "code": "42  saved\n42  reply lost" }] }`
- **`Panel`** explains a limit or a next step: `{ "_tag": "Panel", "title": "What can the app conclude?", "paragraphs": ["A timeout tells the app that it missed a reply."], "callout": { "tone": "warn", "text": "The order may already exist." }, "checklist": ["Look up order 42 before retrying."] }`

## Make the evidence easy to inspect

- Use two `hbar` series for an original and a trial on a common scale. Put the threshold in `referenceLine`: `{ "label": "Daily minimum", "value": 4 }`. The selected row shows its difference from the target. Keep differences meaningful even with color removed.
- In a `Playground`, use a `Range` for many values, a `Toggle` for a switch or a `Select` with `"display": "radio"` for a few visible choices. Use a regular `Select` for a longer list. Compute outputs in order. Chart expressions and `feedback` rules can refer to controls and named outputs. Each matching rule adds a sentence. For example, `x` in the shift example counts the hours moved to Monday. `{ "when": "x == 1", "text": "Monday needs 1 h." }` identifies the right day even when two trials have the same total shortfall. Check an intermediate result and Reset.
- Theme tokens carry color. Use a stable label, shape or position as a second cue. Keep aligned quantities beside their marks. Let text and rules group the figure instead of framing every section as a card.
- For a choice that will inform code or design, hand back the changes from the default in plain language with their exact values.
