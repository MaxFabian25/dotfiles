# Prose

Prose is a writing skill for AI agents. It helps draft, edit, and review English and Danish prose,
with house preferences and references for technical documentation, interface copy, citations,
terminology, and editorial work.

The house defaults include British English spelling and Danish punctuation without the optional
start comma. Supplied text keeps its dialect, voice, and established mechanics, such as serial-comma
use and quotation marks, unless you ask to change them. Your
instructions and the requirements of your project, publisher, or chosen style take precedence
in the parts they cover.

## Use Prose

Once the skill is installed, give it the text and the result you want. For example:

```text
$prose Edit this explanation for clarity. Preserve the technical terms and quoted text.
```

Other useful requests include drafting Danish interface messages, reviewing a README, or formatting
citations in a specified APA or Chicago style. State the audience, language, and constraints that
matter. When installed as the Prose plugin, the reader skill is named `$prose:prose`.

### Install the local skill

Clone this repository:

```sh
git clone https://github.com/MaxFabian25/dotfiles.git
```

Copy the `prose`, `charts`, and `decks` directories from the cloned `dotfiles/packages/prose/plugin/skills`
into `.agents/skills` in the project where you want to use them. Keep each `references` directory
alongside its `SKILL.md`. The charts and decks skills link to Prose's references, so install all three.
Codex loads project skills from `.agents/skills`; see the official
[local skill documentation](https://learn.chatgpt.com/docs/build-skills#where-codex-loads-local-skills).

If you already use a marketplace that lists Prose, install its plugin entry instead. The release
payload is the repository's `plugin/` directory. Writing prose requires no build step; running the
bundled helper scripts (`scan_prose.mjs`, `hidden_records.mjs`, `contrast.mjs`, and
`page_width.mjs`) uses Bun (or Node.js 22 or later where Bun is absent).

## How it works

The [reader skill](plugin/skills/prose/SKILL.md) applies the house choices and follows the
[reference index](plugin/skills/prose/references/index.md) for the requested writing task. It reads
relevant guidance on demand. The references supply writing choices; the agent still performs the
drafting and editing.

Before a picture or document leaves you, `hidden_records.mjs` shows which hidden records it carries,
such as its author, program, place, and C2PA content credentials, and writes a copy without them. It
reads PNG, JPEG, WebP, PDF, DOCX, PPTX, and XLSX, and leaves a file alone when it can't read all of it.
What it can't remove without a visible change, such as names on comments, and any text that it doesn't
know, it names as `stays`.

Where a file marks content as hidden, unused, or cut away, such as a hidden sheet or the rest of a
cropped picture, the script names the place and leaves the content there. It knows the marks that
[`records/src/hidden.blood`](records/src/hidden.blood) lists, and says `no records` when it finds none
of them and nothing else to name. It leaves out text on a deck's layouts, masters, and handouts, the
part of a picture that a shape or a PDF's clipping path hides, and what a click or a menu shows. The
program's name stays in a workbook from Excel without a line.

The work happens in one WebAssembly module without imports, so nothing reaches the network. The script
doesn't judge content that only looks hidden, such as white text or a shape under another one, and it
can't see a mark in the picture or the words themselves, such as SynthID.

The [charts skill](plugin/skills/charts/SKILL.md) adds house rules for chart marks, table and
dashboard layout, and the code that builds a display. Prose supplies the words in and around each
display.

The [decks skill](plugin/skills/decks/SKILL.md) adds house rules for slide decks: main slides
and backup, cuts that keep a claim, native charts, fonts outside the app's set, and briefs for a
fresh reviewer. Charts and Prose govern the displays and words on each slide.

Each rule is maintained in one reference. [Source records](plugin/skills/prose/references/source-manifest.md)
show where the guidance and terms come from and where that guidance applies. Including a source
in the library does not make its rules apply to every passage. Quotations, official names, and
exact technical text keep their required forms.

## Develop Prose

See [CONTRIBUTING.md](CONTRIBUTING.md) for editing, checks, and release instructions. The
`prose-maintainer` skill applies those instructions to repository work. In the raw plugin source,
all four skills allow implicit invocation; the dotfiles setup marks `prose-maintainer`
explicit-only.

Report defects or propose changes through [GitHub issues](https://github.com/MaxFabian25/dotfiles/issues).
