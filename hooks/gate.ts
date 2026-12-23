#!/usr/bin/env node
// godot-helpers pre_tool gate. Vibe runs this hook before every tool call with a JSON payload on
// stdin: { cwd, tool_name, tool_input, ... }. Exit 0 with empty stdout = allow; exit 0 with a JSON
// object { decision: "deny", reason } on stdout = deny (reason becomes the tool error the model
// sees). Declared strict in hooks.toml, so a crash also denies (fail closed).
//
// Policy (mirrors the pi extension's tool_call gate, core/security/gate.ts): outside a Godot
// repository everything passes. Inside one: reads stay within the repository + skill roots;
// edit/write only ever touch DESIGN.md/AGENTS.md at the root and only while a review's doc pass
// is active (marker file in PLUGIN_DATA, written by the review orchestrator); the built-in shell
// (file_system.bash / process.start) is denied — the model uses the plugin's sandboxed bash MCP
// tool instead; the plugin's own MCP tools are allowed (they enforce their own rules); everything
// else (other plugins' tools, web access) is denied unless listed in extraAllowedTools.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dataDir, loadConfig, repoDataDir, DEFAULT_CONFIG, type Config } from "../server/core/config.ts";
import { detectRepo, git, isGodotRepo } from "../server/core/repo.ts";
import { decideToolCall, type GateContext, type Mode } from "../server/core/security/gate.ts";

/** The plugin's own MCP tools, allowed whenever the plugin is active (short names). */
const OWN_TOOLS = new Set([
	"ping",
	"status",
	"bash",
	"memory_search",
	"memory_get",
	"memory_list",
	"memory_note_file",
	"memory_add_fact",
	"memory_forget",
	"memory_consolidate",
	"review_prepare",
	"review_list",
	"review_open",
	"review_comment",
	"review_done",
	"review_finalize",
	"docpass_start",
	"docpass_finish",
	"advise_prepare",
	"skills_update",
	"route_classify",
	"advise_route",
]);

/** Built-in Vibe tools that are never dangerous by themselves (full names). */
const SAFE_BUILTINS = /^(skill\.read|self\.|agents\.|subagent\.|file_system\.read_file)/;

/** Safe provided/client tools, matched on the short name (after the last dot). Never network egress. */
const SAFE_SHORT = new Set([
	"ask_user_question",
	"todo",
	"skill",
	"wait",
	"sleep",
	"get_goal",
	"create_goal",
	"update_goal",
	"compact_context",
	"attach_pull_request",
	"detach_pull_request",
	"cron",
	"unified_harness_scratchpad",
]);

/** The path argument of a built-in file tool: Vibe's edit/read tools send `file_path` or `path`
 * depending on the tool, older shapes send `path`. */
function pathOf(input: Record<string, unknown>): unknown {
	return typeof input.path === "string" ? input.path : input.file_path;
}

/** Map a built-in tool to the gate's tool name and normalized input. */
export function mapBuiltin(toolName: string, input: Record<string, unknown>): { gate: string; input: Record<string, unknown> } | undefined {
	switch (toolName) {
		case "file_system.read_file":
		case "read_file":
			return { gate: "read", input: { path: pathOf(input) } };
		case "file_system.edit":
		case "edit":
		case "file_system.search_replace":
		case "search_replace": {
			// Vibe's edit tool sends file_path + old_string/new_string; the older search_replace
			// shape sends path + edits[].
			const edits = Array.isArray(input.edits)
				? input.edits
				: [{ oldText: input.old_string, newText: input.new_string }];
			return { gate: "edit", input: { path: pathOf(input), edits } };
		}
		case "file_system.write_file":
		case "write_file":
			return { gate: "write", input: { path: pathOf(input), content: input.content } };
		case "file_system.bash":
		case "bash":
		case "process.start":
		case "process_start":
			return { gate: "builtin-shell", input };
		default:
			return undefined;
	}
}

function agentDir(): string {
	return process.env.PLUGIN_DATA ?? process.env.GODOT_HELPERS_DATA ?? join(homedir(), ".vibe", "godot-helpers-data");
}

/** True while a review's documentation pass is active for this repository (marker in PLUGIN_DATA). */
function docPassActive(repoDir: string): boolean {
	try {
		const marker = join(repoDir, "docpass.json");
		if (!existsSync(marker)) return false;
		const m = JSON.parse(readFileSync(marker, "utf8")) as { until?: string };
		return !!m.until && Date.parse(m.until) > Date.now();
	} catch {
		return false;
	}
}

function readStdin(): Promise<string> {
	return new Promise((resolve) => {
		let s = "";
		process.stdin.on("data", (d) => (s += d));
		process.stdin.on("end", () => resolve(s));
	});
}

