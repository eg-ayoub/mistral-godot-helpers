# Migration plan: pi-godot-helpers (pi.dev extension) → Vibe plugin

Source: `../pi-godot-helpers` — a pi 1.3+ extension (~6.6k lines of TS in `src/`, 40 modules)
built on `@earendil-works/pi-coding-agent`'s `ExtensionAPI`.
Target: a native Agent Plugins 1.0 Vibe plugin in this repo.

## 1. Why this is a re-architecture, not a copy

pi extensions hook a host API (`registerCommand`, custom tools, `pi.on("tool_call")`,
`before_agent_start`, flags, subprocess worker mode). Vibe plugins expose components
instead: skills, MCP tools, hooks, knowledge, subagents. The port therefore maps each
pi mechanism to its Vibe equivalent:

| pi-godot-helpers mechanism | Vibe plugin equivalent |
|---|---|
| Slash commands (`/advise`, `/review`, `/memory`, `/godot-helpers-status`, …) registered via `pi.registerCommand` | User-invocable skills: `skills/<name>/SKILL.md`, invoked as `/<plugin>:<skill>`; skill instructions drive the MCP tools |
| Custom tools (`memory_*`, `review_comment`, `review_done`, guarded `edit`/`write`/`bash`) | One stdio MCP server declared in `mcp.json`, tools exposed under the plugin's `toolNamespace` |
| `pi.on("tool_call")` security gate (`security/gate.ts`) | `pre_tool` hooks in `ai.mistral.vibe/hooks.toml` (`strict = true`) + enforcement re-checked inside the MCP tools (defense in depth) |
| Bubblewrap sandbox (`security/sandbox.ts`, `allowlist.ts`) | Keep the logic, invoked by the MCP `bash` tool; if bwrap is missing the tool refuses to run |
| GodotPrompter skill download + routing (`skills/*`, classifier via llama-server) | MCP server keeps download/routing logic (classifier stays an external `llama-server` HTTP call — no pi `classify()` needed); shipped rules become plugin `skills/` or knowledge |
| Memory store under `~/.pi/agent/godot-helpers/<repo>/` | MCP server state under `PLUGIN_DATA/<repo>/` (config stays JSON, same schema where possible) |
| Review worker subprocesses (`--godot-helpers-worker` flag, pi child processes) | Vibe subagents (`ai.mistral.vibe/agents/*.toml`) per review unit, orchestrated by the MCP `review_run` tool |
| Viewer HTTP server + browser report (`viewer/*`, `ui/report.ts`) | Keep the server code inside the MCP server; `review_open` tool serves the page and opens the browser |
| `before_agent_start` system-prompt section (`prompts.ts`) | Plugin `ai.mistral.vibe/INSTRUCTIONS.md` + skill instructions (Vibe has no per-session system-prompt hook; document this limitation) |
| pi version check / `getAgentDir()` | Drop; use `PLUGIN_ROOT` / `PLUGIN_DATA` env injected by Vibe |

## 2. Proposed plugin layout

```
mistral-godot-helpers/            (plugin root, installed under .vibe/plugins/)
├── plugin.json                   # Agent Plugins 1.0 manifest + ai.mistral.vibe extension
│                                 #   (toolNamespace: e.g. "godotHelpers")
├── mcp.json                      # stdio MCP server: node server/index.js
├── server/                       # ported TS, compiled/bundled JS entry
│   ├── index.ts                  # MCP server: tools = memory_*, review_*, sandboxed bash, guarded edit, status
│   ├── core/                     # pi-free modules, ported nearly as-is:
│   │   ├── security/  (gate, allowlist, sandbox, guarded-tools)
│   │   ├── review/    (target, diff, units, checks, aggregate, report-md, record)
│   │   ├── skills/    (catalog, rules, router, source, classifier via llama-server HTTP)
│   │   └── memory/    (store, brief)
│   └── repo.ts, config.ts        # config now under PLUGIN_DATA
├── skills/                       # user-invocable entry points (thin SKILL.md wrappers)
│   ├── review/SKILL.md           # /godot:review <what>
│   ├── advise/SKILL.md           # /godot:advise [question]
│   ├── memory/SKILL.md           # /godot:memory …
│   ├── status/SKILL.md           # /godot:status
│   └── agents-md-migrate/SKILL.md
├── ai.mistral.vibe/
│   ├── hooks.toml                # pre_tool gate hooks (edit/write/bash/read in Godot repos)
│   ├── agents/review-worker.toml # subagent for per-unit reviews
│   └── knowledge/godot-review/   # review checklist / routing rules as knowledge
└── tests/                        # ported unit tests (pi-free modules), vitest
```

