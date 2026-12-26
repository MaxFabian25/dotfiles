---
name: imagegen
description: Generate or edit raster images when the task benefits from AI-created bitmap visuals such as photos, illustrations, textures, sprites, mockups, or transparent-background cutouts. Use to create a brand-new image, transform an existing image, or derive variants from references, when the output should be a bitmap asset rather than repo-native code or vector. Do not use when the task is better handled by editing existing SVG/vector/code-native assets, extending an established icon or logo system, or building the visual directly in HTML/CSS/canvas.
---

# Image Generation Skill

Generate or edit images for the current project (website assets, game assets, UI mockups, product mockups, wireframes, logo exploration, photorealistic images, infographics).

Claude Code has no built-in image tool. This skill makes images in three ways. Take the first one that the machine has:

1. **`agent imagegen`, the default.** It runs the bundled `scripts/image_gen.mjs` through the Codex account pool that the machine's other Codex runs use. An image counts against the pool's allowance and costs nothing extra. A machine has this route when `agent imagegen --help` prints the script's help.
2. **The codex CLI bridge**, `scripts/imagegen_codex.sh`, on a machine without `agent imagegen`. It runs Codex's own image tool on the ChatGPT plan that `codex` is signed in to, which has to be a paid one.
3. **The OpenAI Image API**, `scripts/image_gen.mjs` with an `OPENAI_API_KEY`. It bills each image, so use it only when the user asks for it.

## Rules

- The owner of this setup chose the pool on 23 December 2026, over a paid plan for the bridge and over an API key that bills each image. So use it without asking. When it refuses, tell the user what it said and stop there. The other two routes don't take its place.
- Tell the user about the cost per image before the first call with an `OPENAI_API_KEY` of their own.
- Never modify `scripts/image_gen.mjs`, which is built from `packages/skills/src/imagegen/scripts/image_gen.ts` in the dotfiles repository. If something is missing, change that source and rebuild with `bun scripts/build-skills.ts imagegen` in that repository.

## Quick start

```bash
# Generate
agent imagegen generate --out output/imagegen/hero.png \
  --prompt "Minimal hero photo of a ceramic coffee mug, soft studio light, generous negative space, no text, no watermark. Wide landscape image, 3:2 aspect ratio."

# Edit an existing file. Say what stays. --mask FILE limits the change to the mask's transparent area.
agent imagegen edit --image assets/product.png --out output/imagegen/product-sunset.png \
  --prompt "Replace only the background with a warm sunset gradient. Keep the product and its edges unchanged."

# Use a reference image for style only. Repeat --image for more.
agent imagegen edit --image refs/moodboard.png --out output/imagegen/cover.png \
  --prompt "New album cover with a lone lighthouse. Take only the color and texture from Image 1."

# Print the request without sending it
agent imagegen generate --dry-run --out output/imagegen/test.png --prompt "test"
```

An image takes about 15 to 45 seconds. Then **view it with the Read tool** to validate it. The script prints `OPENAI_API_KEY is set.`, which means the pool's key here.

The pool doesn't follow every option (tried on 26 December 2026):

- **Shape:** it ignores `--size`. Put the shape into the prompt, such as "Tall portrait image, 2:3 aspect ratio." The longest edge was 1672 pixels at most.
- **Variants:** it sends one image per request, whatever `--n` says. Repeat the call, or give `generate-batch` one line per variant.
- **Format:** it always sends a PNG. Give `--out` a `.png` name and convert the file afterwards.
- **Model:** `gpt-image-1.5`, `gpt-image-2` and `gpt-image-2.6-sunburst` all got the same model, so leave out `--model`.
- **Quality:** some requests for `low` came back as `medium`.

[The CLI reference](references/cli.md) has the other options. Its commands work here with `agent imagegen` in place of `bun --no-env-file --config=/dev/null "$IMAGE_GEN"`.

## The codex bridge

```bash
BRIDGE="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/imagegen/scripts/imagegen_codex.sh"

"$BRIDGE" --out output/imagegen/hero.png --prompt "..."
"$BRIDGE" --out output/imagegen/product-sunset.png --edit assets/product.png --prompt "..."
"$BRIDGE" --out output/imagegen/cover.png --reference refs/moodboard.png --prompt "..."
"$BRIDGE" --dry-run --out output/imagegen/test.png --prompt "test"
```

