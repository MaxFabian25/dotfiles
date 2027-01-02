# Write one explanation for two destinations

Choose the example closest to the reader's question. The [Effect UI compiler](https://github.com/MaxFabian25/effect-visual) accepts a [model with just the inputs](comparisons.md) or a `VisualDocument` with a title and blocks. Use the same JSON for both outputs.

For annotated parts, illustrated steps, time snapshots, paired alternatives, enlarged details or worked equations, start with [six illustrated examples](figures.md). Use `"_tag": "Figure"` to show the full explanation in order. The examples below show how to add optional investigation.

| Reader's question | What to keep visible | Check a different answer |
| --- | --- | --- |
| [Can 22 hours cover five shifts?](workweek.json) | A fixed original, a trial, exact hours and the four-hour mark on each row. | Start each trial from **Original**. Move two hours from Tuesday. Then try one from Tuesday and one from Thursday. Both trials cover four days. The short day changes from Wednesday to Monday. |
| [Did the timeout undo the change?](counter.json) | The value at timeout beside the result of retrying. | Compare a lost request with a lost reply. Reusing the recorded ID yields 7 in both cases. A new ID yields 7 and 9. |
| [Why did the display skip fog?](receiver.json) | Each broadcast beside the selected station and the display at that moment. | At step three, find the previous switch. Swap those events mentally. The final display stays the same and the earlier display changes. |

