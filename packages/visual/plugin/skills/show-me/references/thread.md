# Pictures in a thread

The reply carries the words. Each picture carries only a drawing and sits between two paragraphs, at the point where the reader needs it.

1. **Write the answer first**, as short paragraphs of at most four sentences. The first one answers the question in everyday terms. Each later one describes a single picture and comes right before it. The last one gives the limits and at most one recommendation. Leave it out when there are none.
2. **Draw one or two pictures.** Give each one difference to show. Draw what stays the same once, and give a row of its own only to what differs. Choose the form and the colours with [Look and words](look.md).
3. **Look at each picture** at 360 and 728 px wide, in dark and light, such as with `html_preview` in T3 Code. Fix what overlaps, wraps badly or needs a squint.
4. **Send them in reading order.** In T3 Code, send a paragraph with `send_to_user`, then its picture with `html_render`, and so on. The thread shows them in the order they were sent. The last paragraph is your reply. It adds to what you sent and repeats none of it. In a host without `html_render`, use a sketch or a Mermaid diagram between the paragraphs.

Done when the paragraphs answer the question with the pictures covered, the pictures tell the story with the paragraphs covered, and every number matches its source.

## The picture

- **Content:** the drawing with its labels. The title, the introduction, the caption, the source and the limits belong in the paragraphs.
- **Size:** at most about 300 px tall at 728 px wide, so that the picture and its paragraph fit on one screen. When it needs more, split it, or make a page and link it.
- **Space:** 12 px above and below the drawing, and none at the sides. The thread adds the rest.
- **Surface:** the thread's own. Leave `html` and `body` without a background, and take colours and fonts from the theme variables. Let the content set the height.
- **Controls:** none, unless the movement is the point.
- **Description:** one `aria-label` that says what the picture shows, with its values.

Start from this frame, which draws two rows on a shared clock. Positions come from the times, so that a corrected time moves its mark:

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>When each machine got the change</title>
<style>
  :root {
    color-scheme: light dark;
    --text: var(--foreground, light-dark(#1c1b18, #eeeeee));
    --second: color-mix(in srgb, var(--text) 74%, transparent);
    --line: color-mix(in srgb, var(--text) 48%, transparent);
    --blue: var(--info, light-dark(#0b68cb, #41a4ff));
    --fill: light-dark(color-mix(in srgb, var(--blue) 26%, transparent), color-mix(in srgb, var(--blue) 48%, transparent));
  }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 12px 0; color: var(--text); font: 15px/20px var(--font-sans, Geist, system-ui, sans-serif); }
  time { font: 14px var(--font-mono, "Geist Mono", ui-monospace, monospace); font-variant-numeric: tabular-nums; }
  .figure { display: grid; grid-template-columns: 84px 1fr; row-gap: 14px; }
  .name, .lane { height: 36px; line-height: 36px; }
  .lane { position: relative; }
  /* The width is 60 minutes, so --at is minutes / 60. */
  .bar { position: absolute; inset: 0 0 0 calc(var(--at) / 60 * 100%); padding: 0 10px; border: 1px solid var(--blue); border-right: 0; border-radius: 6px 0 0 6px; background: var(--fill); line-height: 34px; }
  .before { color: var(--second); }
  @media (max-width: 520px) {
    body, time { font-size: 13px; }
    .figure { grid-template-columns: 62px 1fr; }
  }
</style>
</head>
<body>
<div class="figure" role="img" aria-label="The laptop had the change at 09:19 and the desktop at 09:30.">
  <div class="name">Laptop</div>
  <div class="lane"><span class="before">earlier version</span><div class="bar" style="--at: 19"><time>09:19</time></div></div>
  <div class="name">Desktop</div>
  <div class="lane"><span class="before">earlier version</span><div class="bar" style="--at: 30"><time>09:30</time></div></div>
</div>
</body>
</html>
```
