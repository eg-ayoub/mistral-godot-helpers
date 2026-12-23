// End-to-end test of the MCP server against a fixture Godot repository.
// Spawns server/index.ts as a stdio child, speaks JSON-RPC, and exercises the tools.
// Run: node --experimental-strip-types scripts/test-server.mts   (needs git; bwrap optional)
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const NODE = process.execPath;
process.env.GODOT_HELPERS_STABLE_DIR = mkdtempSync(join(tmpdir(), "gh-stable-")); // isolate from the real user config

let failures = 0;
function check(label: string, cond: boolean, detail = ""): void {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail.slice(0, 300)}` : ""}`);
	if (!cond) failures++;
}

// ---- fixture: a tiny Godot git repo with an unstaged change ----
const repo = mkdtempSync(join(tmpdir(), "gh-repo-"));
const data = mkdtempSync(join(tmpdir(), "gh-data-"));
const git = (args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
git(["init", "-b", "main"]);
git(["config", "user.email", "t@t"]);
git(["config", "user.name", "t"]);
writeFileSync(join(repo, "project.godot"), '[gd_resource type="ProjectSettings"]\nconfig_version=5\n\n[application]\nconfig/name="Fixture"\n');
writeFileSync(join(repo, "DESIGN.md"), "# design\n");
mkdirSync(join(repo, "src"));
writeFileSync(
	join(repo, "src", "main.gd"),
	'extends Node2D\nclass_name Main\n\nsignal health_changed\n\nfunc _ready() -> void:\n\tpass\n',
);
git(["add", "."]);
git(["commit", "-m", "init"]);
// unstaged change
writeFileSync(
	join(repo, "src", "main.gd"),
	'extends Node2D\nclass_name Main\n\nsignal health_changed\n\nfunc _ready() -> void:\n\tprint("hi")\n',
);

// ---- spawn the server ----
const child = spawn(NODE, ["--experimental-strip-types", join(ROOT, "server", "index.ts")], {
	env: { ...process.env, PLUGIN_ROOT: ROOT, PLUGIN_DATA: data },
	stdio: ["pipe", "pipe", "pipe"],
});
child.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));

let nextId = 1;
const pending = new Map<number, (v: unknown) => void>();
let buf = "";
child.stdout.on("data", (d) => {
	buf += d.toString("utf8");
	let idx;
	while ((idx = buf.indexOf("\n")) >= 0) {
		const line = buf.slice(0, idx).trim();
		buf = buf.slice(idx + 1);
		if (!line) continue;
		const msg = JSON.parse(line);
		if (msg.id !== undefined && pending.has(msg.id)) {
			pending.get(msg.id)!(msg);
			pending.delete(msg.id);
		}
	}
});
function call(method: string, params?: Record<string, unknown>): Promise<any> {
	const id = nextId++;
	return new Promise((resolve) => {
		pending.set(id, resolve);
		child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
	});
}
function notify(method: string): void {
	child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
}
function tool(name: string, args: Record<string, unknown>): Promise<any> {
	return call("tools/call", { name, arguments: args }).then((m) => m.result);
}
const textOf = (r: any) => r.content?.map((c: any) => c.text).join("\n") ?? "";

await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
notify("notifications/initialized");

// ---- tools/list ----
const list = await call("tools/list");
const names = list.result.tools.map((t: any) => t.name);
console.log("tools:", names.join(", "));
for (const expected of ["ping", "status", "bash", "memory_search", "memory_add_fact", "review_prepare", "review_list", "review_open", "advise_prepare"]) {
	check(`tool listed: ${expected}`, names.includes(expected));
}

// ---- ping / status ----
const pong = await tool("ping", {});
check("ping", textOf(pong).startsWith("pong"), textOf(pong));
const st = await tool("status", { cwd: repo });
const stJson = JSON.parse(textOf(st));
check("status active", stJson.active === true);
check("status sees godot project", stJson.lines.some((l: string) => l.includes("godot project: .: guarded")), stJson.lines.join(" | ").slice(0, 200));
check("status sandbox", stJson.lines.some((l: string) => l.startsWith("sandbox:")), stJson.lines.find((l: string) => l.startsWith("sandbox:")));

// ---- memory ----
const add = await tool("memory_add_fact", { cwd: repo, text: "interactions go through the action broadcaster", category: "convention" });
check("memory_add_fact", /Remembered as/.test(textOf(add)), textOf(add));
const search = await tool("memory_search", { cwd: repo, query: "action broadcaster" });
check("memory_search finds fact", textOf(search).includes("action broadcaster"), textOf(search).slice(0, 120));
const note = await tool("memory_note_file", { cwd: repo, path: "src/main.gd", summary: "Main scene script.", pitfalls: ["shared state"] });
check("memory_note_file", /Noted src\/main\.gd/.test(textOf(note)), textOf(note));
const get = await tool("memory_get", { cwd: repo, paths: ["src/main.gd"] });
check("memory_get returns note", textOf(get).includes("Main scene script."), textOf(get).slice(0, 120));
const listMem = await tool("memory_list", { cwd: repo, kind: "stats" });
check("memory_list stats", JSON.parse(textOf(listMem)).facts >= 1);

