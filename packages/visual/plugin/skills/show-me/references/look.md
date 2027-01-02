# Look and words

These rules hold for every picture you draw yourself and for the words around it. `effect-visual` sets its own colours and type, so on a page it compiles, use the parts on figures, movement, words and the order of [a page](#a-page), and from [Colour](#colour) the rules on what blue marks and on meaning without colour.

## Which figure

| The reader asks | Draw |
| --- | --- |
| How does it move from one state to the next? | A small outline of the thing in each state, arrows named by what causes the change, and the part that changed in blue |
| What is it made of? | The layers pulled apart in order, each with its name and values, one layer in blue |
| Why this option? | Two answers to the same question side by side, with a short line under each that sums up the difference |
| What got better, and by how much? | The same drawing twice, one above the other, with the measured value on both |
| How do the parts connect? | Named parts from top to bottom, few lines, one direction |
| What did the code change do? | The result on top, then the changed lines, then one sentence with the reason |
| What happens while it runs? | The code beside the thing it controls, with only the current part lit |
| When does each thing happen, and in how many places? | One row per place, or per group in the same state, on a shared clock, the time on each bar, and one strong line across the rows at the moment that decides |

- **One idea per figure.** When a figure needs a paragraph to decode, split it.
- **Labels sit on the thing they name.** A legend is for cases where a label can't fit.
- **Boxes hold real content,** such as a real name, value or screen. An empty shape is fine for a part that doesn't matter.
- **A value is the same everywhere.** When the text says 405 ms, the figure and the code show 405 ms.

## Colour

The surface is near black or near white, the lines are quiet, and most of the picture has no colour.

| Part | Dark | Light |
| --- | --- | --- |
| Main text and key labels | `#eeeeee` | `#1c1b18` |
| Second labels | `#b5b5b5` | `#63615a` |
| Drawing line, 1 px | `#6d6d6d` | `#8d8b85` |
| Hairline | `#2e2e2e` | `#e6e5e1` |
| Blue, the one thing to look at | `#41a4ff`, fill at 48% | `#0b68cb`, fill at 26% |
| Red, wrong or removed | `#ff7b7f` | `#c62a2f` |
| Green, right or added | `#4cc38a` | `#18794e` |

- **Blue marks one thing per figure,** and the same thing in every figure of one answer.
- **The meaning survives without colour,** in every picture. Give it a second cue that stays the same, such as a label, a shape, a position or a pattern.
- **Red and green come as a pair,** each with a word or a sign beside it. A failure on its own gets a line in the main text colour with the word, such as "refused".
- **Whatever carries meaning is at least as bright as the second labels.** Dim grey is for lines alone.
- **In a thread,** the frame in [Pictures in a thread](thread.md#the-picture) sets these colours, and the table is the fallback.

## Type and size

- **Labels:** 15 to 16 px on a desktop, 13 to 14 px on a phone.
- **Code and measured values:** Geist Mono, 14 to 15 px on a desktop, 13 to 14 px on a phone, with digits of equal width.
- **Bars and lines that carry the point:** bars at least 32 px high, the deciding line 3 px.
- **Text and headings in sentence case,** in Geist.

## Movement

The still picture comes first and is complete. Movement is a second way to see the same thing. It earns its place when it shows a wait or an order in time, a cause with its effect, or a value that changes the picture. Otherwise the picture stays still.

- **One control per figure,** under it, with a verb on it, such as "Play". The reader starts it, and it ends on the still picture.
- **Both sides of a comparison run from one press,** on the same clock and at real speed. When something is too fast to see, slow it down and write by how much.
- **With reduced motion,** the control jumps to the finished picture.

## Words

Write as a colleague who knows both tools and sells neither.

| Instead of | Write | Because |
| --- | --- | --- |
| "Plain JavaScript walks away. Effect cleans up." | "After the error" | A heading names its subject. |
| "One request fails. What happens to the one still running?" | "When one of three requests fails" | The page answers it at once, so it isn't a question. |
| "This is the price. In return, every connection is closed." | "The page gets the error at 810 ms, compared with 600 ms." | The reader judges the difference. |
| "Look to the right of the error." | "The shaded area is the time after the page has the error." | A caption says what the mark means. |
| "Orders fails" | "The orders request fails" | The noun makes a name readable. |

- **Connect the sentences** with "so", "because", "but" and "by then". A row of very short ones reads like an advert.
- **Name the real thing before its code name,** and explain a term in the sentence where it first appears.
- **Give both sides their fair case.** When the other tool can do it by hand, say so.
- **Stop after the limits,** or after the recommendations that follow them, one for each open choice. The explanation is complete without advice on how to retell it.
- **Back each claim** with a run, a source or the word "expected".

## A page

Order: the answer in one or two sentences under a title that names the subject, the real thing, the figure for what happens, the same figure with the one difference, the rule in a few lines of code when it helps, and each limit that could change the reader's decision. Most pages need three or four figures.

For a page you write yourself: running text 17 px on 27 px lines and at most 620 px wide, headings 21 px, the title 28 px, 48 to 64 px between sections, 24 px between text and figure, and at least 32 px of empty room around a drawing.