/**
 * Guardrail for allowlisted web tools: the model writes the query, so block anything that looks
 * like repository content (a tracked path, a res:// URI, a fenced code block). Heuristic, not a
 * proof — the real protection is keeping web tools out of extraAllowedTools unless needed.
 */
async function suspiciousWebInput(text: string, repoRoot: string): Promise<string | undefined> {
	if (!text) return undefined;
	if (/```/.test(text)) return "a fenced code block";
	if (/res:\/\//.test(text)) return "a Godot res:// path";
	try {
		const files = await git(["ls-files"], repoRoot);
		if (files.code === 0) {
			for (const f of files.stdout.split("\n")) {
				if (f.length > 3 && text.includes(f)) return `the repo path ${f}`;
			}
		}
	} catch {
		// no git: fall through to the generic checks
	}
	return undefined;
}

function allow(): never {
	process.exit(0); // empty stdout = passthrough
}

function deny(reason: string): never {
	process.stdout.write(JSON.stringify({ decision: "deny", reason }) + "\n");
	process.exit(0);
}

async function main(): Promise<void> {
	const payload = JSON.parse(await readStdin());
	const cwd: string = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : process.cwd();
	const toolName: string = typeof payload.tool_name === "string" ? payload.tool_name : "";
	const input = (payload.tool_input ?? {}) as Record<string, unknown>;

	const repo = await detectRepo(cwd);
	if (!repo || !isGodotRepo(repo)) allow();

	let config: Config = DEFAULT_CONFIG;
	try {
		config = loadConfig(agentDir(), repo.id);
	} catch {
		// a broken config must not loosen the gate: defaults are the strict ones
	}
	const repoDir = repoDataDir(agentDir(), repo.id);
	const mode: Mode = docPassActive(repoDir) ? "review-docs" : "advisor";
	const readRoots = [config.skills.path ?? join(dataDir(agentDir()), "skills"), ...config.skills.extraPaths, ...config.readRoots].filter((r) => existsSync(r));
	const ctx: GateContext = {
		mode,
		repoRoot: repo.toplevel,
		docs: config.docs,
		readRoots,
		docsEditableIn: ["review-docs"],
		maxDocEditChars: config.maxDocEditChars,
		extraAllowedTools: config.extraAllowedTools,
		ownTools: {},
	};

	const builtin = mapBuiltin(toolName, input);
	if (builtin) {
		if (builtin.gate === "builtin-shell") {
			deny(
				"The built-in shell is disabled in this Godot repository (it would run unsandboxed). Use the plugin's sandboxed bash tool instead: plugin_godotHelpers_godot-helpers.bash — it enforces the command allowlist and runs in a throwaway bubblewrap sandbox.",
			);
		}
		const decision = decideToolCall(builtin.gate, builtin.input, cwd, ctx);
		if (decision?.block) deny(decision.reason);
		allow();
	}

	// MCP / connector tools: the plugin's own are allowed by short name; others need allowlisting.
	const short = toolName.includes(".") ? toolName.slice(toolName.lastIndexOf(".") + 1) : toolName;
	if (SAFE_BUILTINS.test(toolName) || SAFE_SHORT.has(short)) allow();
	if (OWN_TOOLS.has(short)) allow();
	if (config.extraAllowedTools.includes(short) || config.extraAllowedTools.includes(toolName)) {
		// web tools may be allowlisted for public docs, but never with repo content in the query/URL
		if (short === "web_search" || short === "web_fetch") {
			const webText = [input.query, input.url, Array.isArray(input.urls) ? input.urls.join(" ") : ""].filter((v) => typeof v === "string").join(" ");
			const why = await suspiciousWebInput(String(webText), repo.toplevel);
			if (why) deny(`web tools are allowlisted, but this input contains repository content (${why}); keep searches to public documentation and never paste repo code or paths`);
		}
		allow();
	}
	deny(`The tool ${toolName} is not allowed in this Godot repository. Use read_file, the sandboxed plugin bash tool, and the godot-helpers MCP tools.`);
}

// Run only when executed as the hook (not when imported by tests). Compare realpaths so a
// relative argv[1] still matches — a mismatch here would silently fail open.
const isMain = (() => {
	try {
		return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
})();
if (isMain) {
	main().catch((e) => {
		// fail closed under strict = true
		process.stderr.write(`gate error: ${(e as Error).message}\n`);
		process.stdout.write(JSON.stringify({ decision: "deny", reason: `godot-helpers gate failed closed: ${(e as Error).message}` }) + "\n");
		process.exit(0);
	});
}
