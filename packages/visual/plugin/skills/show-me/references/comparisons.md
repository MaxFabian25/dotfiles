# Find the comparison that explains the answer

For “How much difference does a little extra speed make?”, the [two runs](braking.json) end 16.25 m apart. That number leaves a question open. Is the faster car almost stationary where the slower one stops? Draw both front bumpers on the same line. At 40 m one car has stopped and the other is still travelling at about 65 km/h.

## Choose a view

1. **Name the likely alternative.** Treat it as a possibility. “The reply never came. Did the service ever receive the request?” Use the reader’s own case when you can establish what happened. When evidence is missing, show the competing explanations and the observation that would distinguish them.
2. **Choose the comparison point.** Imagine two sketches: one of the whole process and one of the decisive moment. Keep the one that lets the reader point to the answer. A shared location works for braking. A shared time works for balances. A shared symptom works for a timeout. If the question is how the parts fit or what happened first, use a [cutaway or sequence](figures.md).
3. **Expose the difference.** Remove a cover, enlarge a small part, or freeze the action. Hold the viewpoint and scale fixed. Put a rule through a common value or align the parts in two rows. Label what changes at that point. Identify enlarged symbols and schematic arrows. If more than one condition changed, say which comparisons isolate an effect.
4. **Work through the cause.** Show the decisive step, the calculation or saved state, and the conclusion together. Give an alternative description that answers the same question. Put trials after the explanation. If the observation alone leaves the cause open, say so.

## Start with facts

Each linked JSON file is a complete [compiler input](html-kit.md#compile-and-inspect). Use a model when the question, units, and assumptions fit. Edit only its inputs and recompile. Run `effect-visual schema` for field names and ranges. The compiler supplies the drawing, text, units, and accessible description. A change to just the drawing in the saved document fails the model check.

| Ordinary question | What to put side by side | Check the result another way |
| --- | --- | --- |
| [Why does speed matter?](braking.json) | Same road, reaction time, and brakes. Mark the shorter stop. The cars reach that spot at different times. | At 90 km/h the car travels 25 m in the first second. It brakes for 15 m before the line. [Constant acceleration](https://pressbooks.online.ucf.edu/osuniversityphysics/chapter/3-4-motion-with-constant-acceleration/) gives √(25² − 2 × 10 × 15) m/s. Multiply by 3.6 for km/h. |
| [Did the timeout undo my change?](counter.json) | Same timeout, different stored values. Draw where each message disappeared. | Read the saved count before and after a retry. The same ID protects the change only if the service recognises it and retains the result. See [retry safety](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.2.2). |
| [What does compound interest change?](savings.json) | Show the lead before and after the fourth deposit. Separate deposits from [interest earned on earlier interest](https://www.consumerfinance.gov/ask-cfpb/how-does-compound-interest-work-en-1683/). | At 10%, four $100 deposits earn $60 on principal plus $4.10 on interest. The single $420 deposit earns $42. At 8% the late saver wins. |
| [How does an index help?](lookup.json) | Same query and price, different table rows visited. Show the index entry and the row it identifies. | Check the [query plan](https://www.sqlite.org/queryplanner.html#_lookup_by_index) and the [rows visited](https://www.sqlite.org/profile.html#simple_cases_rows_loops_and_cycles). Try a missing fruit. Index work and elapsed time are separate measures. |
| [How does a wing generate lift?](wing.json) | Keep the incoming air fixed. Tilt the same symmetric section. Show the change in airflow and the force on the wing. | Check [flow direction](https://www1.grc.nasa.gov/beginners-guide-to-aeronautics/what-is-lift/) and the [small-angle estimate](https://www.grc.nasa.gov/www/k-12/VirtualAero/BottleRocket/airplane/incline.html). Reverse the tilt. The lift reverses. |
| [How do gears trade speed for torque?](gears.json) | Draw one input turn driving equal and unequal gears. Compare turns and torque, the turning effect of a force, for the same input. | Count [teeth passing the contact point](https://www.cs.cmu.edu/~rapidproto/mechanisms/chpt7.html#HDR122). In an [ideal pair](https://www.mathworks.com/help/sdl/ref/simplegear.html#bsp70gj-1), halving the speed doubles the torque. |
| [Which response misses the deadline?](threshold.json) | Align any two measurements with one inclusive minimum or maximum. Use one unit and one origin. | Check the [recorded end times](requests.json). Change the maximum from 320 ms to 300 ms. The prices and image now miss by 20 and 100 ms. |

The examples use illustrative inputs and sources checked on 18 December 2026. A question about a real account, service, vehicle, or aircraft needs its own records and assumptions.

## Adapt the method to another subject

For “Will these tanks hold enough water?”, use the threshold example. Set `direction` to `atLeast`, `unit` to `L`, and `limit` to 0.3. Give the tanks distinct names and values of 0.2 and 0.4. Replace the question, source, date, and limits. Both tanks are 0.1 L from the mark, but only the second meets the minimum.

For a new relationship, generate a regular `VisualDocument` from the source records or a small calculation in the task directory. Give each input a unit. Convert once, reject incompatible quantities, and keep the full precision for the drawing. Round for display and mark estimates. Use the same named results for the [measured paths](figures.md#measure-a-path), labels, equations, caption, and alternative text. Keep the source and generator so that you can change a premise and rebuild. The compiler accepts JSON. Run any calculation separately.

For a delayed train, show the scheduled and actual arrival times beside the same connection. Compute the minute difference after accounting for the date and time zone. Show whether each arrival leaves the required transfer time. Verify it by comparing the original timestamps with the last possible arrival. Keep the schedule separate from any assumption about why the train ran late.

## Try to prove it wrong

- **Calculation.** Check against an original record or a different method. Change one input far enough to change the answer. Then try equal cases and a value exactly at the boundary. An explanation can be internally consistent and still use the wrong formula.
- **Picture.** Read positions back against the ticks, including at phone width. Check which end of each symbol denotes its position. In a disposable copy, move a measured edge or change a number and confirm that the relevant check fails. For custom work, independently check the wording, unmeasured shapes, and scale.
- **Reading order.** Read both outputs without touching the controls. Print the explanation. Check that the question, both outcomes, the reason, the units, and the limits survive. Then explore any optional trial and reset it.

## Design references

- [Contrastive explanations and foils, Tim Miller §2.3](https://arxiv.org/pdf/1706.07269): a foil is the specific alternative that makes the question meaningful. [Worked examples, IES recommendations 2–4](https://ies.ed.gov/ncee/wwc/Docs/PracticeGuide/20072004.pdf): put the concrete picture beside the mathematical steps.
- [Shared scales](https://vega.github.io/vega-lite/docs/resolve.html) and a [reference line](https://raw.githubusercontent.com/observablehq/plot/main/docs/marks/rule.md) keep a value in the same position. [Separate panels](https://www.datawrapper.de/blog/what-to-consider-when-creating-small-multiple-line-charts) help when each trend deserves its own reading.
- [Derived fields](https://vega.github.io/vega-lite/docs/calculate.html) and [computed values inside sentences](https://quarto.org/docs/computations/inline-code.html) let one calculation supply both drawing and prose. [Linear scales](https://d3js.org/d3-scale/linear) also work in reverse to read a value back.
- [Dimensionality](https://pint.readthedocs.io/en/stable/getting/tutorial.html) tells you which units can be combined. [Property-based testing](https://hypothesis.readthedocs.io/en/latest/) checks a relationship across many cases, such as equal starting speeds giving equal stops.
