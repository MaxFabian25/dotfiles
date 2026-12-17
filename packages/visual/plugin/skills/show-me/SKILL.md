---
name: show-me
description: Explain the current topic visually with concise diagrams, code-shape sketches, or compiled interactive HTML visuals.
disable-model-invocation: false
---

# Show me

Start with the question the reader should be able to answer. Name the most plausible wrong answer for yourself. Find the smallest example that distinguishes the two. A timeout, for instance, can mean that a request went missing or that the change succeeded and the reply went missing. Show the value at the service.

## Choose a form

- **A short path:** use indented text for calls or files, pseudocode for logic, a component tree for UI, or a focused diff for a change. Show the complete target when most of it is new. Put each sketch beside the sentence it supports. Use Mermaid where the destination renders it, such as GitHub Markdown.
- **A system:** show the dependencies when the question is what connects to what. When a value changes or disappears, follow it through the actual file, saved row and screen. Show the contents that explain the change. For a sequence, retain the earlier event that explains the result.
- **A comparison:** align values, units and any target. Keep the deciding evidence visible without a click. Use [Decisions and data](references/decisions-and-data.md) to check rates, time gaps, uncertainty and linked measures.
- **A constrained choice:** recommend the best plan that fits, compare it with a credible alternative and show which assumption changes the answer. If none meets the target, show what still fits and how far it falls short. [Check the limits of the claim](references/decisions-and-data.md#which-plan-fits).
- **An experiment:** give the reader a choice that can change the answer. Say what changes and what stays fixed. Keep the original in view, update the result and explanation together, and provide a way back.

When a design needs work, find the matching question in [Design sources](references/design-sources.md). Study an example and try its failure case with your own inputs. Use the relevant design skill for the weak point, such as typography for a crowded table or accessibility for a choice that is hard to discover.

## Make an HTML explanation

1. Read the [spec guide and working examples](references/html-kit.md). Write one strict `VisualDocument` JSON spec for `effect-visual`. Distinguish observations, estimates and hypothetical changes. Use real labels and data or identify a fictional example.
2. Lead with the answer. Build one continuous figure with Geist text, Geist Mono quantities, alignment, space and fine rules. Keep the controls next to the evidence they change. Reserve outlines for controls, focus and meaningful boundaries.
3. Run `effect-visual compile --input spec.json --mode t3 --output inline.html --check`. For a saved file, compile the same input with `--mode standalone` and a different output path. Include the question, conclusion, source, date and limits in the document so it makes sense away from chat.
4. Run `effect-visual check --browser` on the outputs when `agent-browser` is available. Inspect each requested format at 390 and 728 px. Try a case that could disprove the claim using the keyboard as well as the pointer. Check labels, marks, focus and the changed answer against the source before you reset. Verify that the starting state returns. Correct any failures and check again.
5. In T3 Code, use `html_preview` on the inline file, then `html_render` with its measured `contentHeight` (up to 2000 px). If preview times out twice, inspect with local Chromium at both widths. Outside T3, use a browser to view the standalone file. Link the file directly when requested. Keep it self-contained and private unless the user asks to share it.

For a follow-up about a trial, have the reader [copy the current scenario](references/html-kit.md#bring-a-trial-back-to-chat) and paste it with the question. The figure never sends edits to chat on its own.

Finish when the reader can point to the evidence that settles the question. State which checks actually ran. A browser can check clipping. Only a reader can tell you whether the explanation made sense.