## 3. Phases

1. **Scaffold** — `plugin.json` (name `godot-helpers` or `mistral-godot-helpers`,
   `ai.mistral.vibe` extension with `toolNamespace`), empty `mcp.json`, `skills/` shells.
   Verify it loads with `/plugins` + `/reload`.
2. **Port pi-free core** — ✅ done. `security/*`, `review/{target,diff,units,checks,aggregate,report-md,record}`,
   `memory/{store,brief}.ts`, `skills/{catalog,rules,router,source}.ts`, `repo.ts`, `config.ts`, `prompts.ts`,
   `viewer/server.ts` now live in `server/core/` (22 modules), pi-free. Only two patches were needed:
   a local `BashOperations` interface in `security/sandbox.ts`, and `PLUGIN_ROOT`-based asset resolution in
   `viewer/server.ts`. Verified by `scripts/smoke-core.mts` (node >= 23.6 type stripping): all modules import
   and the gate/allowlist/config/target/router/memory/viewer entry points behave as in the source.
3. **MCP server** — ✅ done (14 tools). `server/index.ts` (stdio JSON-RPC, run via
   `node --experimental-strip-types`) + `server/context.ts` (the Vibe-side `Runtime` replacement:
   PLUGIN_DATA as data root, every tool takes the session `cwd`) + `server/tools/*`:
   `ping`, `status`, `bash` (allowlist + bwrap, refuses when the sandbox is unavailable),
   `memory_search/get/list/note_file/add_fact/forget/consolidate`, `review_prepare` (target → diff →
   sandboxed checks → rule routing → units → persists `review.json` + `units/units.json`),
   `review_list`, `review_open` (viewer server + browser), `advise_prepare` (brief + facts + skill
   catalog). Verified end-to-end by `scripts/test-server.mts` against a fixture Godot repo
   (`npm run test:server`, 30 checks incl. real sandboxed bash and a real `review_prepare`).
   Note: Vibe does not inject the session cwd into MCP env — tools take `cwd` explicitly, and the
   published tool names are qualified under the plugin's MCP group (visible in `/tools`).
   Still open from this phase: full `review_run` orchestration (subagents, doc pass) → phase 6.
4. **Commands → skills** — ✅ done. All five `skills/*/SKILL.md` now carry real instructions driving
   the MCP tools (`plugin_godotHelpers_godot-helpers.<name>`, every tool takes `cwd`):
   `review` (prepare → interpret-if-needed → per-unit review → open), `advise` (prepare → brief +
   facts + routed skills → advisor answer, read-only), `memory` (list/search/forget/consolidate with
   user confirmation before apply), `status`, `agents-md-migrate` (template at `templates/AGENTS.template.md`,
   diff + confirm before writing). Frontmatter re-validated; global install re-synced.
5. **Gate hooks** — ✅ done. `ai.mistral.vibe/hooks.toml` declares one `pre_tool` hook
   (`gate`, `strict = true`, fail-closed) running `hooks/gate.ts` on every tool call. The hook
   reads the Vibe hook payload on stdin (`cwd`, `tool_name`, `tool_input`), reuses
   `server/core/security/gate.ts` + `repo.ts` + `config.ts`, and: passes everything outside a
   Godot repo; confines `read_file` to repo + skill roots; denies `edit`/`write_file`/
   `search_replace` except small edits on `DESIGN.md`/`AGENTS.md` while a doc-pass marker
   (`PLUGIN_DATA/godot-helpers/<repoId>/docpass.json` with an expiry) is active; denies the
   built-in shell (`file_system.bash`, `process.start`) pointing at the sandboxed plugin `bash`
   MCP tool; allows the plugin's own MCP tools and safe built-ins (`skill.read`, `agents.*`,
   …); denies everything else (other plugins, web) unless in `extraAllowedTools`.
   Verified by `scripts/test-gate.mts` (`npm run test:gate`, 19 payload cases incl. doc-pass
   expiry). Real Vibe hook/tool names confirmed from the harness: `file_system.read_file|edit|
   write_file|bash`, `process.start`.