It runs `codex exec` headless with `--sandbox workspace-write` and writes the image to `--out`. An image can take a couple of minutes.

When a bridge run fails, read Codex's own messages above the last error line:

- **"The '…' model is not supported when using Codex with a ChatGPT account":** the account doesn't offer the model that `~/.codex/config.toml` names. While the sign-in works, `codex debug models | jq -r '.models[] | select(.visibility == "list").slug'` names the ones that it offers. Pass one of them with `--model`.
- **The `image_gen` tool isn't available:** Codex doesn't offer it to an account on ChatGPT's free plan, whichever model you pass. Tell the user that the bridge needs a paid plan.
- **A usage limit or a revoked sign-in:** tell the user what Codex said. A retry fails the same way until the limit resets or they sign in again.

## When not to use

Beyond the cases in the description, do not use this skill for a small local edit when the source already exists in an editable native format, or for any task where the user clearly wants deterministic code-native output.

## Decide intent and strategy

1. **Intent — generate vs edit.** If the user wants to modify an existing image while preserving parts of it, it's an **edit**. If images are only style/composition/mood references, or there are no images, it's a new image. `agent imagegen` takes references through `edit --image`, with a prompt that says what to take from each. The bridge takes them through `--reference`.
2. **Strategy — one asset vs many.** One asset → one call. Many distinct assets, or variants of one prompt → one `generate-batch` job, or one bridge call each.

Assume a new image unless the user clearly asks to change an existing one.

## Workflow

