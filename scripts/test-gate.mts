// End-to-end test of the pre_tool gate hook (hooks/gate.ts): pipes hook payloads on stdin,
// exactly as Vibe would, and checks allow/deny decisions. Run: node --experimental-strip-types scripts/test-gate.mts
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const NODE = process.execPath;
// keep the real user-level stable config (~/.vibe/godot-helpers) out of the tests
process.env.GODOT_HELPERS_STABLE_DIR = mkdtempSync(join(tmpdir(), "gh-stable-"));
const { repoIdFor } = await import(join(ROOT, "server", "core", "repo.ts"));

let failures = 0;
function check(label: string, cond: boolean, detail = ""): void {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail.slice(0, 160)}` : ""}`);
	if (!cond) failures++;
}

// fixture: Godot repo + a non-repo dir + plugin data dir
const repo = mkdtempSync(join(tmpdir(), "gh-gate-repo-"));
const data = mkdtempSync(join(tmpdir(), "gh-gate-data-"));
const plain = mkdtempSync(join(tmpdir(), "gh-gate-plain-"));
const git = (args: string[], cwd = repo) => execFileSync("git", args, { cwd, encoding: "utf8" });
git(["init", "-b", "main"]);
git(["config", "user.email", "t@t"]);
git(["config", "user.name", "t"]);
writeFileSync(join(repo, "project.godot"), "[gd_resource]\n");
mkdirSync(join(repo, "src"));
writeFileSync(join(repo, "src", "main.gd"), "extends Node\n");
writeFileSync(join(repo, "DESIGN.md"), "# design\n");
git(["add", "."]);
git(["commit", "-m", "init"]);
const repoId = repoIdFor(repo);
const repoDataDir = join(data, "godot-helpers", repoId);
mkdirSync(repoDataDir, { recursive: true });

function runGate(payload: Record<string, unknown>): Promise<{ code: number; out: string; err: string }> {
	return new Promise((resolve) => {
		const child = spawn(NODE, ["--experimental-strip-types", join(ROOT, "hooks", "gate.ts")], {
			env: { ...process.env, PLUGIN_ROOT: ROOT, PLUGIN_DATA: data },
			stdio: ["pipe", "pipe", "pipe"],
		});
		let out = "";
		let err = "";
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (err += d));
		child.on("close", (code) => resolve({ code: code ?? -1, out, err }));
		child.stdin.write(JSON.stringify(payload));
		child.stdin.end();
	});
}

async function expect(label: string, payload: Record<string, unknown>, shouldDeny: boolean, reasonIncludes?: string): Promise<void> {
	const r = await runGate(payload);
	let decision: string | undefined;
	let reason = "";
	try {
		const j = JSON.parse(r.out.trim());
		decision = j.decision;
		reason = j.reason ?? "";
	} catch {
		decision = r.out.trim() ? "nonjson" : "allow";
	}
	const denied = decision === "deny";
	check(label, denied === shouldDeny && (reasonIncludes === undefined || reason.includes(reasonIncludes)), `decision=${decision} reason=${reason.slice(0, 100)}`);
}

const inRepo = { cwd: repo };
await expect("outside repo: read anything allowed", { cwd: plain, tool_name: "file_system.read_file", tool_input: { path: "/etc/passwd" } }, false);
await expect("in repo: read inside allowed", { ...inRepo, tool_name: "file_system.read_file", tool_input: { path: "src/main.gd" } }, false);
await expect("in repo: read /etc/passwd denied", { ...inRepo, tool_name: "file_system.read_file", tool_input: { path: "/etc/passwd" } }, true, "outside the repository");
await expect("in repo: edit code denied", { ...inRepo, tool_name: "file_system.edit", tool_input: { path: "src/main.gd", edits: [{ oldText: "a", newText: "b" }] } }, true, "not allowed");
await expect("in repo: edit DESIGN.md denied without doc pass", { ...inRepo, tool_name: "file_system.edit", tool_input: { path: "DESIGN.md", edits: [{ oldText: "a", newText: "b" }] } }, true, "not allowed");
await expect("in repo: built-in bash denied", { ...inRepo, tool_name: "file_system.bash", tool_input: { command: "ls" } }, true, "sandboxed bash");
await expect("in repo: process.start denied", { ...inRepo, tool_name: "process.start", tool_input: { command: "ls" } }, true, "sandboxed bash");
await expect("in repo: own MCP bash allowed", { ...inRepo, tool_name: "mcp_plugin_abc123_godot-helpers.bash", tool_input: { cwd: repo, command: "git status" } }, false);
await expect("in repo: own memory tool allowed", { ...inRepo, tool_name: "plugin_godotHelpers_godot-helpers.memory_search", tool_input: { cwd: repo, query: "x" } }, false);
await expect("in repo: web_search denied", { ...inRepo, tool_name: "web_search", tool_input: { query: "x" } }, true, "not allowed");
await expect("in repo: skill.read allowed", { ...inRepo, tool_name: "skill.read", tool_input: { name: "godot-helpers:review" } }, false);
await expect("in repo: todo allowed", { ...inRepo, tool_name: "todo", tool_input: {} }, false);
await expect("in repo: ask_user_question allowed", { ...inRepo, tool_name: "ask_user_question", tool_input: { questions: [] } }, false);
await expect("in repo: namespaced client.ask_user_question allowed", { ...inRepo, tool_name: "client.ask_user_question", tool_input: { questions: [] } }, false);
await expect("in repo: agents.spawn allowed (review workers)", { ...inRepo, tool_name: "agents.spawn", tool_input: {} }, false);
await expect("in repo: web_search still denied (egress; allowlist via extraAllowedTools)", { ...inRepo, tool_name: "web_search", tool_input: { query: "x" } }, true, "not allowed");

