---
name: agents-md-migrate
description: Load this skill when the user wants to rewrite AGENTS.md of a Godot repository as general principles (rule, why it exists, signs of a violation, known instances) instead of one-off checklist items, following the plugin's AGENTS template. Shows the diff and asks the user before writing.
user-invocable: true
---

# Migrate AGENTS.md to principles

Usage: `/godot-helpers:agents-md-migrate`

A checklist item like "do new interactions go through the action broadcaster?" only catches
that one example. Rewrite `AGENTS.md` after the plugin's template
(`templates/AGENTS.template.md` in the plugin root): each rule becomes a **principle**, why
it exists, the **signs of a violation**, and the **known instances** (the original items).
Then a review catches the same kind of problem in a new place.

## Steps

1. Read the current `AGENTS.md`, `DESIGN.md` and enough of the code to know the real
   invariants (use `read_file`, `grep`; in a Godot repository shell commands go through the
   plugin's sandboxed `<bash>` MCP tool, `plugin_godotHelpers_godot-helpers.bash`).
2. Draft the new `AGENTS.md` following the template's structure (critical rule, where things
   live, invariants as principles, conventions).
3. **Show the user the full diff and ask for confirmation. You cannot write the file
   yourself until confirmed.**
4. Only after the user confirms, apply the change with the built-in `edit` tool on
   `AGENTS.md` (this is one of the two files the gate allows). Keep the edit minimal and
   faithful to the confirmed draft.

The previous version is recoverable from the plugin's data directory if needed.
