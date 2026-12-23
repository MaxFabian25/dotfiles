---
name: imagegen
description: Generate or edit raster images when the task benefits from AI-created bitmap visuals such as photos, illustrations, textures, sprites, mockups, or transparent-background cutouts. Use to create a brand-new image, transform an existing image, or derive variants from references, when the output should be a bitmap asset rather than repo-native code or vector. Do not use when the task is better handled by editing existing SVG/vector/code-native assets, extending an established icon or logo system, or building the visual directly in HTML/CSS/canvas.
---

# Image Generation Skill

Generate or edit images for the current project (website assets, game assets, UI mockups, product mockups, wireframes, logo exploration, photorealistic images, infographics).

Claude Code has no built-in image tool. This skill generates images two ways:

- **Default — codex CLI bridge (ChatGPT subscription):** shells out to the user's installed `codex` CLI, which runs Codex's built-in image generation on the user's ChatGPT subscription. No `OPENAI_API_KEY`, no per-image API billing. Wrapper: `scripts/imagegen_codex.sh`.
- **Fallback — OpenAI Image API CLI:** the bundled `scripts/image_gen.mjs` (gpt-image-2), run with Bun. It has the API/model controls that the bridge lacks (masks, `generate-batch`, `input_fidelity`, `gpt-image-1.5` true transparency). Requires `OPENAI_API_KEY` and is **billed per image, separately from the ChatGPT subscription**.

## Rules

- Use the **codex bridge** by default for normal generation and editing.
- Do not silently switch to the API-key fallback. Switch only when the codex CLI is missing, the user asks for explicit CLI/API/model controls, or a confirmed `gpt-image-1.5` true-transparency request requires it — and tell the user it costs per image via `OPENAI_API_KEY`.
- Use the API `gpt-image-1.5 --background transparent` path only after the user confirms it. Explain that this path is needed because `gpt-image-2` does not support `background=transparent`, and that the default route is the one under [Transparent images](#transparent-images).
- Never modify `scripts/image_gen.mjs`, which is built from `packages/skills/src/imagegen/scripts/image_gen.ts` in the dotfiles repository. If something is missing, change that source and rebuild with `bun scripts/build-skills.ts imagegen` in that repository.

## Quick start (codex bridge)

```bash
BRIDGE="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/imagegen/scripts/imagegen_codex.sh"

# Generate
"$BRIDGE" --out output/imagegen/hero.png \
  --prompt "minimal hero photo of a ceramic coffee mug, soft studio light, generous negative space, no text, no watermark"

# Edit an existing file (preserve everything not mentioned)
"$BRIDGE" --out output/imagegen/product-sunset.png \
  --edit assets/product.png \
  --prompt "replace only the background with a warm sunset gradient; keep the product and its edges unchanged"

# Use reference images for style only
"$BRIDGE" --out output/imagegen/cover.png \
  --reference refs/moodboard.png \
  --prompt "album cover in the reference's color and texture, new subject: a lone lighthouse"

# Preview the exact codex invocation without running it
"$BRIDGE" --dry-run --out /tmp/x.png --prompt "test"
```

The bridge writes the image to `--out`, then **view it with the Read tool** to validate it. It runs `codex exec` headless with `--sandbox workspace-write`. Generation can take a couple of minutes.

When a run fails, read Codex's own messages above the last error line:

- **"The '…' model is not supported when using Codex with a ChatGPT account":** the account doesn't offer the model that `~/.codex/config.toml` names. While the sign-in works, `codex debug models | jq -r '.models[] | select(.visibility == "list").slug'` names the ones that it offers. Pass one of them with `--model`.
- **The `image_gen` tool isn't available:** Codex doesn't offer it to an account on ChatGPT's free plan, whichever model you pass. Tell the user that the bridge needs a paid plan.
- **A usage limit or a revoked sign-in:** tell the user what Codex said. A retry fails the same way until the limit resets or they sign in again.

## When not to use

Beyond the cases in the description, do not use this skill for a small local edit when the source already exists in an editable native format, or for any task where the user clearly wants deterministic code-native output.

## Decide intent and strategy

1. **Intent — generate vs edit.** If the user wants to modify an existing image while preserving parts of it, it's an **edit** (`--edit`). If images are only style/composition/mood references, or there are no images, it's a **generate** (optionally `--reference`).
2. **Strategy — one asset vs many.** One asset → one bridge call. Many distinct assets → one bridge call each (or one `generate-batch` job in the fallback). Variants of one prompt → the API fallback's `--n` (1–10), or repeated bridge calls.

Assume a new image unless the user clearly asks to change an existing one.

## Workflow

1. Pick the path: codex bridge by default; API fallback only when justified (above).
2. Decide intent (generate/edit) and strategy (single/many/variants).
3. Decide whether output is preview-only or project-bound.
4. Collect inputs: prompt(s), exact verbatim text, constraints/avoid list, and any input images with their role (reference vs edit target).
5. Shape the prompt per [Prompt augmentation](#prompt-augmentation).
6. Run the bridge (or fallback) and save per the policy below.
7. View each output with the Read tool and validate: subject, style, composition, text accuracy, invariants/avoid items.
8. Iterate with one targeted change, then re-check.
9. Report the final saved path(s), the final prompt(s), and which path (bridge or API fallback) was used.

## Save-path policy

- If the user names a destination, write there (`--out`).
- If the asset is project-bound, write it into the workspace and update any consuming code/references.
- If it's preview-only, keep it under `output/imagegen/`.
- Do not overwrite an existing asset unless the user asked for replacement; otherwise use a versioned sibling name like `hero-v2.png`.

## Transparent images

Default path (no API key): generate a removable chroma-key source via the bridge, then convert the key color to alpha locally.

```bash
BRIDGE="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/imagegen/scripts/imagegen_codex.sh"
"$BRIDGE" --out tmp/imagegen/source.png --prompt "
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
- Offer the API fallback's true transparency (`gpt-image-1.5 --background transparent --output-format png`), under the asking rule in [Rules](#rules), for complex subjects (hair, fur, feathers, smoke, glass, liquids, translucent/reflective materials, soft shadows), when local removal fails validation, or when the user asks for true/native transparency.
- `remove_chroma_key.mjs` and the API fallback need only Bun: each bundle carries its own image code and HTTP client, so there is nothing to install.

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

## API fallback (OpenAI Image API)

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

- `references/prompting.md` — shared prompting principles for both paths.
- `references/sample-prompts.md` — copy/paste prompt recipes by asset type (website, game, wireframe, logo, etc.).
- `references/cli.md` — the API fallback CLI (`scripts/image_gen.mjs`) usage and examples.
- `references/image-api.md` — API/CLI parameter reference for the fallback.
- `scripts/remove_chroma_key.mjs` — local chroma-key → alpha helper for transparent images.
