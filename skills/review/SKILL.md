---
name: review
description: Load this skill when the user wants to review a code change in a Godot repository (a branch comparison, staged or unstaged changes, recent commits, a commit or range). Runs the full review pipeline: resolve the target, read the diff, run the project checks in the sandbox, route GodotPrompter skills per file, review each part in a review-worker subagent, keep DESIGN.md/AGENTS.md consistent, and present the report.
user-invocable: true
---

# Review a Godot change

Usage: `/godot-helpers:review <what> [--no-checks] [--no-docs] [--no-open]`

`<what>` describes the change in plain words: "this branch against develop", "staged",
"unstaged", "uncommitted", "the last 3 commits", a commit hash, or a range `base..head`.

## Tool naming

This skill drives the godot-helpers MCP tools. Their full names are
`plugin_godotHelpers_godot-helpers.<name>`; below they are written as `<name>`. Every tool
takes a `cwd` argument — pass the session's current working directory. Inside a Godot
repository the gate hook blocks the built-in shell and file writes: use the plugin's
sandboxed `<bash>` tool for commands, and never edit files except in the doc pass below.

## Steps

1. **Prepare.** Call `<review_prepare>` with `{ cwd, text: "<what>", checks: <not --no-checks> }`.
   - If the result has `needsInterpretation: true`, turn the words into a git range or target
     yourself (the result includes a `targetPrompt` for exactly this), **ask the user to
     confirm**, then call `<review_prepare>` again with the confirmed description.
   - Relay the returned `warnings` (e.g. local base branch behind origin) to the user.
   - Remember the returned `reviewId` and `dir`.
1b. **Refine routing** (skip with `--rules-only`). Call `<route_classify>` `{ cwd, reviewId }`.
   It asks the local decision model one yes/no question per candidate skill per file and updates the
   units. If it reports the classifier unavailable, keep the rule-based routing. Before the first
   review, you may call `<skills_update>` `{ cwd }` to fetch the newest GodotPrompter skills.
2. **Review each unit.** For each entry of the result's `units`, spawn one
   `godot-helpers:review-worker` subagent (`agents.spawn`) with a message containing: the
   repository root, the review `dir`, the unit `id`, and the unit's files and skills. The
   worker reads `units/units.json`, reviews, and reports via `<review_comment>` /
   `<review_done>`. Run them in parallel when the model allows; wait for all to finish.
   (If subagents are unavailable, review each unit yourself in this conversation, reading
   `units/units.json`, and call `<review_comment>` / `<review_done>` directly.)
3. **Doc pass** (skip with `--no-docs`). Call `<docpass_start>` `{ cwd, reviewId }` — this
   activates the gate's doc-pass marker, so small edits on `DESIGN.md`/`AGENTS.md` at the
   repo root are allowed for a few minutes. Work through the returned `message`: keep the
   two docs consistent with the code using the built-in `edit` tool (small exact
   replacements only; never rewrite). Then call `<docpass_finish>` `{ cwd, reviewId }`.
4. **Finalize.** Call `<review_finalize>` `{ cwd, reviewId, summary }`. It merges worker comments with
   the check findings, dedupes, marks repeats of earlier reviews, writes `review.md`, and
   returns the summary. Write `summary` as 2-3 sentences saying what the change does and how
   ("this change does X and Y by implementing Z") — not file/finding counts, which the report
   header already shows. The key-findings paragraph is added automatically from the
   critical/important findings.
5. **Report.** Present the summary (findings by severity, per file, doc-pass changes).
   Call `<review_open>` `{ cwd, reviewId }` unless `--no-open`; `<review_list>` shows past
   reviews.
