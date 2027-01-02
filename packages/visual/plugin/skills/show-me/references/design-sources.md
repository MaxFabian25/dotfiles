# Design sources by reader question

Choose a question, study the relevant example and try the check with your own inputs. The suggestions below are ways to apply the work. The bylines credit the linked examples or interviews. Product examples with a team name have team credit.

For an unfamiliar design, pair a reader-facing example with a component or test from the last section. Revisit useful work even if its source has stayed unchanged. Record what you borrowed, which alternative you tried and which observation changed the design. If an example is unavailable, the technique and check still work offline. Then say that you didn't open it, and don't name it as your model.

Sources reviewed 16 December 2026. A public example is a reference. Before reusing code or assets, check the license at the exact revision and preserve its notices. For example, [Transition Kit credits](https://github.com/shadcn-labs/transition-kit/blob/c9fb257ef055a1f4ec37114187488b539990020f/README.md#L242-L249) identify the creator separately from the project.

## Which change would tell the two explanations apart?

**Try this.** Start each [shift trial](workweek.json) from **Original** with a four-hour minimum. Move one hour from Tuesday to Monday in the first trial and one from Thursday to Wednesday in the second. Only Wednesday crosses the threshold.

- [Bret Victor · Explorable Explanations](https://worrydream.com/ExplorableExplanations/) — Let a reader challenge an assumption inside the argument and see the consequence where the claim was made.
- [Amit Patel, Red Blob Games · Making of A*](https://www.redblobgames.com/pathfinding/a-star/making-of.html) — Feed one starting state into the algorithm, controls and drawings. Move the starting point and check every view.
- [Bartosz Ciechanowski · Gears](https://ciechanow.ski/gears/) — Isolate one physical relationship. Change the radius while the input stays fixed, then put the mechanism back together.
- [Vi Hart and Nicky Case · Parable of the Polygons](https://ncase.me/polygons/) — Let the reader apply a local rule before revealing its collective effect. Try a change that leaves the larger pattern intact.
- [Josh W. Comeau · Interactive guide to Flexbox](https://www.joshwcomeau.com/css/interactive-guide-to-flexbox/) — Arrange small experiments around specific predictions. Give each control a consequence the reader can see.
- [Martin Wattenberg, Fernanda Viégas and Ian Johnson · How to Use t-SNE Effectively](https://distill.pub/2016/misread-tsne/) — Vary one setting across several plots of the same observations. Check which apparent groups survive.
- [Maxime Heckel · Lighting That Feels Just Right](https://blog.maximeheckel.com/posts/lighting-that-feels-just-right/) — Explain one calculation in steps and then let the reader try it in the scene. Change the light while the camera stays put.
- [Effect UI Crossfilter · Coordinated selections](https://github.com/willium/effect-ui-crossfilter/blob/672580151bae82816ab62642c24bef58ddf63238/src/Flights.ts#L28-L45) — Keep the surrounding distribution while inspecting a subset. Clear a filter and check which other filters remain.

## Which cases miss the target, and by how much?

**Try this.** Try a value below, equal to and above the threshold. Compare a missing observation with a measured zero.

- [Stephen Few · Bullet Graph Design Specification](https://www.perceptualedge.com/articles/misc/Bullet_Graph_Design_Spec.pdf) — Use a short perpendicular target mark. Leave a gap in the fill where a dark bar could conceal the mark.
- [Amber Thomas · Where will you need your umbrella?](https://pudding.cool/2020/02/rain/) — Separate how much rain falls from how often it rains. Count days as well as hours when those answer different questions.
- [Carmen Torrecillas, visualization for Civio · Minimum incomes in Europe](https://civio.es/lo-publico/2026/10/22/las-rentas-minimas-europeas-se-quedan-cortas-ninguna-saca-de-la-pobreza-a-una-persona-sola/) — Tie each gap to its own relevant threshold and population. Label what changes when the household changes.
- [Lisa Charlotte Muth · Creating tables](https://www.datawrapper.de/blog/guide-what-to-consider-when-creating-tables) — Let the reader scan across a case and down a measure. Put exact numbers beside small comparable marks.
- [Susie Lu · Re-viz-iting the Receipt](https://www.susielu.com/data-viz/reviziting-the-receipt) — Try a design on the narrowest real medium. Make it work with patterns, order and values when color disappears.
- [Shadcn Labs · shadcn-effect horizontal bars](https://github.com/shadcn-labs/shadcn-effect/blob/3fc495dc0e8fdee240b0bac4a6aaf0e1b497ce0b/registry/new-york/ui/chart.ts#L625-L688) — Inspect how one scale feeds separate lanes. Check that the second series still has a mark and a value on every row.

## What does the number actually measure?

**Try this.** Hold [sign-ups](rates.json) at nine and change the group size from 10 to 90. Which rate describes all 100 visitors? Check the calculation in [Decisions and data](decisions-and-data.md#who-counts-toward-the-total).

- [Taisuke Fukuno (福野泰介) · A request for hospital capacity data](https://fukuno.jig.jp/2799) — Trace a utilization rate to the capacity estimate. Mark unknown or changing inputs and date them.
- [Matthew Kay, Tara Kola, Jessica Hullman and Sean Munson · When (ish) Is My Bus?](https://www.mjskay.com/papers/chi_2016_uncertain_bus.pdf) — Compare a point estimate with a distribution of possible arrival times. State what a dot represents.
- [Jan Diehm, design, and Ilia Blinderman, story and code · The historical cost of light](https://pudding.cool/2020/12/lighting-cost/) — Turn an abstract cost into time spent working. Give the reader an equivalent unit before asking them to scroll.
- [Simon Scarr and Marco Hernandez · Drowning in plastic](https://graphics.reuters.com/ENVIRONMENT-PLASTIC/0100B275155/index.html) — Use familiar landmarks as anchors for large quantities. Label the period represented by each accumulation.
- [Marco Hernandez · Plastic bottle studies](https://mhinfographics.com/2019/09/08/infofails-chapter-02-plastic-bottles/) — Compare discarded arrangements with the finished graphic. Verify scale with a second calculation before adding detail.
- [Grant Sanderson, lesson, and River Way, text · The determinant](https://www.3blue1brown.com/lessons/determinant) — Follow a familiar unit square through a transformation. Keep the original area available for comparison.

## Why did two histories end on the same screen?

**Try this.** Give both clients the same timeout. Identify which service already committed the change before predicting the retry.

- [Ben Johnson · The Secret Lives of Data: Raft](https://thesecretlivesofdata.com/raft/) — Separate committing a change from replying to the client. Check protocol rules against the specification when using an illustration.
- [Mike Bostock · Visualizing Algorithms](https://bost.ocks.org/mike/algorithms/) — Lay earlier moments out in space when seeing them together explains more than replay.
- [Aldo Cortesi · Visualising Sorting Algorithms](https://corte.si/posts/code/visualisingsorting/) — Track the same elements across a whole run. Compare two paths to an identical sorted result.
- [Jake Archibald · Tasks, microtasks, queues and schedules](https://jakearchibald.com/2015/tasks-microtasks-queues-and-schedules/) — Keep queued work, executing code and visible output distinct. Pause before each log entry and predict the next one.
- [Julia Evans · How HEAD works in Git](https://jvns.ca/blog/2024/03/08/how-head-works-in-git/) — Pair the visible branch name with the underlying reference. Show what a detached reference actually contains.
- [Evan Wallace · Fractional Indexing](https://madebyevan.com/algos/crdt-fractional-indexing/) — Set up concurrent edits on two peers. Compare each local order before and after the peers exchange their changes.
- [RxJS · switchMap tests](https://github.com/ReactiveX/rxjs/blob/e5351d02e225e275ac0e497c7b66eaa5f0c88791/spec/operators/switchMap-spec.ts#L311-L329) — Keep a separate row for what was sent, when someone was listening and what reached the display.

## Which input or step caused the result?

**Try this.** Remove one input link from a two-message batch. The remaining evidence should identify only one sender even if a second event happened nearby.

- [Daniel Shiffman · Cellular Automata](https://natureofcode.com/cellular-automata/) — Mark the neighbors that determine a cell in the next generation. Step once and see which cells actually changed.
- [Christopher Olah · Understanding LSTM Networks](https://colah.github.io/posts/2015-08-Understanding-LSTMs/) — Teach the symbols once. Let one path keep its meaning across the overview and the close-up.
- [Brendan Bycroft · LLM Visualization](https://bbycroft.net/llm) — Connect a single calculation to its position in the larger network. Retain the reader's place when changing scale.
- [XState · Inspection tests](https://github.com/statelyai/xstate/blob/54e82ec4a5ce8a593482af3706b6e954e6e9320a/packages/core/test/inspect.test.ts#L862-L955) — Distinguish a button press that triggered validation and returned to editing from a press that matched no rule.
- [Code Hike · Line annotations](https://github.com/code-hike/codehike/blob/cd81d8af1c503b699cbf0458d504e4578bcb9c74/apps/web/demos/focus/focus.tsx#L4-L16) — Emphasize the exact line under discussion. Leave enough surrounding code to explain which input reached it.
- [OpenTelemetry · Batch messaging example](https://github.com/open-telemetry/semantic-conventions/blob/9b26b2f045be646f1389477681aa34db819a855b/docs/messaging/messaging-spans.md#L1241-L1280) — Use separate labels for containing a step and supplying one of its inputs. Show both links when a batch has two sources.
- [OpenTelemetry · Dropped links in the trace format](https://github.com/open-telemetry/opentelemetry-proto/blob/0373fe874d44dc914aff4d7e9bc1e064d4a10a50/opentelemetry/proto/trace/v1/trace.proto#L250-L303) — State when the record is incomplete. A missing link limits what a reader can infer from the diagram.

## What evidence belongs beside a decision?

**Try this.** Hide the surrounding chat. Can a reviewer find the original reason, the relevant change and what remains uncertain?

- [Charlie Aufmann and Maxime Heckel, Linear · A calmer interface](https://linear.app/now/behind-the-latest-design-refresh) — Reduce the contrast of secondary structure. Make the evidence easier to find than the navigation around it.
- [Karri Saarinen and Yann-Edern Gillet, Linear · Concept and prototype sections of the redesign](https://linear.app/now/how-we-redesigned-the-linear-ui) — Compare competing layouts on the same working screen, then try them with a real task.
- [Maciek Pekala, Linear · Reviewing code in the agent era](https://linear.app/now/reviewing-code-in-the-agent-era) — Put the reason for a change beside the code that implements it. Separate an observed failure from an inferred cause.
- [Josh Pyles, Linear · Mobile Diffs](https://linear.app/now/mobile-diffs) — Keep the path from the original question to the relevant change and preview short enough to follow on a phone.
- [Yann-Edern Gillet and Matthijs Wolting, Linear · Triage Intelligence](https://linear.app/now/how-we-built-triage-intelligence) — Let the reviewer inspect the context behind a suggestion. Label the recommendation separately from its evidence.
- [Anthropic · Approval bar in the assistant example](https://github.com/anthropics/claude-quickstarts/blob/e8af19b80b483eb805b54e1559a3498a32006535/managed-agents/assistant-ui/components/tool-uis/approval-bar.tsx) — Keep the decision and any reason for declining visible after the action disappears.
- [OpenAI · Apps SDK UI empty states](https://github.com/openai/apps-sdk-ui/blob/0f00143c7a639906f1621fe58e1b6be7b5bea46d/src/components/EmptyMessage/EmptyMessage.mdx) — Distinguish a failed lookup from a successful lookup with no results. Give each its own consequence.

## What should stay in the conversation?

**Try this.** Compare the inline reading with the file opened on its own. Select the same [delivery option](linked.json) in each and [copy the scenario](html-kit.md#bring-a-trial-back-to-chat). Both should give the same price and say when a delivery time is unknown.

- [Jenny Wen on Claude and Cowork · Lenny’s Podcast, around 1:04:00](https://www.lennysnewsletter.com/p/the-design-process-is-dead) — Identify which parts of a dense prototype people use to follow the work. Keep the relevant plan, inputs or files in view.
- [Joel Lewenstein on Anthropic · Academy UX interview](https://blog.academyux.com/learn-how-anthropic-designs-for-ai-joel-lewenstein-head-of-product-design-anthropic/) — Try the real result logic, including failure states. After an open-ended question, use explicit parameters for a bounded choice.
- [Ian Silber on ChatGPT and Codex · Lenny’s Podcast, around 32:12](https://www.lennysnewsletter.com/p/openais-head-of-design-this-is-the) — Extend a working component before introducing a new feature. Let both destinations share one calculation.
- [Andrew Ambrosino on Codex · Lenny’s Podcast, around 53:15](https://www.lennysnewsletter.com/p/openai-codex-lead-on-the-new-shape) — Expose detail when the work needs it. Hours and weekdays explain a schedule. Request identifiers explain duplicate retries.
- [UK Office for National Statistics · Chart text](https://service-manual.ons.gov.uk/data-visualisation/guidance/chart-text) — Lead with the finding. Keep the measure, period and population close enough to qualify the claim.
- [Distill · Article layout guide](https://distill.pub/guide/) — Give prose a comfortable measure and the figure enough width. Move marginal notes after the sentence they qualify on narrow screens.

## How can the eye compare values without losing its place?

**Try this.** Switch between a single digit and a double digit, then resize the pane without resizing the window. Keep the labels, units and selection attached.

- [Marcin Wichary · Figma’s OpenType controls](https://www.figma.com/blog/opentype-font-features/) — Name the effect a reader can recognize. Demonstrate a technical option using the material it changes.
- [Richard Rutter · Designing Tables to be Read](https://alistapart.com/article/web-typography-tables/#section11) — Align numbers and group related rows with space. Remove a rule and check whether the columns still read correctly.
- [Mandy Brown · In Defense of Readers](https://alistapart.com/article/indefenseofreaders/#section3) — Make the move from scanning to sustained reading easy. Keep secondary actions out of the sentence.
- [Jakub Krehel · Details that make interfaces feel better](https://jakub.kr/writing/details-that-make-interfaces-feel-better) — Use tabular digits where values change. Check whether neighboring labels move.
- [Raphael Salaja · Family Wallet reconstruction](https://raphaelsalaja.com/work/family-wallet) — Keep type metrics stable when an element changes state or moves between containers.
- [Jen Simmons · Better typography with text-wrap pretty](https://webkit.org/blog/16547/better-typography-with-text-wrap-pretty/#take-a-look) — Let a reader toggle a change in place. Keep the text and width fixed so the effect can be judged.
- [Stephanie Eckles · Container query units](https://moderncss.dev/container-query-units-and-fluid-typography/#upgrade-from-vw-to-cqi) — Base type and breakpoints on the space the explanation receives inside the page.
- [Vercel · Geist typography](https://vercel.com/geist/typography) — Separate compact labels, wrapping prose, changing quantities and code. Check each role with the actual font loaded.

## How does the relationship survive a smaller screen?

**Try this.** Shrink just the pane to 320 px. Check the first and last labels, then scroll through both ends and return to the same event.

- [Nadieh Bremer · Redesigning the cats and dogs graphic](https://www.visualcinnamon.com/2019/04/designing-google-cats-and-dogs/) — Rearrange a circular composition as a line on a phone. Preserve which items each connector joins.
- [Evil Rabbit · Lifeline embedded timeline](https://github.com/evilrabbit/lifeline/blob/8ddbb3d3ad0ac6ec5bbe8efda1c051d93d04a63a/README.md#L162-L185) — Plan the handoff between a timeline and its surrounding page. At the ends, the reader must be able to continue reading.
- [Paco Coursey · Timeline experiment](https://paco.me/craft/timeline) — Study native scrolling and sticky dates. Check the corner where a fixed label meets a moving row.
- [Maggie Appleton · Positioning Elements and Scrollytelling in CSS](https://maggieappleton.com/css-position) — Show an element's place in the document as well as its visible position. Check which ancestor sets the boundary.
- [Langfuse · Measured trace timeline](https://github.com/langfuse/langfuse/blob/b113ad6592ede65ae8b206669edac98e7907db3f/web/src/features/traces/components/TraceTimeline/TraceTimeline.tsx#L97-L114) — Measure the containing element again when the pane changes. Preserve the selected event through reflow.
- [Daryl Koopersmith and Wilson Miner, Stripe · Designing accessible color systems](https://stripe.com/blog/accessible-color-systems) — Check foreground and background pairs in each theme. Test the exception, the selected row and the focus outline separately.

## How do I make a choice clear and reversible?

**Try this.** Select an item with the keyboard, hover over a neighbor, reorder the list and undo the change. Verify the same identity, value and focus target.

- [Abdullah Mukadam, Shadcn Labs · Transition Kit segmented control](https://transition-kit.space/docs/components/segmented-control) — Expose a few alternatives together. Keep the checked choice distinct from focus while using the arrow keys.
- [Sara Soueidan · Inclusive checkboxes and radio buttons](https://www.sarasoueidan.com/blog/inclusively-hiding-and-styling-checkboxes-and-radio-buttons/#hiding-the-checkboxes-inclusively) — Keep the actual choice discoverable by touch. Check the label as well as the visible mark.
- [Devon Govett · Press events](https://react-aria.adobe.com/blog/building-a-button-part-1#touch-cancelation) — Start a press, scroll away and release. A canceled gesture should leave the trial alone.
- [Adam Argyle · Multi-select component](https://web.dev/articles/building/a-multi-select-component) — Pair selected inputs with a visible and announced tally. Make the effect of clearing one choice explicit.
- [Heydon Pickering · Notifications](https://inclusive-components.design/notifications/#liveregions101) — Update an existing status region with a concise result. Keep focus on the initiating control.
- [Steve Ruiz · Reordering arrays](https://www.steveruiz.me/posts/reordering) — Track the moved item by identifier. Try two rows with the same label.
- [Christopher Chedeau · Image layout and reordering](https://blog.vjeux.com/2012/image/image-layout-algorithm-facebook-reordering.html) — Reverse the operation. Check that the original arrangement returns, including unchanged neighbors.
- [Shu Ding · Y86 emulator controls](https://github.com/shuding/y86/blob/b8a63b04d4c194cc9e2d3d6b73760c81b7f184a8/src/script/controllers/main.js#L213-L247) — Pair a forward step with the previous state. Back up across the event that caused the result.

## When does motion help a reader understand a change?

**Try this.** Repeat the action quickly, reverse it halfway, and try it with reduced motion. The final state and reason should agree in all three readings.

- [Emil Kowalski · You Don’t Need Animations](https://emilkowal.ski/ui/you-dont-need-animations) — Judge an interaction by how often it happens. Make repeatedly used choices respond immediately.
- [Rauno Freiberg · Graph Slider](https://rauno.me/craft/graph-slider) — Let the indicator follow the path it measures. Check that the value and position agree at each end.
- [Tobias Ahlin · Action-driven animation](https://tobiasahlin.com/blog/meaningful-motion-w-action-driven-animation/) — Distinguish actions with similar end states, such as posting and canceling. Preserve the outcome in text.
- [Val Head · Designing With Reduced Motion](https://www.smashingmagazine.com/2020/09/design-reduced-motion-sensitivities/) — Identify what movement communicates, then provide that information without requiring movement.

## How would we catch a convincing but wrong result?

**Try this.** Break the decisive piece of evidence in a disposable copy. The check should name the fault, then pass on the intact case.

- [Addy Osmani · Code review evaluation cases](https://github.com/addyosmani/agent-skills/blob/57d90c8b288b6d87787e6451f24af6e095ef4488/evals/cases/code-review-and-quality.json#L35-L99) — Include a closely matched case where the apparent defect has a different explanation. Check the reason, not just the verdict.
- [Mermaid · Deliberately misplaced label](https://github.com/mermaid-js/mermaid/blob/496f046a7a2d6130c308470fca378f2809f0918d/packages/diagram-sequence/src/layout/regressions.spec.ts#L291-L303) — Move a wrapped label across a line. Test it against the model's intended position, independently of page overflow.
- [The Casebook · Screenshot checker](https://github.com/ryanlanciaux/thecasebook/blob/a006b3ab952ba909db3a3dd110f2a4747c86173b/scripts/check-shoot.mjs#L1-L46) — Prove a visual comparison detects a small intentional change. Restore the control after the check.
- [Base UI · Reordered result tests](https://github.com/mui/base-ui/blob/e6db2cbad96cc7ddc6ea0ee06b91a84e7fafcfad/packages/react/src/combobox/root/ComboboxRoot.test.tsx#L8916-L8971) — Change the result order while a choice is highlighted. Verify the selected item by ID, including when it disappears.
- [Adobe React Spectrum · Focus recovery tests](https://github.com/adobe/react-spectrum/blob/e84360b61643856d867492f1745b49c206c1b4c8/packages/react-aria/test/focus/FocusScope.test.js#L1035-L1076) — Remove the control that opened a view. Check exactly where keyboard focus lands on return.
- [W3C Web Accessibility Initiative · Complex images](https://www.w3.org/WAI/tutorials/images/complex/#example-2-description-containing-textual-information) — Provide a structured route to the exact data and relationships. Try the table independently of the drawing.
- [W3C Web Accessibility Initiative · Involving users in evaluation](https://www.w3.org/WAI/test-evaluate/involving-users/) — Separate a layout check from a reader test. Ask someone to predict the result and point to the evidence.
