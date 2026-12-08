// Live classifier test: runs the real Kev-4B decision model from pi's cache through
// ClassifierHost (llama-server on CPU) and checks yes/no probabilities + routing refinement.
// Run: node --experimental-strip-types scripts/test-classifier.mts
import { ClassifierHost, refineWithClassifier } from "../server/core/skills/classifier.ts";
import { DEFAULT_CONFIG } from "../server/core/config.ts";
import { SkillCatalog } from "../server/core/skills/catalog.ts";
import { routeByRules } from "../server/core/skills/router.ts";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The decision model: PGH_CLASSIFIER_MODEL, else the blob in pi's cache (llama.cpp HF layout).
const MODEL =
	process.env.PGH_CLASSIFIER_MODEL ??
	"/home/ayoub/.pi/agent/godot-helpers/models/models--ggml-org--Kev-4B-GGUF/blobs/33ae6b18926502b2209a1bf7d3b61a350d65938441515c686bb87d226a19eff9";

let failures = 0;
function check(label: string, cond: boolean, detail = ""): void {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail.slice(0, 200)}` : ""}`);
	if (!cond) failures++;
}

const cfg = {
	...DEFAULT_CONFIG.classifier,
	modelPath: MODEL,
	gpuLayers: 0, // CPU: no GPU in this environment
	ubatch: 512,
	contextSize: 8192,
	startupTimeoutSeconds: 300,
	requestTimeoutSeconds: 300,
	keepAliveSeconds: 0,
};

const host = new ClassifierHost(join(mkdtempSync(join(tmpdir(), "gh-clf-")), "models"), () => cfg);
console.log("starting llama-server (CPU, 2.9 GB model — this takes a while)…");
const t0 = Date.now();
const problem = await host.ensure();
check("llama-server started", !problem, problem?.split("\n")[0] ?? "");
if (problem) {
	console.log("CLASSIFIER TEST BLOCKED:", problem);
	process.exit(1);
}
console.log(`ready in ${((Date.now() - t0) / 1000).toFixed(1)}s; status:`, JSON.stringify({ running: host.status().running, gpuLayers: host.status().gpuLayers }));

const boolQ = (q: string) => ({ type: "bool" as const, instructions: q, criteria: { true: "yes", false: "no" } });
const sky = await host.askYesNo(boolQ("Is the sky usually blue on a clear day?"));
check("P(yes | sky is blue) > 0.5", sky.p > 0.5, `p=${sky.p.toFixed(3)} ${sky.error ?? ""}`);
const green = await host.askYesNo(boolQ("Is the sky usually green on a clear day?"));
check("P(yes | sky is green) < 0.5", green.p < 0.5, `p=${green.p.toFixed(3)} ${green.error ?? ""}`);

// routing refinement on a small fake catalog
const skillsDir = mkdtempSync(join(tmpdir(), "gh-clf-skills-"));
for (const [name, desc] of [
	["godot-ui", "Use when building Control-based user interfaces in Godot 4."],
	["shader-basics", "Use when writing or changing .gdshader files."],
] as const) {
	mkdirSync(join(skillsDir, name), { recursive: true });
	writeFileSync(join(skillsDir, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n---\n# ${name}\nBody.\n`);
}
const catalog = SkillCatalog.load([skillsDir]);
const file = {
	path: "ui/menu.gd",
	status: "M" as const,
	binary: false,
	lang: "gdscript" as const,
	added: 1,
	removed: 0,
	hunks: [{ id: "h1", file: "ui/menu.gd", oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, header: "", lines: [{ k: "+" as const, n: 2, t: "extends Control" }], tokens: 10 }],
	headerLines: "extends Control\n",
};
const decisions = routeByRules([file], catalog, { alwaysOn: [] });
check("rules give candidates for the ui file", decisions[0].candidates.length + decisions[0].selected.length > 0, JSON.stringify(decisions[0]));
const refined = await refineWithClassifier(host, [file], decisions, catalog, { threshold: 0.5, alwaysOn: [] });
console.log("refined:", JSON.stringify(refined[0].selected.map((s) => `${s.skill}:${s.source}`)), "probs:", JSON.stringify(refined[0].classifier?.probabilities));
check("classifier answered the candidates", refined[0].classifier?.ok === true, JSON.stringify(refined[0].classifier?.error ?? ""));
check("godot-ui selected for a Control change", refined[0].selected.some((s) => s.skill === "godot-ui"), JSON.stringify(refined[0].selected));
check("shader-basics not selected for a Control change", !refined[0].selected.some((s) => s.skill === "shader-basics"), JSON.stringify(refined[0].selected));

await host.stop();
check("server stopped", !host.status().running);
console.log(failures === 0 ? "ALL CLASSIFIER TESTS PASSED" : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
