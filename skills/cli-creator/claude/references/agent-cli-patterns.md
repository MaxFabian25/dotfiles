# Agent CLI Patterns

Use this reference when designing the command surface, multiple command families, or structured output for a reusable CLI. Apply the patterns that serve the requested jobs; the examples are options, not a required command inventory.

## Mental model

The CLI is the agent's command layer. Turn a service, app, API, log source, or database into composable shell commands that future sessions can run repeatedly from any working directory.

Separate operations into discover, resolve, read, download, inspect, draft, and upload commands when their results are useful inputs to other jobs. Keep a single operation intact when extra phases would only complicate a smaller local tool.

## Help is interface

Write `--help` for a future session that has only the binary and a goal. Give each command a short description and flags with literal names from the product or API.

Good top-level help answers:

- What containers can I discover?
- What exact objects can I read?
- What stable IDs can I resolve?
- What files can I download or upload?
- Which write actions exist?
- What is the raw escape hatch (if implemented)?

## Prefer this command shape

Use consistent product nouns, then verbs where the tool has resource families:

```bash
tool-name --json doctor
tool-name --json accounts list
tool-name --json projects list
tool-name --json channels resolve --name codex
tool-name --json messages search "exact phrase"
tool-name --json messages context <message-id> --before 3 --after 3
tool-name --json logs download <build-url> --failed --out ./logs
tool-name --json media upload --file ./image.png
tool-name --json drafts create --body-file draft.json
```

For APIs whose native noun is already strong or for smaller single-purpose tools, direct verbs fit cleanly:

```bash
tool-name transform input.csv --out output.json
tool-name --json social-sets
tool-name --json drafts list --social-set <id>
tool-name --json request get /v2/me
```

The important rule is consistency. Do not mix many styles unless the product vocabulary demands it.

## Useful shapes from mature CLIs

Prefer these patterns over clever agent-only abstractions:

```bash
# Field-selected structured output: make common reads scriptable.
tool-name issues list --json number,title,url,state
tool-name issues list --json number,title --jq '.[] | select(.state == "open")'

# Human text by default, full API object when requested.
tool-name pods get <name>
tool-name pods get <name> -o json

# Product workflow commands, not just REST nouns.
tool-name logs tail
tool-name webhooks listen --forward-to localhost:4242/webhooks
tool-name webhooks trigger checkout.completed
```

Only implement filtering or templating when the user actually needs it. Stable JSON that pipes into tools such as `jq`, plus narrow read commands, are the baseline.

## Discovery, resolve, read, context

When the source uses resource IDs, design first-pass commands in this order:

1. **Discover** broad containers: workspaces, accounts, social sets, repos, projects, channels, queues.
2. **Resolve** human input into IDs: user names, channel names, permalinks, PR URLs, build URLs, customer slugs.
3. **Read** an exact object: issue, event, thread, draft, customer, job, run, media item.
4. **Context** around an anchor when useful: nearby messages, parent thread, surrounding logs, audit history.

Accept existing stable IDs directly so sessions do not repeatedly search when they already have an ID.

## Text, JSON, files, and exit codes

Support human text when helpful and structured `--json` output everywhere agents will parse or pipe results. A local transformer can emit its native output format directly.

For `--json`:

- Emit JSON to stdout only, and send progress and diagnostics to stderr.
- Document API pass-through or envelope, success and error shapes, and examples for the implemented command families.
- Make errors under `--json` machine-readable too.
- Redact tokens, cookies, customer secrets, private headers, and unrelated payloads.

For downloads and exports:

- Write files under a user-provided `--out` path when possible.
- In JSON output, return the resulting file path, byte count when cheap, source URL or ID, and follow-up command when helpful.

For exit codes:

- Exit zero for success, including an empty result.
- Exit nonzero for auth failure, invalid input, network failure, parse failure, API error, or incomplete upload/download, with a useful error in the documented format.
- Make `doctor --json` (or equivalent diagnostics) usable even when auth or configuration is missing; report what is missing rather than crashing.

## Pagination and breadth

Start shallow by default and document the default limit. Add the provider's actual cursor, offset, or page controls as explicit, bounded knobs:

```bash
tool-name --json messages search "topic" --limit 10
tool-name --json messages search "topic" --limit 50 --all-pages --max-pages 3
tool-name --json drafts list --limit 20 --offset 40
```

Return continuation metadata (`next_cursor`, `next_url`, `offset`, `page_count`, or whatever is real for the provider).

## Raw escape hatch

The raw command is a repair hatch, not the main interface; keep named commands for repeated jobs.

Good raw commands reuse configured auth, base URL, JSON parsing, redaction, status/error handling, and `--json`:

```bash
tool-name --json request get /v2/me
```

Treat raw writes as live writes. Do not hide POST/PUT/PATCH/DELETE behind a "debug" command.

## Companion skill pattern

The companion skill should stay smaller than the CLI README and teach the path through implemented commands for common jobs:

```md
Start with (only when setup or discovery is needed):

tool-name --json doctor
tool-name --json accounts list

For [common job]:

tool-name --json ...
tool-name --json ...

Rules:

- Prefer installed `tool-name` on PATH.
- Use --json when analyzing output.
- Create drafts by default.
- Do not publish/delete/retry/submit unless the user asked.
- Use `request get ...` only when high-level commands are missing.
```

Include write or raw-request examples only when those commands exist, state the authorization needed for their actual effects, and include JSON shape notes only when the agent needs them to choose the next command.
