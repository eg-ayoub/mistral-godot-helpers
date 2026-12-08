---
name: status
description: Load this skill when the user wants to know whether the godot-helpers plugin is active and healthy in the current directory — Godot repository detection, sandbox availability, downloaded skills, classifier, and memory.
user-invocable: true
---

# Plugin status

Usage: `/godot-helpers:status`

1. Call the MCP tool `plugin_godotHelpers_godot-helpers.status` with `{ cwd }` (the session's
   current working directory).
2. Present the returned `lines` as a compact list, marking anything missing or degraded:
   - `active: false` → the cwd is not a Godot repository; the plugin does nothing here.
   - `sandbox: UNAVAILABLE` → the `bash` tool will refuse commands in this repository.
   - no downloaded skills → routing falls back to rules only until the first update.

If the user asks to fix something, point at the config files the status lines name
(under the plugin data directory) — a repository cannot loosen its own sandbox.
