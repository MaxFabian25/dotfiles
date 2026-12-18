# Choose a figure

Read the row that matches the question. Open its JSON example and adapt the drawing and explanation together. Each example is a complete input to the [compiler](html-kit.md#compile-and-inspect).

| Question | Drawing | What the reader should see |
| --- | --- | --- |
| [How can a small push lift a heavy load?](mechanism.json) | Annotated cutaway | Expose the working parts. Connect each numbered part to its job. Draw the input, the output and the tradeoff: four times the force, one quarter of the travel. |
| [Why is a pinhole image upside down?](process.json) | Continuous illustrated steps | Follow the same objects through each step. Retain the first light ray when you add the second so the reader sees where they cross. |
| [How far does a car travel before you brake?](snapshots.json) | Snapshots in time | Freeze the important moments. Label the actual times, here 0, 1 and 3 seconds. Keep the road, origin and tick spacing fixed. |
| [Which requests have to finish sooner?](alternatives.json) | Two alternatives | Use matching axes, units and labels. Move only the deadline. The hatched area shows exactly how much each request overruns. |
| [Why does one lamp stay lit?](system.json) | Overview and enlarged detail | Draw the complete circuit. Identify the fault, enlarge that part and trace the path that still works. Keep names consistent across views. |
| [Why add 9 to x² + 6x?](derivation.json) | Visual derivation | Put each equation beside the operation that justifies it. Show both strips, the gap and the tile that fills it. Check with one concrete value. |

## Draw the evidence

Use a `Figure` when the shape, spatial relationship or transformation carries the explanation. For measured data, prefer the [chart and comparison blocks](decisions-and-data.md) that calculate positions from values. Use `Stepper` for an ordered text or code walkthrough.

- **Composition.** Give the block a `title`, optional `subtitle`, `layout`, shared `height` and one or more `frames`. Use `sequence` for a single drawing or consecutive steps. Use `parallel` to align two alternatives. The second follows the first on a narrow screen.
- **Frame.** Give it a short `label`, a `caption` that explains why this step matters and a `drawing`, a plain-text `equation` or both. Use the same coordinates for unchanged parts. When magnifying a detail, identify its original location and mark the change in scale.
- **Drawing.** Describe the takeaway in `alt`. Supply one or more `paths` in back-to-front order. Each `d` holds SVG path data, such as `M40 20H280V120H40Z` for a rectangle. Coordinates start at the top left. The drawing is 320 units wide and 80 to 400 units high. Keep the full stroke inside the drawing.
- **Line and fill.** A path defaults to an `ink` stroke 1.5 units wide and `none` for fill. Use `stroke`, `fill`, `width` (0.5 to 12) and `dash: true` as needed. Paint names are `ink`, `muted`, `accent`, `ok`, `warn`, `paper`, `tint` and `none`. Use position, shape, a pattern or a label to carry the meaning in black and white.
- **Labels.** Write short `labels` directly on the drawing. Each has `x`, `y` (the text baseline), `text` and an optional `anchor`: `start`, `middle` or `end`. For longer explanations, place `notes` with `x`, `y`, `label` and `text`. Each point gets a numbered marker and a matching visible note. Leave space for a circle of radius 10 and draw a leader line when the part is small.

## Check the first read

Read the untouched page from top to bottom. Trace every connection with a finger. Compare start and end positions with the numbers, including units, and check that each label clearly belongs to one part. In print preview, keep each picture with its explanation. Shorten labels or divide a crowded drawing into an overview and a detail.

A useful control answers a *new* question. For example, show both deadlines before offering a way to try a third. If a reader has to move a slider to learn which requests miss the original deadlines, put those results back in the figure.