// ---- bash (sandboxed; bwrap present in this environment) ----
const bash = await tool("bash", { cwd: repo, command: "git status --porcelain" });
const bashJson = JSON.parse(textOf(bash));
check("bash git status", bashJson.exitCode === 0 && bashJson.output.includes("main.gd"), textOf(bash).slice(0, 200));
const bashDenied = await tool("bash", { cwd: repo, command: "git push origin main" });
check("bash refuses git push", bashDenied.isError === true && /refused/i.test(textOf(bashDenied)), textOf(bashDenied).slice(0, 120));
const bashSandbox = await tool("bash", { cwd: repo, command: "ls src" });
check("bash runs sandboxed", JSON.parse(textOf(bashSandbox)).exitCode === 0 && textOf(bashSandbox).includes("main.gd"), textOf(bashSandbox).slice(0, 200));
const bashRedir = await tool("bash", { cwd: repo, command: "echo x > out.txt" });
check("bash refuses redirection", bashRedir.isError === true && /refused/i.test(textOf(bashRedir)), textOf(bashRedir).slice(0, 120));

// ---- review_prepare ----
const prep = await tool("review_prepare", { cwd: repo, text: "unstaged" });
const prepJson = JSON.parse(textOf(prep));
check("review_prepare parses unstaged", typeof prepJson.reviewId === "string", textOf(prep).slice(0, 300));
check("review_prepare found the changed file", prepJson.files?.some((f: any) => f.path === "src/main.gd" && f.added >= 1), JSON.stringify(prepJson.files));
check("review_prepare ran checks or skipped gracefully", Array.isArray(prepJson.checks), prepJson.checksNote ?? "");
check("review_prepare built units", Array.isArray(prepJson.units) && prepJson.units.length >= 1, JSON.stringify(prepJson.units));
check("review.json persisted", existsSync(join(prepJson.dir, "review.json")));
check("units.json persisted", existsSync(join(prepJson.dir, "units", "units.json")));
const rec = JSON.parse(readFileSync(join(prepJson.dir, "review.json"), "utf8"));
check("record has diff content", rec.files?.[0]?.hunks?.length >= 1);

const prepBad = await tool("review_prepare", { cwd: repo, text: "the frobnicate matrix" });
check("review_prepare asks for interpretation on unknown words", JSON.parse(textOf(prepBad)).needsInterpretation === true, textOf(prepBad).slice(0, 120));

const rlist = await tool("review_list", { cwd: repo });
check("review_list shows the review", JSON.parse(textOf(rlist)).some((r: any) => r.id === prepJson.reviewId));

// ---- worker intake: comment + done ----
const unitId = prepJson.units[0].id;
const cmt = await tool("review_comment", { cwd: repo, reviewId: prepJson.reviewId, unitId, file: "src/main.gd", line: 6, severity: "minor", discipline: "general", title: "debug print left in", body: "print(\"hi\") in _ready is a leftover; cite src/main.gd:6", suggestion: "remove it" });
const cmtJson = JSON.parse(textOf(cmt));
check("review_comment anchors to the diff", cmtJson.file === "src/main.gd" && typeof cmtJson.fingerprint === "string", textOf(cmt).slice(0, 200));
const done = await tool("review_done", { cwd: repo, reviewId: prepJson.reviewId, unitId, summary: "One leftover debug print; otherwise fine." });
check("review_done", JSON.parse(textOf(done)).done === unitId);

// ---- doc pass: marker drives the gate, finish saves the diff ----
const dpStart = await tool("docpass_start", { cwd: repo, reviewId: prepJson.reviewId });
const dpJson = JSON.parse(textOf(dpStart));
check("docpass_start activates marker", dpJson.active === true && typeof dpJson.message === "string");
// the gate hook must now allow an edit on DESIGN.md — run it directly
const gateProc = spawn(NODE, ["--experimental-strip-types", join(ROOT, "hooks", "gate.ts")], { env: { ...process.env, PLUGIN_ROOT: ROOT, PLUGIN_DATA: data }, stdio: ["pipe", "pipe", "pipe"] });
const gateOut = await new Promise<string>((resolve) => {
	let o = "";
	gateProc.stdout.on("data", (d) => (o += d));
	gateProc.on("close", () => resolve(o));
	gateProc.stdin.write(JSON.stringify({ cwd: repo, tool_name: "file_system.edit", tool_input: { path: "DESIGN.md", edits: [{ oldText: "# design", newText: "# design v2" }] } }));
	gateProc.stdin.end();
});
check("gate allows DESIGN.md edit during doc pass", !gateOut.includes('"deny"'), gateOut.slice(0, 120));
writeFileSync(join(repo, "DESIGN.md"), "# design v2\n");
const dpFin = await tool("docpass_finish", { cwd: repo, reviewId: prepJson.reviewId });
const dpFinJson = JSON.parse(textOf(dpFin));
check("docpass_finish clears marker and saves patch", dpFinJson.cleared === true && dpFinJson.patches.some((p: any) => p.file === "DESIGN.md"), JSON.stringify(dpFinJson.patches));

