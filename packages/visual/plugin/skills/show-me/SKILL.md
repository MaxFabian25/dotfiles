---
name: show-me
description: Explain the current topic visually with concise diagrams, code-shape sketches, or compiled interactive HTML visuals.
disable-model-invocation: false
---

# Show me

Give the reader the whole explanation on the first read. **If they printed it, could they still learn everything you set out to teach?** Put the answer, the evidence and each step of the reasoning in view before any optional experiment.

## In the thread, or as a page

Decide this first.

- **In the thread, by default.** Someone asked a question in a chat. Your reply carries the words, with one or two small pictures between the paragraphs. Follow [Pictures in a thread](references/thread.md) for how to write, draw and send them.
- **As a page,** to share, to keep, for a pull request, or when they ask for a page or something to try out. [Make an HTML page](#make-an-html-page), and give the short version with a link to it in the thread. A finished page inside a thread is too tall and too airy to read there.

Read [Look and words](references/look.md) before you draw either one.

## Find the picture

Take responsibility for choosing the example and the view. Start with the reader’s question. Use their evidence when available. For a general question, pick a small, clearly labelled example yourself. Show it before asking about a preference that would change the explanation.

Ask what else could plausibly have happened. If that distinction explains the answer, [show both cases](references/comparisons.md) at the same place, instant, or state. Expose what changed and why. For “How much does speed matter?”, put both front bumpers on the line where one car stops. Label the other car’s speed **there**. For “Did my request go through?”, show the same timeout beside two different saved values.

Keep a single cutaway when the question is where a part fits. Keep a sequence when order explains the result. If you use an analogy, show which parts correspond and where the analogy breaks down.

## Choose a form

- **An illustrated explanation:** for a mechanism, process, change over time, pair of alternatives, complex system or calculation, choose a figure from [Look and words](references/look.md#which-figure). For a page, [six worked examples](references/figures.md) show the compiler's input. Label the parts in place. Show every stage in reading order. Keep the same viewpoint and scale wherever the reader needs to compare.
- **A short path:** use indented text for calls or files, pseudocode for logic, a component tree for UI, or a focused diff for a change. Show the complete target when most of it is new. Put each sketch beside the sentence it supports. Use Mermaid where the destination renders it, such as GitHub Markdown.
- **A system:** show the dependencies when the question is what connects to what. When a value changes or disappears, follow it through the actual file, saved row and screen. Show the contents that explain the change. For a sequence, retain the earlier event that explains the result.
- **A comparison:** align values, units and any target. Keep the deciding evidence visible without a click. Use [Decisions and data](references/decisions-and-data.md) to check rates, time gaps, uncertainty and linked measures.
- **A constrained choice:** recommend the best plan that fits, compare it with a credible alternative and show which assumption changes the answer. If none meets the target, show what still fits and how far it falls short. [Check the limits of the claim](references/decisions-and-data.md#which-plan-fits).
- **A follow-up experiment:** show the original and the outcome that changes the answer first. Add controls only when they help the reader try another case. Say what stays fixed, update the result and explanation together and provide a way back.

When a design needs work, find the matching question in [Design sources](references/design-sources.md). Study an example and try its failure case with your own inputs. Use the relevant design skill for the weak point, such as typography for a crowded table or accessibility for a choice that is hard to discover.

## Make an HTML page

For a pull request, follow `../visual-pr/SKILL.md` instead of these steps. It gathers the facts and chooses between the explanation page, the diff workbench and a description for GitHub.

1. Read the [spec guide](references/html-kit.md). Give `effect-visual` one JSON input. Use a [model](references/comparisons.md) when its assumptions fit. Otherwise write a `VisualDocument`. Derive positions, numbers, units, equations, labels, and accessible descriptions from the same facts. Distinguish observations, estimates, and hypothetical changes.
2. Aim for an illustrated textbook page. Draw the actual parts and connections. Set labels next to the features they explain. Use Geist text, Geist Mono quantities, alignment, space and fine rules. Reserve outlines for controls, focus and meaningful boundaries.
3. Run `effect-visual compile --input spec.json --mode standalone --output page.html --check`. When someone wants to try the controls in the thread itself, compile the same input with `--mode t3` and a different output path. Include the question, conclusion, source, date, and limits. Verify the claim against an original record or a separate calculation. Change one input and check that the picture and the words follow.
4. Run `effect-visual check --browser` on the outputs when `agent-browser` is available. Read each requested format at 390 and 728 px without clicking, hovering, changing tabs or playing anything. Check the printed page for lost labels, split illustrations and missing steps. If controls add value, try a case that could disprove the claim with both keyboard and pointer. Check the changed evidence against the source, then verify reset and focus. Correct failures and check again. Say with the link which checks ran.
5. View the page in a browser and link the file. Keep it self-contained and private unless the user asks to share it. For a `--mode t3` file in T3 Code, use `html_preview`, then `html_render` with its measured `contentHeight` (up to 2000 px). If preview times out twice, inspect with local Chromium at both widths.

For a follow-up about a trial, have the reader [copy the current scenario](references/html-kit.md#bring-a-trial-back-to-chat) and paste it with the question. The figure never sends edits to chat on its own.

Finish when the reader can point to the evidence that settles the question. A browser can check clipping. Only a reader can tell you whether the explanation made sense.
