---
name: memory
description: Load this skill when the user wants to inspect or edit what the plugin remembers about the current Godot repository — project facts, per-file notes, raised review items — or to consolidate or forget entries.
user-invocable: true
---

# Project memory

Usage: `/godot-helpers:memory [facts|notes|raised|stats|forget <id>|consolidate]`

Memory lives outside the repository (in the plugin's data directory), keyed by repository,
so it never has to re-read the whole project. The godot-helpers MCP tools are called as
`plugin_godotHelpers_godot-helpers.<name>` (short `<name>` below); every tool takes `cwd` —
the session's current working directory.

## Steps

- `/godot-helpers:memory` or `stats` → call `<memory_list>` with `{ cwd, kind: "stats" }` and
  present the counts plus the recent facts.
- `facts` → `<memory_list>` `{ cwd, kind: "facts" }`; list id, category, status and text.
- `notes` → `<memory_list>` `{ cwd, kind: "notes" }`; mark stale notes (their file changed).
- `raised` → `<memory_list>` `{ cwd, kind: "raised" }` (findings of earlier reviews).
- `forget <id>` → `<memory_forget>` `{ cwd, id }`.
- `consolidate` → call `<memory_consolidate>` `{ cwd }` **without** `apply`. If it reports
  changes, show the summary (near-duplicate facts to merge, notes of deleted files to
  drop) and **ask the user to confirm**; only then call again with `{ cwd, apply: true }`.
- To look something up while working: `<memory_search>` `{ cwd, query }`.
