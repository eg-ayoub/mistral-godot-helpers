# mistral-godot-helpers

A [Mistral Vibe](https://vibe.dev) plugin (native Agent Plugins 1.0 format) providing a
Godot design advisor and PR reviewer — a port of the pi.dev extension
[`pi-godot-helpers`](../pi-godot-helpers).

See [MIGRATION-PLAN.md](MIGRATION-PLAN.md) for the porting plan and the mapping from the
pi extension API to Vibe plugin components.

## Install (global)

```sh
mkdir -p ~/.vibe/plugins
cp -r <this repo> ~/.vibe/plugins/godot-helpers
```

Then in Vibe run `/reload` and check `/plugins` for `godot-helpers`.

## Development

```sh
npm test            # core smoke, ported unit tests, MCP server e2e, gate hook e2e
```

- `npm run test:unit` runs the ported unit tests (node:test, no dependencies). The routing
  tests need the GodotPrompter v1.15.1 skills: they are downloaded on first run, or point
  `PGH_TEST_SKILLS` at a local copy of its `skills/` folder to run offline.
- `npm run test:server` spawns the MCP server against a fixture Godot repo (needs git;
  bwrap optional). `npm run test:gate` pipes hook payloads into the gate script.
- Requires Node >= 22.6 (`--experimental-strip-types`; 23.6+ runs the TS directly).
- After changing the plugin, re-sync the global install:
  `cp -r <this repo> ~/.vibe/plugins/godot-helpers` (minus `.git`), then `/reload` in Vibe.

## Components

| Path | What |
|---|---|
| `plugin.json` | Agent Plugins 1.0 manifest + `ai.mistral.vibe` extension (`toolNamespace: godotHelpers`) |
| `mcp.json` | stdio MCP server (`server/index.js`) — currently a `ping` health-check tool |
| `skills/` | user-invocable skills: `/godot-helpers:review`, `:advise`, `:memory`, `:status`, `:agents-md-migrate` |
| `server/` | MCP server implementation (ported modules land here) |

## Usage

Inside a Godot repository (a git repo with `project.godot`), after `/reload`:

- `/godot-helpers:review <what>` — review a change ("this branch against develop", "staged", …)
- `/godot-helpers:advise [question]` — ask the design advisor (read-only)
- `/godot-helpers:memory [facts|notes|raised|forget <id>|consolidate]` — long-term memory
- `/godot-helpers:status` — repository, sandbox, skills, classifier, memory status
- `/godot-helpers:agents-md-migrate` — rewrite AGENTS.md as principles (diff + confirm)

The skills drive the plugin's MCP tools (`plugin_godotHelpers_godot-helpers.<name>`, e.g.
`...godot-helpers.review_prepare`). In a Godot repository a `pre_tool` hook
(`ai.mistral.vibe/hooks.toml` → `hooks/gate.ts`, strict/fail-closed) enforces the safety
policy: read-only file access confined to the repo, no built-in shell (use the plugin's
sandboxed `bash` tool), writes only on `DESIGN.md`/`AGENTS.md` during a review's doc pass,
and no other plugins' tools unless allowlisted in the config. Config layers: a stable user layer
at `~/.vibe/godot-helpers/config.json` (survives plugin updates — PLUGIN_DATA is per plugin
content hash), then `<PLUGIN_DATA>/godot-helpers/config.json`, then a per-repo file. To allow
web search for public docs, add `"extraAllowedTools": ["web_search", "web_fetch"]` to the stable
file — even then, the gate
denies any query/URL that looks like repository content (a tracked repo path, a `res://` URI,
or a fenced code block), so searches stay leak-free. The guard is a heuristic, not a proof:
keep web tools off unless you need them.
