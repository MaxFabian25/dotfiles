---
name: charts
description: House rules for charts and the code that draws them, analytical tables, dashboards, process and flow drawings, and slide pages that show data, in matplotlib, Plotly, Vega-Lite, Excel, PowerPoint, pptxgenjs, or HTML. Use when making, reviewing, or fixing any data display, alongside any general chart skill, including IBCS business reports and a visual pass on a deck or presentation, such as consulting-style or MBB-style chart pages.
---

# Charts

Apply these house rules to every data display you make, review, or fix. They work alongside a
general chart skill's method, and where their defaults differ, these rules decide. A project's or
organisation's own chart style controls its stated scope. A style file or lint that earlier agent
work wrote in the user's own repository, such as a `DESIGN.md`, is a draft under review: where it
blocks what the brief asks for, say so at the first display it constrains and ask the user whether
to widen it.

[Prose](../prose/SKILL.md) owns the words in and around a display. Its [tables and
figures](../prose/references/tables-and-figures.md) rules govern titles, labels, notes, sources,
and text alternatives, narrowed by [Delivery](#delivery) below for charts and dashboards. When a
user, organisation, or project requires IBCS notation, read [IBCS
charts](references/ibcs-charts.md) before drawing.

## Marks

- **Contrast.** Draw every mark a reader needs at 3:1 or more against the background, measured on
  the colour as drawn after any opacity. Greyed context series, range bands, and reference, event,
  and leader lines all count, and a light band can meet the ratio with an edge line. Separate
  adjacent fills with a gap in the background colour. Set all chart text, tick labels and notes
  included, at 4.5:1 or more. Measure each pair with
  `bun --no-env-file --config=/dev/null scripts/contrast.mjs FG BG` (use `--config=NUL` on Windows,
  or `node scripts/contrast.mjs FG BG` on Node 22+ where Bun is not installed), which composites
  any opacity the way a browser draws it.
- **Shaded maps.** Shade regions by a rate, such as cases per 100,000 people, so a region's area
  doesn't stand in for its size. Run the classes from a lowest class at 1.5:1 or less against the
  background to a dark highest class, darker at each step, so large regions with low values recede.
  When the rate has a sign, such as a change, centre the classes on a light class around zero at
  1.5:1 or less, with one hue for rises and another for falls, each darker further from zero.
  Outline every region at 3:1 or more against the background and at least 1 px wide as drawn at
  both test widths below, such as with `vector-effect: non-scaling-stroke`, instead of separating
  fills with a gap. Give every region's value in a table or label; the fills then need not meet
  3:1.
- **Direct labels.** Name each series or stacked segment beside its marks: at the line end, inside
  or next to the segment, or above the stack. Use a legend only when direct labels would collide,
  and then give each series a second cue, such as a pattern, marker, or line style.
- **Labelled values.** When every mark carries its value, leave out the value axis and its
  gridlines.
- **One scale per measure.** Draw small multiples, sparklines, and chart tiers that share a unit on
  one scale, or index them, and state which on the display. When panels or sparklines of different
  measures each have their own scale, say so on the display.
- **Axis start.** When a line chart's value axis starts above zero, mark the break on the chart
  with an axis-break symbol or a short note.
- **Known values only.** Give a mark a length, area, or position only for a value you know. Draw an
  unknown value as an open or dotted outline marked "?", and an item without a price as a labelled
  gap, so it never reads as a zero that costs nothing. Keep one meaning for each line style and fill
  across the document, such as solid for counted in the total and dotted for an estimate. Give the
  most visual weight to what changed, and put only like-for-like values on one axis, such as whole
  plans with whole plans and add-ons with add-ons.
- **Few events.** With only a few events, draw them in order, such as a strip of runs by day,
  rather than at positions on an axis such as time of day, where two marks in one row read as a
  pattern that two events cannot show.

## Layout

- **Destination size.** Build each figure at its final size, such as 16 cm wide for an A4 report
  column, with every text element at 8 pt or more at that size, 12 px or more as rendered on a web
  page at both test widths below, or 12 pt on a slide. Check a web page's text with the page-width
  script below, which measures SVG
  text at its computed font size times the scale from `getScreenCTM()` and exits 1 when any text is
  under 12 px at either width. Check text drawn on a canvas, which the script does not measure, by
  hand. Save raster images at 300 dpi.
- **Page width.** Check each web chart, table, and dashboard with
  `bun --no-env-file --config=/dev/null scripts/page_width.mjs PAGE` (use `--config=NUL` on Windows,
  or `node scripts/page_width.mjs PAGE` on Node 22+ where Bun is not installed), which loads the
  page at 390 px and 1366 px wide and exits 1 when its
  `document.documentElement.scrollWidth` exceeds the viewport width at either. Make the scroll
  width equal the viewport width, with a wide table scrolling inside its own container. Put what
  needs attention first at every width, and keep tick labels horizontal by showing fewer of them.
- **Table totals.** When an analytical table's values add up, total each dimension that adds up,
  such as all sectors for each region and all regions for each sector. Place each total after the
  rows or columns it sums, and set every total off with a rule and bold figures: total rows, total
  columns, and each row of a block of totals such as all regions. When suppressed cells leave a
  total incomplete, withhold that total with the table's symbol or show it with a note, and keep
  the complete totals.
- **Changes.** Sign every change and difference, as in +1.5 and −0.6.

## Delivery

- **Title and source.** Give each display a title that states its finding, with the condition
  that it holds under, as a testable message or, for an exploratory chart, names its topic
  neutrally. Keep it to one line where the condition fits. In a
  subtitle, which every chart has, put the measure and period, its supporting figures, and any scope
  that the title and display leave unclear. Give it the [source
  block](../prose/references/tables-and-figures.md#sources-credits-and-stand-alone-displays) that
  Prose sets, naming the producer or system and the data's date. On a dashboard, the headline follows the same
  rule and each panel title names its measure. The producer is the organisation or system that
  made the data. When the request does not name it, write a marked placeholder in its place, such
  as `Source: [producer to confirm], September 2026`, keep any file name as an extra detail, and
  ask the user for the producer in your reply.
  A share card posted with a link to the publication that cites its source needs neither the
  source block nor the date, because the linked page carries both. This exception overrides the
  data-display sources rule in Prose's [tables and
  figures](../prose/references/tables-and-figures.md).
- **One period.** State the amounts across one document for one period, such as per month, and
  name it on each display.
- **Borrowed conventions.** Apply a convention borrowed from another medium, such as the
  financial-modelling digit colours, as written. When you change one of its parts, such as cobalt
  for its pure blue, or keep one that carries no meaning in this medium, such as green for links on
  a slide, say so in the reply.
- **Findings from the data.** Check each finding against the data, including when the pattern it
  describes starts and ends. When a script writes a title, note, or text alternative, compute its
  figures and findings from the data in that script, so a rerun keeps them true. A title that
  restates a finding from the text uses the text's baseline and multiple.
- **Drawings as claims.** In a process, flow, or relationship drawing, such as a workflow, a value
  chain, or options placed along an axis, each position, link, order, and axis states something
  about the source. Check each one against the source as you would a quotation before you show the
  drawing, because a check of its words can pass while its layout says what the source does not,
  such as a step nobody performs or an axis the source rejects.
- **Rounding.** Compute derived figures from unrounded values, such as counts rather than a
  supplied rounded rate, and pass unrounded values to charts, tooltips, and tables. Round each
  figure once, when you format it for display, to the precision that Prose's [numerical
  precision](../prose/references/quantitative-prose.md#comparisons-and-statistical-claims) rule sets.
- **Text alternative.** Give each chart, sparklines included, a text alternative that names the
  chart type and finding, says where the value axis starts when it starts above zero, and points to
  the values. Attach it where the output format carries it:

  | Output | Placement |
  | --- | --- |
  | HTML or inline SVG | `role="img"` with an `aria-label` on the chart, a caption, and a data table |
  | HTML data table | the table's title in its `<caption>` element |
  | Vega-Lite | the spec's top-level `description`, which vega-embed sets as the ARIA label, and a data table |
  | Excel | xlsxwriter's `insert_chart(cell, chart, {"description": text})`, or the `descr` attribute on the chart drawing's `cNvPr` |
  | PowerPoint | the `descr` attribute on the chart frame's `p:cNvPr` |
  | PNG or SVG file for a document | alt text in the reply, ready to paste into the document |

- **Build script.** Keep the script that builds each output in the project beside the output,
  runnable with the project's own environment, and name it in the reply.

Complete the work when every display meets each rule above and Prose's tables and figures rules,
`scripts/contrast.mjs` has measured each colour pair, `scripts/page_width.mjs` exits 0 on each web
chart, table, and dashboard, and you have looked at the rendered output at its delivered size.
