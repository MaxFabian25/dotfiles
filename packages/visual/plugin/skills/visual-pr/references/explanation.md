# Explanation page

The default of `visual-pr`. `effect-visual` compiles one JSON input into a page without scripts. Read [Look and words](../../show-me/references/look.md) before you write. Where the two differ, follow the steps here: this page shows no lines of code, and one figure holds before and now.

## 1. Write the starter

```bash
effect-visual pr --pr 123 --repo owner/repo --out-spec /abs/path/page.json
effect-visual pr --local --base origin/main --cwd /abs/path/repo --out-spec /abs/path/page.json
```

It fills in the source and prints how many sections and words this pull request may have. The changed lines of code set that limit, and `compile` enforces it. Leave `source` as it is.

## 2. Find the idea

Answer these in a notes file beside the input before you draw anything:

1. What went wrong or was missing, and for whom? Find one real case, such as a morning, an order or a file. When the change prevents something that hasn't happened yet, take the case that it prevents and say on the page that it is expected.
2. What is the one idea? Say it without a code name. It is often a step that moved, a check that now comes first, or one source in place of two.
3. What happens now in that same case?
4. What could the reader disagree with? Look for what the change makes worse, leaves open or only assumes.

In the notes, put a source beside every fact: a log, a run, the diff or the description. Run or measure what you can. Descriptions and a vendor's documentation can be out of date, so check the ones you use against the code.

## 3. Choose the figures

Each figure answers one question, and a section holds at most one. The limit from step 1 decides how many there are, also where Look and words names another number. `effect-visual schema explanation` prints the fields and a complete example of each.

| The reader asks | Figure |
| --- | --- |
| Do two parts belong together? | `Fit` |
| In which order does it happen, and where does it stop? | `Steps` |
| When does each thing happen, and in how many places? | `Timeline` |
| How much is it, and is that too much? | `Amounts` |
| What is it made of, and how do the parts connect? | `Layers` |
| What does a person see? | `Views` |
| What does the thing itself look like? | `Drawing` |

- **Draw the idea itself.** When a step moved, show the same steps in both orders. When a part changed, show it among its neighbours.
- **Show before and now in one figure,** with the same scale and one difference.
- **Use `Views` when people will see the change,** with a real screenshot or real output of both versions.
- **Give `mark` one meaning on the whole page.** What is blue in the first figure is blue in the last.

## 4. Write the page

- **Title:** names the subject, such as "Waiting for both halves of a change". Replace the title of the pull request, which names the code.
- **Lead:** the answer in one or two sentences. Somebody who stops there knows what changed for them.
- **Sections:** the real case, the idea, then the same case before and now. A small change needs one or two.
- **Caption:** what the marks mean and where the facts come from. Say when a part is expected and hasn't been seen yet, or when somebody stepped in by hand.
- **Limits:** the points from question 4 that matter most, each with its consequence.
- **Evidence:** what has been observed so far.
- **Code names and measured values:** put `backticks` around them, and use few.

The page can travel as far as its pull request. Before you put a name, a number, a screenshot or a path on it, check that everybody who can open the pull request may see it. When a fact that you leave out changes how the page reads, tell the user in your reply.

## 5. Compile and look

```bash
effect-visual compile --input /abs/path/page.json --output /abs/path/page.html --check
effect-visual check /abs/path/page.html --shots /abs/path/shots
```

`compile` prints how much of the limit the page uses. `check --shots` runs the browser check and saves the page at 390 and 728 px, in light and dark, and as a PDF.

1. When the page is too long, explain fewer things. Splitting sentences or shrinking a figure doesn't help the reader.
2. Look at all five files after your last change to the words. The checks find clipped and overlapping text. They can't tell whether a figure is right.
3. Compare every number, time and order on the page with its source once more.
4. Test the page on a cold reader when you can start another agent. Give it only the pictures, and ask what changed, why, and what could be criticised. Rewrite what it gets wrong.

Done when the checks pass, every fact has its source, and the cold reader describes the change correctly.

## 6. Hand it over

Link the file, and say in two or three sentences what changed and what the reader may want to question. To show the page inside T3 Code, compile the same input with `--mode t3` to a different output path.

When the user asks to attach it to the pull request on GitHub, upload it as an artifact. Everybody who can open the pull request can then read it. The page belongs to the commit in the command, so GitHub hides it after the next push. Make it again from the new state and upload it under the same name. It keeps its address.

```bash
jq -Rs --arg sha "$(gh pr view 123 -R owner/repo --json headRefOid -q .headRefOid)" \
  '{type: "embedded_html", commit_oid: $sha, body: .}' /abs/path/page.html |
  gh api -X PUT repos/owner/repo/pulls/123/artifacts/explanation --input - --jq .number
```

The page is then at `https://github.com/owner/repo/pull/123/artifacts/NUMBER`. Open it there and look at it.