1. Pick the route: the first of the three that the machine has.
2. Decide intent (generate/edit) and strategy (single/many/variants).
3. Decide whether output is preview-only or project-bound.
4. Collect inputs: prompt(s), exact verbatim text, constraints/avoid list, and any input images with their role (reference vs edit target).
5. Shape the prompt per [Prompt augmentation](#prompt-augmentation).
6. Make the image and save it per the policy below.
7. View each output with the Read tool and validate: subject, style, composition, text accuracy, invariants/avoid items.
8. Iterate with one targeted change, then re-check.
9. Report the final saved path(s), the final prompt(s), and which route was used.

## Save-path policy

- If the user names a destination, write there (`--out`).
- If the asset is project-bound, write it into the workspace and update any consuming code/references.
- If it's preview-only, keep it under `output/imagegen/`.
- Do not overwrite an existing asset unless the user asked for replacement; otherwise use a versioned sibling name like `hero-v2.png`.

## Transparent images

Ask for a transparent background, and the image gets real alpha, also around hair-fine edges and inside a handle:

```bash
agent imagegen generate --background transparent --out output/imagegen/mug.png \
  --prompt "A blue ceramic mug with a handle, product cutout, isolated, no shadow"

# Cut a subject out of an existing picture
agent imagegen edit --background transparent --image photo.png --out output/imagegen/apple.png \
  --prompt "Isolate the apple with its stem and leaf. Keep it unchanged. No shadow."
```

**Say in the prompt that the subject stands alone,** in words such as "isolated cutout on a transparent background, no floor, no shadow". The option only clears what lies outside the scene that the prompt describes. On 26 December 2026, three of three prompts that said just "studio photo" kept a white patch of floor with the shadow on it, and four of four that asked for a transparent background came out clean.

Check three things: the corners are clear, the subject is solid, and nothing else is left. A patch of floor passes the first two, so view the image over a strong color, for example in an HTML page with a magenta background. Allow for rounding: a clear corner can have an alpha of 1, and a solid subject comes out at about 250 to 254 of 255.

With an `OPENAI_API_KEY`, the option is the same, but nobody has tried it there. OpenAI calls it a preview for `gpt-image-2`, so if the API refuses it, use `--model gpt-image-1.5`.

### Remove a flat background color

With the codex bridge, or when the edges of a transparent image fail the check, generate the subject on a flat key color and turn that color into alpha:

```bash
agent imagegen generate --out tmp/imagegen/source.png --prompt "
Create the requested subject on a perfectly flat solid #00ff00 chroma-key background for background removal.
The background must be one uniform color with no shadows, gradients, texture, reflections, floor plane, or lighting variation.
Keep the subject fully separated with crisp edges and generous padding. Do not use #00ff00 in the subject.
No cast shadow, no contact shadow, no reflection, no watermark, and no text unless requested."

bun --no-env-file --config=/dev/null "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/imagegen/scripts/remove_chroma_key.mjs" \
  --input tmp/imagegen/source.png --out output/imagegen/final.png \
  --auto-key border --soft-matte --transparent-threshold 12 --opaque-threshold 220 --despill
```

- Choose a key color unlikely to appear in the subject: default `#00ff00`; use `#ff00ff` for green subjects; avoid `#0000ff` for blue subjects.
- Validate the result has an alpha channel, transparent corners, plausible coverage, and no key-color fringe. If a thin fringe remains, retry with `--edge-contract 1 --force`; use `--edge-feather 0.25` only for visibly stair-stepped edges on non-shiny subjects.
- Use soft matte and despill for antialiased edges; hard tolerance-only removal is mainly for flat pixel-art or exact-color fixtures.

## Prompt augmentation

Reformat user prompts into a structured, production-oriented spec without blindly adding detail. Use only the lines that help.

The [specificity policy](references/prompting.md#specificity-policy) says when to add detail and what not to invent; brand names that the request does not imply count as invented too.

### Shared prompt schema

```text
Use case: <taxonomy slug>
Asset type: <where the asset will be used>
Primary request: <user's main prompt>
Input images: <Image 1: role; Image 2: role> (optional)
Scene/backdrop: <environment>
Subject: <main subject>
Style/medium: <photo/illustration/3D/etc>
Composition/framing: <wide/close/top-down; placement>
Lighting/mood: <lighting + mood>
Color palette: <palette notes>
Materials/textures: <surface details>
Text (verbatim): "<exact text>"
Constraints: <must keep/must avoid>
Avoid: <negative constraints>
```

For edits, list invariants (`change only X; keep Y unchanged`) every iteration. Quote exact text verbatim and specify typography + placement; for tricky words, spell them letter-by-letter. If a critical detail blocks success, ask; otherwise proceed.

### Use-case taxonomy (slugs)

Generate: `photorealistic-natural`, `product-mockup`, `ui-mockup`, `infographic-diagram`, `scientific-educational`, `ads-marketing`, `productivity-visual`, `logo-brand`, `illustration-story`, `stylized-concept`, `historical-scene`.

Edit: `text-localization`, `identity-preserve`, `precise-object-edit`, `lighting-weather`, `background-extraction`, `style-transfer`, `compositing`, `sketch-to-render`.

## OpenAI Image API

[Rules](#rules) says when to use it.

```bash
IMAGE_GEN="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/imagegen/scripts/image_gen.mjs"
export OPENAI_API_KEY=...             # never paste the key in chat; set it locally

bun --no-env-file --config=/dev/null "$IMAGE_GEN" generate --prompt "..." --out output/imagegen/asset.png
bun --no-env-file --config=/dev/null "$IMAGE_GEN" edit --image in.png --prompt "..." --out output/imagegen/edited.png
bun --no-env-file --config=/dev/null "$IMAGE_GEN" generate-batch --input jobs.jsonl --out-dir output/imagegen/
```

`--no-env-file` keeps Bun from loading a `.env` file from the current folder, so set `OPENAI_API_KEY` in the environment. `--config=/dev/null` keeps Bun from running a `bunfig.toml` preload from the current folder. On Windows, write `--config=NUL`, because Bun there refuses `/dev/null`, and pass the installed script's path.

- Defaults to `gpt-image-2`; `--dry-run` prints the request. The other defaults are in [the CLI reference](references/cli.md#defaults), and the sizes, quality values and input fidelity that each model accepts are in [the API reference](references/image-api.md#model-summary).
- If `OPENAI_API_KEY` is missing: create a key at https://platform.openai.com/api-keys and set it as an env var. Never ask the user to paste the full key in chat.

## Reference map

- `references/prompting.md` — prompting principles for every route.
- `references/sample-prompts.md` — copy/paste prompt recipes by asset type (website, game, wireframe, logo, etc.).
- `references/cli.md` — usage and examples of `scripts/image_gen.mjs`, which `agent imagegen` runs too.
- `references/image-api.md` — the Image API's parameters and models.
- `scripts/remove_chroma_key.mjs` — local chroma-key → alpha helper for transparent images.