// doc pass active: DESIGN.md / AGENTS.md editable, nothing else
writeFileSync(join(repoDataDir, "docpass.json"), JSON.stringify({ until: new Date(Date.now() + 60_000).toISOString() }));
await expect("doc pass: edit DESIGN.md allowed", { ...inRepo, tool_name: "file_system.edit", tool_input: { path: "DESIGN.md", edits: [{ oldText: "# design", newText: "# design v2" }] } }, false);
await expect("doc pass: edit AGENTS.md allowed (new file)", { ...inRepo, tool_name: "file_system.edit", tool_input: { path: "AGENTS.md", edits: [{ oldText: "", newText: "# rules" }] } }, false);
await expect("doc pass: edit code still denied", { ...inRepo, tool_name: "file_system.edit", tool_input: { path: "src/main.gd", edits: [{ oldText: "a", newText: "b" }] } }, true, "Only DESIGN.md");
await expect("doc pass: write_file existing DESIGN.md denied (must use edit)", { ...inRepo, tool_name: "file_system.write_file", tool_input: { path: "DESIGN.md", content: "rewrite" } }, true, "edit");
await expect("doc pass: oversized edit denied", { ...inRepo, tool_name: "file_system.edit", tool_input: { path: "DESIGN.md", edits: [{ oldText: "x".repeat(7000), newText: "y" }] } }, true, "limit");
await expect("doc pass: built-in bash still denied", { ...inRepo, tool_name: "file_system.bash", tool_input: { command: "ls" } }, true, "sandboxed bash");

// doc pass expired: back to denied
writeFileSync(join(repoDataDir, "docpass.json"), JSON.stringify({ until: new Date(Date.now() - 1000).toISOString() }));
await expect("doc pass expired: edit DESIGN.md denied again", { ...inRepo, tool_name: "file_system.edit", tool_input: { path: "DESIGN.md", edits: [{ oldText: "a", newText: "b" }] } }, true, "not allowed");

// web_search allowlisted: public-doc queries pass, repo content is blocked
mkdirSync(join(data, "godot-helpers"), { recursive: true });
writeFileSync(join(data, "godot-helpers", "config.json"), JSON.stringify({ extraAllowedTools: ["web_search", "web_fetch"] }));
await expect("web_search allowlisted: docs query allowed", { ...inRepo, tool_name: "web_search", tool_input: { query: "godot 4.7 signal docs site:docs.godotengine.org" } }, false);
await expect("web_search allowlisted: res:// path blocked", { ...inRepo, tool_name: "web_search", tool_input: { query: "how to load res://src/main.gd in godot" } }, true, "repository content");
await expect("web_search allowlisted: repo path blocked", { ...inRepo, tool_name: "web_search", tool_input: { query: "what does src/main.gd do" } }, true, "repository content");
await expect("web_search allowlisted: code fence blocked", { ...inRepo, tool_name: "web_search", tool_input: { query: "why is this wrong: ```func _ready(): pass```" } }, true, "repository content");
await expect("web_fetch allowlisted: doc URL allowed", { ...inRepo, tool_name: "web_fetch", tool_input: { url: "https://docs.godotengine.org/en/stable/" } }, false);

// the stable user layer (~/.vibe/godot-helpers/config.json) applies without any PLUGIN_DATA config
writeFileSync(join(process.env.GODOT_HELPERS_STABLE_DIR!, "config.json"), JSON.stringify({ extraAllowedTools: ["web_search"] }));
await expect("stable config layer enables web_search", { ...inRepo, tool_name: "web_search", tool_input: { query: "godot docs" } }, false);
await expect("stable config layer still guards repo content", { ...inRepo, tool_name: "web_search", tool_input: { query: "explain res://src/main.gd" } }, true, "repository content");

console.log(failures === 0 ? "ALL GATE TESTS PASSED" : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