For plans, rates, paired changes, uneven dates, missing data, uncertainty, linked charts or a request timeline, see [Decisions and data](decisions-and-data.md). For objects, flows, places, design choices or motion, [choose a scene](#choose-a-scene).

## Compile and inspect

In the commands below, `spec.json` is your input file. Compile the destinations you need. The resulting pages work offline.

```bash
effect-visual compile --input spec.json --mode standalone --output report.html --check
effect-visual compile --input spec.json --mode t3 --output inline.html --check
effect-visual check --browser report.html inline.html
```

- **T3** is transparent. The compiler warns above 512,000 bytes. When it warns, first remove what repeats, never a case that changes the answer.
- **Standalone** gives the question more space and puts appearance settings at the end. Use `--style nova` (default), `vega` or `maia` for either destination. Each uses embedded Latin Geist and Geist Mono. Check fallback glyphs for other scripts.
- **Validation.** Unknown fields fail strict decoding. Run `effect-visual schema` for the available models and blocks. If a name is missing, update the compiler before using the example. For a model, leave out `--title`. The static check regenerates the document from the embedded inputs and compares it with the saved result.
- **Browser check.** With `agent-browser`, the checker samples the initial render in light and dark at 390 and 728 CSS pixels and tries a change on supported controls. It checks text size, contrast, accessible names, page overflow and chart evidence inside nested viewports. On a clipping or overlap diagnostic, shorten a label without losing its meaning, switch to horizontal bars or split the question. Keep visible text at least 12 px.
- **First read.** Read each output yourself at 390 and 728 px, from top to bottom, without clicking, hovering, changing tabs or playing anything. Compare every figure with its source. The browser check flags hidden annotations, missing frames, empty paths, overlapping labels, and misplaced [measured edges](figures.md#measure-a-path). Verify unmeasured geometry and the claims yourself.
- **Print preview.** Check that the question, every outcome, the reason, the units and the limits survive on paper. Look for lost labels, missing steps and awkward page breaks, such as one that splits an illustration or parts it from its explanation.
- **Optional controls.** Try the keyboard and pointer yourself. Highlight a step or change an assumption, and try a case that could disprove the claim. Compare the decisive values, units, labels, table and conclusion with the source in both outputs. Check the narrowest expected pane too. Reverse the change, try the reset, and check that the original values and focus still make sense.

## Give the page its own meaning

Use the title for the subject, as [Look and words](look.md#words) says. Supply all four nonblank fields of `context` for a freestanding explanation. Use the date of the evidence, label illustrative data, and say what the model leaves out. The compiler displays the supplied claims. You verify their accuracy.

```json
{
  "title": "Response time of three routes before and after",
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
  "subtitle": "The router checks the request. The order service decides what to change and writes the result to Postgres.",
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

### 2. `Sequence` (message timeline with optional replay)

```json
{
  "_tag": "Sequence",
  "title": "An order that is saved without a confirmation",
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

A chart takes up to six series, each in its own colour. Split a larger comparison into several charts. For a `waterfall`, see [the `ending` field](decisions-and-data.md#did-time-pass-or-is-a-measurement-missing).

### 5. `Playground` (controls, chained outputs and an optional chart driven by the controls)

```json
{
  "_tag": "Playground",
  "title": "Waiting time that three retries add",
  "subtitle": "With a 200 ms base, the three limits are 200, 400 and 800 ms. Waiting the full time adds 1,400 ms. Drawing uniformly from zero to each limit halves the expected wait to 700 ms.",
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
- **`Stepper`** follows one object in a continuous list. Show the new information at each step: `{ "_tag": "Stepper", "title": "One order from saving to timeout", "steps": [{ "id": "saved", "label": "Save", "summary": "The store records order 42.", "code": "42  saved" }, { "id": "lost", "label": "Timeout", "summary": "The app missed the reply. The order still exists.", "code": "42  reply lost" }] }`
- **`Panel`** explains a limit or a next step: `{ "_tag": "Panel", "title": "The limit of what a timeout shows", "paragraphs": ["A timeout tells the app that it missed a reply."], "callout": { "tone": "warn", "text": "The order may already exist." }, "checklist": ["Look up order 42 before retrying."] }`

## Choose a scene

### Where did a value change?

Use `Graph` to trace dependencies and [`Illustration`](illustration.json) to show what each object contains. Pick one recognizable value. Follow it through at least two steps. For each `repository`, `file`, `database` or `screen`, give a short `label`, representative lines of `contents` and a `detail` that explains what passes to the next step. Leave out secrets and unrelated fields.

In the example, order 42 starts with the note “Call first”. The line `write({ id })` in `save.ts` drops the note. The saved row has `note: null` and the page reloads without it. Could a display fix recover the note? Check the row before answering.

### What should the reader be able to inspect?

- **A route through a total.** Use [`Flow`](flow.json) for two columns of categories. Give each source and destination pair one positive value in the same unit. Check both totals. The app supplied 12 of the 18 retries, but only 12 of its 40 orders needed a retry.
- **A place.** Use [`Map`](map.json) when location explains the answer. Give each place a name, latitude, longitude and detail. Supply local `outlines` as polygons of at least three coordinates each. The example needs the coastlines to show why the school requires a crossing. Use the local projection for orientation, not navigation. The page needs no tile service.
- **A design choice.** Use [`Variants`](variants.json) for two or more named, editable drafts. Try the same longer action label beside the text (`inline`) and below it (`stacked`). Hold the emphasis (`solid` or `outline`) constant to judge layout alone. Switch back to check that each draft retained its own edits. Reset restores the starting drafts.
- **Motion in three dimensions.** Use [`Simulation`](simulation.json) when depth or time changes the explanation. State the units and duration. Give each body a radius, starting position, velocity and optional constant acceleration in three axes, with `y` up. For a circular path, use an orbit radius and period instead. Set `orbit: 0` for a fixed center. Label assumptions such as omitted drag.

For motion, show the key [snapshots](snapshots.json) or give the positions at each decisive time before any playback. In the throws example both throws reach five metres at one second and land at two seconds. Rotate and tilt the view to check that the heights stay the same even when the paths appear to separate.

## Make the evidence easy to inspect

- Use two `hbar` series for an original and a trial on a common scale. Put the threshold in `referenceLine`: `{ "label": "Daily minimum", "value": 4 }`. The selected row shows its difference from the target.
- In a `Playground`, use a `Range` for many values, a `Toggle` for a switch or a `Select` with `"display": "radio"` for a few visible choices. Use a regular `Select` for a longer list. Compute outputs in order. Chart expressions and `feedback` rules can refer to controls and named outputs. Each matching rule adds a sentence. In the shift example, `{ "when": "covered == 5 && hours == 22", "text": "All five shifts fit the original budget." }` checks the result and cost together. Try **Add three hours** to make sure the sentence disappears.
- Theme tokens carry color. Keep aligned quantities beside their marks.

## Bring a trial back to chat

In T3 and in the offline file, **Copy current scenario** copies a snapshot of one block. The reader chooses what to paste. The page never sends it to chat.

1. Set the `Playground` controls, choose a `Variants` draft, or pause a `Simulation`. For `Map`, `Illustration` and `Flow`, select a place, step or route. For `Chart`, `Linked`, `Scatter` and `Requests`, select the reading explicitly. Hover alone is temporary.
2. Choose **Copy current scenario** before resetting or reloading. If the host blocks clipboard access, select and copy the text that appears. A reload starts over.
3. Check the values and remove private details before pasting the text with the follow-up question. For example, “At five hours per shift, why does this plan leave Wednesday short?” If copy is unavailable, state the changed settings and their exact values in plain language.