6. **Review workers → subagents + doc pass + finalize** — ✅ done.
   - `ai.mistral.vibe/agents/review-worker.toml`: `godot-helpers:review-worker` subagent
     (safety=safe, read-only tool set), instructions ported from `REVIEWER_ROLE`.
   - New MCP tools in `server/tools/review.ts`: `review_comment` (anchored via
     `core/review/anchor.ts` + `aggregate.fromRaw`, appended to `comments.jsonl`),
     `review_done` (`workers.jsonl`), `review_finalize` (merge worker + check comments, dedupe,
     mark already-raised from memory, write `review.json` + `review.md`, `recordRaised`),
     `docpass_start` / `docpass_finish` (write/clear the `docpass.json` marker the gate reads;
     snapshot docs; save the doc diff into the record — handles untracked new docs via
     `--no-index`).
   - Ported `core/review/worker-prompt.ts` and the pure parts of `docpass.ts` into `server/core`.
   - `skills/review/SKILL.md` now orchestrates the whole pipeline: prepare → spawn one
     review-worker per unit → doc pass (gate-allowed doc edits) → finalize → open.
   - Verified: `scripts/test-server.mts` now covers the full lifecycle (44 checks incl. the
     gate allowing a DESIGN.md edit only while the doc-pass marker is active). One real bug
     found by the tests: `git -c diff.external=` breaks on git 2.56 — `--no-ext-diff` used instead.
7. **Viewer & report** — keep `viewer/server.ts` + assets inside the MCP server; `review_open`
   starts it on localhost and opens the browser.
8. **Classifier + skills auto-update** — ✅ done.
   - `server/core/skills/classifier.ts` (pi-free port): `ClassifierHost` manages one llama-server
     process (GPU→CPU fallback, no-mmap, keep-alive) and `askYesNo()` calls `/v1/chat/completions`
     directly with logprobs (P(yes) from the first token's top_logprobs; word fallback 0.9/0.1) —
     replacing pi's `modelRegistry.classify()`/system-one API. `refineWithClassifier` and
     `rankSkillsForText` ported with the same selection rule (`applyProbabilities`).
   - New MCP tools (`server/tools/skills.ts`, 22 total): `skills_update` (GodotPrompter newest-tag
     install via the ported `SkillSource`, no-op when unchanged), `route_classify` (refine a prepared
     review's routing with the model, rewrite units; graceful fallback to rules when the model is
     missing), `advise_route` (rank skills for a design question). `review`/`advise` skills updated.
   - Verified in `test-server.mts` (50 checks): real install from a local tagged git source, no-op
     re-check, rule routing picking `godot-ui` for a `Control` file, and the classifier-unavailable
     fallback. Found+fixed a real bug: the host was handed the whole `Config` instead of
     `config.classifier`. Not verifiable here: the live llama-server path (no 3 GB model in this
     environment) — the HTTP/logprob parsing is exercised only by code review.
9. **Tests & docs** — port unit/integration tests for pi-free modules; e2e tests need a
   Vibe session harness (decide: manual checklist vs. scripted `/reload` session). Rewrite
   README for Vibe install (`cp -r . ~/.vibe/plugins/godot-helpers` or project scope).

## 4. Key decisions / open questions

- **Plugin name & scope**: project-local `.vibe/plugins/` (this repo) for development; user-global
  `~/.vibe/plugins/` for daily use.
- **Slash-command fidelity**: Vibe skills are invoked `/<plugin>:<skill>`, not bare `/review` —
  acceptable, or do we want bare names (not supported by the plugin format)?
- **Enforcement point**: hooks are the only interception mechanism; the MCP server re-validates
  every write/bash itself so a hook bypass can't escape the sandbox.
- **Config compatibility**: keep the same JSON schema under `PLUGIN_DATA/config.json` so existing
  user configs carry over; add a small migrator from `~/.pi/agent/godot-helpers/config.json`.
- **Skills source**: keep auto-download of GodotPrompter releases into `PLUGIN_DATA/skills/`
  (background, on first `status`/`review`), rules unchanged.

## 5. Risks

- Vibe has no `before_agent_start` equivalent → repository rules reach the model via skill
  instructions/knowledge instead of the system prompt; prompt-cache behavior differs.
- Subagents replace pi worker processes: concurrency control (1 local / 3 cloud) must be
  re-implemented in the MCP orchestrator.
- Hooks run per tool call with JSON on stdin; the gate logic must be ported to a small
  standalone script (no shared import with the MCP server unless via libraries.json).
