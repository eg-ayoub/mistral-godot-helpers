// Smoke test for the ported pi-free core (phase 2): imports every module and exercises
// the pure entry points. Run: node scripts/smoke-core.mts   (Node >= 23.6, type stripping)
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CORE = join(dirname(fileURLToPath(import.meta.url)), "..", "server", "core");
let failures = 0;
function check(label: string, cond: boolean, detail = ""): void {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
	if (!cond) failures++;
}

const mods = [
	"config.ts", "repo.ts", "prompts.ts",
	"memory/brief.ts", "memory/store.ts",
	"review/aggregate.ts", "review/anchor.ts", "review/checks.ts", "review/diff.ts",
	"review/record.ts", "review/report-md.ts", "review/target.ts", "review/types.ts", "review/units.ts",
	"security/allowlist.ts", "security/gate.ts", "security/sandbox.ts",
	"skills/catalog.ts", "skills/router.ts", "skills/rules.ts", "skills/source.ts",
	"viewer/server.ts",
];
for (const m of mods) {
	try {
		await import(join(CORE, m));
		check(`import ${m}`, true);
	} catch (e) {
		check(`import ${m}`, false, (e as Error).message);
	}
}

const { decideToolCall } = await import(join(CORE, "security/gate.ts"));
const gateCtx = {
	mode: "review-docs" as const, repoRoot: "/repo", docs: ["DESIGN.md", "AGENTS.md"],
	readRoots: [], docsEditableIn: ["review-docs" as const], maxDocEditChars: 6000,
	extraAllowedTools: [], ownTools: {},
};
check("gate allows edit on DESIGN.md in review-docs", decideToolCall("edit", { path: "/repo/DESIGN.md", edits: [{ oldText: "a", newText: "b" }] }, "/repo", gateCtx) === undefined);
check("gate blocks edit on code file", decideToolCall("edit", { path: "/repo/src/main.gd", edits: [] }, "/repo", gateCtx)?.block === true);
check("gate blocks read outside repo", decideToolCall("read", { path: "/etc/passwd" }, "/repo", gateCtx)?.block === true);
check("gate blocks unknown tool", decideToolCall("web_search", {}, "/repo", gateCtx)?.block === true);
check("gate blocks edit in advisor mode", decideToolCall("edit", { path: "/repo/DESIGN.md", edits: [] }, "/repo", { ...gateCtx, mode: "advisor" as const, docsEditableIn: ["review-docs" as const] })?.block === true);

const { checkCommand } = await import(join(CORE, "security/allowlist.ts"));
const al = { makeTargets: ["check-docs"], extraCommands: [] };
check("allowlist permits ls", checkCommand("ls -la", al).ok === true);
check("allowlist permits git status", checkCommand("git status", al).ok === true);
check("allowlist permits make check-docs", checkCommand("make check-docs", al).ok === true);
check("allowlist refuses git push", checkCommand("git push", al).ok === false);
check("allowlist refuses ; chains", checkCommand("ls; rm -rf /", al).ok === false);
check("allowlist refuses $(...)", checkCommand("echo $(id)", al).ok === false);
check("allowlist refuses redirection", checkCommand("ls > out.txt", al).ok === false);

const { loadConfig } = await import(join(CORE, "config.ts"));
const tmp = mkdtempSync(join(tmpdir(), "gh-smoke-"));
mkdirSync(join(tmp, "godot-helpers"), { recursive: true });
writeFileSync(join(tmp, "godot-helpers", "config.json"), JSON.stringify({ baseBranch: "main" }));
const cfg = loadConfig(tmp, "repo1");
check("config merges override", cfg.baseBranch === "main");
check("config keeps defaults", cfg.checks.length === 4 && cfg.docs.join(",") === "DESIGN.md,AGENTS.md");

const { parseTargetText } = await import(join(CORE, "review/target.ts"));
check("target: staged", parseTargetText("staged", "develop")?.target?.kind === "staged");
check("target: unstaged", parseTargetText("unstaged", "develop")?.target?.kind === "unstaged");
check("target: last N", parseTargetText("the last 3 commits", "develop")?.target?.kind === "lastN");
check("target: branch against base", parseTargetText("this branch against develop", "develop")?.target?.kind === "range");

const { routeByRules } = await import(join(CORE, "skills/router.ts"));
const { SkillCatalog } = await import(join(CORE, "skills/catalog.ts"));
const emptyCatalog = SkillCatalog.load([join(tmp, "no-such-skills-dir")]);
const fileDiff = (path: string, extra: Record<string, unknown> = {}) =>
	({ path, status: "M", binary: false, lang: "gdscript", hunks: [], added: 1, removed: 0, ...extra }) as never;
const r1 = routeByRules([fileDiff("shaders/x.gdshader")], emptyCatalog, { alwaysOn: ["godot-code-review"] });
const r2 = routeByRules([fileDiff("ui/menu.gd", { lang: "gdscript" })], emptyCatalog, { alwaysOn: ["godot-code-review"] });
check("rules route returns one decision per file", r1.length === 1 && r2.length === 1);

const { MemoryStore } = await import(join(CORE, "memory/store.ts"));
const ms = new MemoryStore(join(tmp, "mem"));
const addRes = ms.addFact(
	{ text: "uses an action broadcaster for interactions", category: "convention" },
	{ kind: "user", at: new Date().toISOString() },
	{ maxFacts: 300, maxFactChars: 400 },
);
check("memory add fact", addRes.outcome === "added");
check("memory stats", ms.stats().facts === 1);

const { ViewerServer } = await import(join(CORE, "viewer/server.ts"));
const vs = new ViewerServer(join(tmp, "reviews"));
await vs.start();
const page = await new Promise<string>((resolve, reject) => {
	get(vs.url(), (res) => {
		let data = "";
		res.on("data", (c) => (data += c));
		res.on("end", () => resolve(`status=${res.statusCode} dataBlock=${data.includes("review-data")}`));
	}).on("error", reject);
});
check("viewer serves page with embedded data", page.includes("status=200") && page.includes("dataBlock=true"), page);
await vs.stop();

console.log(failures === 0 ? "ALL SMOKE TESTS PASSED" : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