// ---- finalize ----
const fin = await tool("review_finalize", { cwd: repo, reviewId: prepJson.reviewId });
const finJson = JSON.parse(textOf(fin));
check("review_finalize reports findings", finJson.findings >= 1 && finJson.bySeverity.minor >= 1, textOf(fin).slice(0, 200));
check("review.md written", existsSync(join(prepJson.dir, "review.md")));
const finRec = JSON.parse(readFileSync(join(prepJson.dir, "review.json"), "utf8"));
check("record updated to complete with comments+docpass", finRec.status === "complete" && finRec.comments.length >= 1 && finRec.docPass?.patches?.length >= 1);
check("raised item recorded in memory", JSON.parse(textOf(await tool("memory_list", { cwd: repo, kind: "raised" }))).length >= 1);

// ---- advise_prepare ----
const adv = await tool("advise_prepare", { cwd: repo, question: "how should I structure signals?" });
const advJson = JSON.parse(textOf(adv));
check("advise_prepare brief mentions project", typeof advJson.brief === "string" && advJson.brief.includes("Fixture"), (advJson.brief ?? "").slice(0, 120));
check("advise_prepare facts", advJson.facts.includes("action broadcaster"), (advJson.facts ?? "").slice(0, 120));

// ---- skills update from a local GodotPrompter-like source ----
const skillsSrc = mkdtempSync(join(tmpdir(), "gh-skills-src-"));
const sgit = (args: string[]) => execFileSync("git", args, { cwd: skillsSrc, encoding: "utf8" });
sgit(["init", "-b", "master"]);
sgit(["config", "user.email", "t@t"]);
sgit(["config", "user.name", "t"]);
mkdirSync(join(skillsSrc, "skills", "godot-ui"), { recursive: true });
writeFileSync(join(skillsSrc, "skills", "godot-ui", "SKILL.md"), "---\nname: godot-ui\ndescription: Use when building Control-based UI in Godot 4.\n---\n# UI\nUse containers.\n");
mkdirSync(join(skillsSrc, "skills", "gdscript-advanced"), { recursive: true });
writeFileSync(join(skillsSrc, "skills", "gdscript-advanced", "SKILL.md"), "---\nname: gdscript-advanced\ndescription: Use when using await, signals or advanced GDScript.\n---\n# Advanced\nPrefer signals.\n");
sgit(["add", "."]);
sgit(["commit", "-m", "skills"]);
sgit(["tag", "v0.1.0"]);
mkdirSync(join(data, "godot-helpers"), { recursive: true });
writeFileSync(
	join(data, "godot-helpers", "config.json"),
	JSON.stringify({ skills: { source: { repo: skillsSrc, autoUpdate: true, timeoutSeconds: 30 } }, classifier: { enabled: true, modelPath: "/nonexistent-model.gguf" } }),
);
const upd = await tool("skills_update", { cwd: repo });
const updJson = JSON.parse(textOf(upd));
check("skills_update installs the tagged release", updJson.status === "updated" && updJson.installed?.tag === "v0.1.0", textOf(upd).slice(0, 200));
check("skills_update catalog sees the skills", updJson.catalogSize === 2, `catalogSize=${updJson.catalogSize}`);
const upd2 = await tool("skills_update", { cwd: repo });
check("skills_update is a no-op when unchanged", JSON.parse(textOf(upd2)).status === "unchanged");

// routing by rules now sees the downloaded skills: a Control change should pick godot-ui
writeFileSync(join(repo, "src", "menu.gd"), "extends Control\n\nfunc _ready() -> void:\n\tawait get_tree().process_frame\n");
const prep2 = await tool("review_prepare", { cwd: repo, text: "unstaged" });
const prep2Json = JSON.parse(textOf(prep2));
const menuRoute = prep2Json.routing?.find((r: any) => r.file === "src/menu.gd");
check("rules route Control file to godot-ui", menuRoute?.selected?.some((s: string) => s.includes("godot-ui")), JSON.stringify(menuRoute?.selected));

// classifier unavailable (modelPath missing) -> graceful error, rule routing stands
const rc = await tool("route_classify", { cwd: repo, reviewId: prep2Json.reviewId });
check("route_classify fails gracefully without a model", rc.isError === true && /classifier is unavailable/.test(textOf(rc)), textOf(rc).slice(0, 140));
const rcRec = JSON.parse(readFileSync(join(prep2Json.dir, "review.json"), "utf8"));
check("rule routing kept after classifier failure", rcRec.routing.decisions.some((d: any) => d.file === "src/menu.gd"));

// ---- outside a Godot repo: tools must refuse ----
const notRepo = mkdtempSync(join(tmpdir(), "gh-norepo-"));
const st2 = await tool("status", { cwd: notRepo });
check("status inactive outside git repo", JSON.parse(textOf(st2)).active === false);
const bash2 = await tool("bash", { cwd: notRepo, command: "ls" });
check("bash refuses outside a Godot repo", bash2.isError === true, textOf(bash2).slice(0, 120));

child.kill();
console.log(failures === 0 ? "ALL SERVER TESTS PASSED" : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
