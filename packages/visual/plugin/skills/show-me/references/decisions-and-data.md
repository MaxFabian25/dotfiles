# Decisions and data

Name the population, time window, unit and source before comparing values. Keep the original precision for calculations and threshold tests. Round the display only as far as the evidence permits. Check one result by hand, especially near a cutoff.

## Which plan fits?

Start with the goal and the hard limit. In the [workweek](workweek.json), the goal is five covered days. The budget is 22 hours. A day counts only if it meets the daily minimum.

For two deadlines, [draw both cutoffs](alternatives.json) at the same scale. For a schedule, give the daily hours under each assumption.

1. **Show a plan that works.** With a four-hour minimum, **Balance weekdays** moves two hours from Tuesday to Monday and one from Thursday to Wednesday. The daily hours become 4, 4, 4, 4 and 6. All five days qualify. The original schedule covers three.
2. **Change one assumption.** Raise the minimum to five hours. The same plan now covers only Friday. **Protect four days** gives 5, 5, 2, 5 and 5 hours. It covers four days within budget, one more than **Original**.
3. **Prove the limit.** Five days need at least 5 × 5 = 25 hours. Rearranging 22 hours cannot work. **Add three hours** closes Wednesday's gap and reaches the target, but exceeds the budget. State both facts.

Use `Playground.decision` when the goal is to reach a minimum result at the lowest cost. Name the `cost` and `result` outputs, their units, the `budget` and the `target`. Give at least two presets distinct labels. Set the same controls in every preset. Leave the shared assumption out of the presets and point `assumption` at its `Select` control. In the example, changing plans leaves the daily minimum alone. **Reset** returns to **Balance weekdays** at four hours.

The comparison ranks the listed presets. The reader's trial can differ from all of them.

- Among plans that reach the target within budget, the lowest cost wins. A higher result breaks a tie. Compare the winner with the next feasible plan or the best other plan within budget.
- If none reaches the target within budget, choose the highest result you can afford. A lower cost breaks a tie. If none fits the budget, say so. Report the extra cost of the cheapest plan that reaches the target. If none reaches it at any price, the presets alone cannot tell you how much extra would suffice.
- A different winning plan at another setting shows one reversal. It does not locate an exact tipping point between settings. Claim a best possible result only with a bound like the 25 hours above or a check of every admissible plan.

## What changed, and relative to what?

- **Percentages.** In the [depot comparison](accuracy.json), 80% to 90% is a gain of **10 percentage points**. Relative to 80%, the increase is **12.5%** (10 ÷ 80). Use numeric `Compare` values with `unit: "%"`. Add `showRelativeChange: true` only when the relative change matters and the baseline is positive. Growth from zero has no defined percentage.
- **Trials.** A `Playground` output with `format: "percent"` takes 80 for 80%. For a signed difference, use `format: "delta"` and the difference's unit, such as `"percentage points"`. Omit `higherIsBetter` unless the reader's goal tells you which direction is better.
- **Subgroups.** Use [`Connected`](connected.json) for two readings of the same measure on each row. Phone checkout rose 10 percentage points, tablet fell 3 and desktop held steady. When a total moves, check whether the mix of groups changed before attributing the movement to a change within groups.

## Who counts toward the total?

Use [`Rates`](rates.json) for whole counts of successes and eligible cases. Nine of 10 early visitors signed up, as did nine of 90 later visitors. The overall rate is **18 of 100, or 18%**. Averaging 90% and 10% gives 50% because it gives the two groups equal weight.

- Set `population` to `"disjoint"` and `pool` to `true` only when each case appears once and the definitions and time windows agree. A zero denominator gives no rate.
- For `"overlapping"` or `"unknown"` populations, show separate rates. Do not stack those groups as parts of a whole. A combined rate needs counts without duplicates.
- To report a combined percentile, use the underlying observations or a suitable combined distribution. Averaging two groups' 95th percentiles does not give the overall 95th percentile.

## Did time pass, or is a measurement missing?

For elapsed time in a line, area or sparkline, use `xScale: "time"` with strictly increasing `YYYY-MM-DD` categories. Otherwise the categories receive equal space. In the [depot reports](accuracy.json), 1 to 2 December takes one day. The next interval, to 11 December, takes nine.

Include an expected date with `null` when its measurement is missing. West has a gap on 2 December and a measured zero on 11 December. Check the marks and the table. In the trial, change the last day to 16 on-time deliveries out of 20. The rate reaches 80% and the earlier gap stays open.

For an additive `waterfall`, use one complete series: an initial level followed by signed changes. The chart draws the ending itself, so keep the final balance out of the values. State it as `"ending": { "label": "Closing", "value": 127 }`, and the program refuses a balance that differs from the sum. To compare overlapping durations, use [`Requests`](requests.json) instead. Give every request a start and end from the same origin in `ms` or `s`.

The page took the first 60 ms. Prices ran from 60 ms to 320 ms and Image from 140 ms to 400 ms. They overlapped for 180 ms, so the three requests totaled 580 ms of work in 400 ms. Timing alone does not establish a dependency.

## How much weight can the evidence bear?

Use [`Scatter`](scatter.json) for paired numeric measurements. Label both axes with their units and state which observations you included. Give each point a distinct label. If points have intervals, give each `interval` a `low` and `high` around its plotted y value. Use `intervalLabel` to say what the bounds mean.

At eight jobs per batch, the median was 110 jobs per second across ten runs. The observed range was 94 to 122. At sixteen jobs, the median was 105 and the range was 82 to 116. The bounds show the slowest and fastest runs. They do not form a confidence interval. Overlap alone cannot settle statistical significance. An association alone cannot establish cause.

## Does the same option win on both measures?

Use [`Linked`](linked.json) when the reader needs to track one item across two or more measures with different units. Give each row a stable `id`, a distinct label and one value per metric in the same order. Keep a missing value in place as `null`.

Select **Economy** by price. The other chart should follow the same row. The €3 quote has no promised delivery time. It does not promise zero days. Select **Priority** by delivery time and check its €8 price. It is the cheapest quote that promises delivery within two business days.
