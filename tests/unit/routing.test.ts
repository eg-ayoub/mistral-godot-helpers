import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { arrayContaining, any, stringMatching, matchObject } from "../helpers/expectx.ts";
import { collectDiff, parseUnifiedDiff } from "../../server/core/review/diff.ts";
import { parseTargetText, resolveTarget } from "../../server/core/review/target.ts";
import type { FileDiff } from "../../server/core/review/types.ts";
import { buildUnits } from "../../server/core/review/units.ts";
import { SkillCatalog } from "../../server/core/skills/catalog.ts";
import { questionFor, questionId } from "../../server/core/skills/classifier.ts";
import { routeByRules } from "../../server/core/skills/router.ts";
import { RULES, ruleSkillNames } from "../../server/core/skills/rules.ts";
import { ensureTestSkills } from "../helpers/skills.ts";
import { makeGodotFixture } from "../helpers/fixture.ts";

const catalog = SkillCatalog.load([ensureTestSkills()]);

describe("skill catalog", () => {
	it("loads the GodotPrompter skills", () => {
		assert.strictEqual(catalog.size, 56);;
		const review = catalog.get("godot-code-review")!;
		assert.match(String(review.description), /reviewing GDScript/);;
		assert.ok((review.tokens) > 1000);;
		assert.doesNotMatch(String(catalog.body("godot-code-review")), /^---/);;
	});
	it("knows every skill the rules name (except ones newer than the test version)", () => {
		const newer = new Set(["rendering-pipeline", "web-export", "web-services"]);
		assert.deepStrictEqual(catalog.unknown(ruleSkillNames(RULES)).filter((s) => !newer.has(s)), []);;
	});
});

describe("rule routing on the fixture branch", async () => {
	const fx = makeGodotFixture();
	const target = await resolveTarget(parseTargetText("this branch against develop", "develop")!, "x", fx.root, "develop");
	const files = await collectDiff(target, fx.root);
	const decisions = routeByRules(files, catalog, { alwaysOn: ["godot-code-review"] });
	const skillsOf = (path: string) => decisions.find((d) => d.file === path)!.selected.map((s) => s.skill);

	it("routes each file to the disciplines its change touches", () => {
		matchObject(skillsOf("game/player.gd"), arrayContaining(["godot-code-review", "godot-optimization", "gdscript-advanced", "player-controller"]));;
		matchObject(skillsOf("game/ui/hud.gd"), arrayContaining(["godot-code-review", "godot-ui"]));;
		assert.deepStrictEqual(skillsOf("game/shaders/glow.gdshader"), ["shader-basics"]);;
		assert.ok(skillsOf("game/items/card.gd").includes("godot-code-review"), `skillsOf("game/items/card.gd") does not contain "godot-code-review"`);;
		assert.ok(!(skillsOf("game/ui/hud.gd")).includes("shader-basics"));;
	});

	it("builds units within budget, every hunk in exactly one unit", () => {
		const units = buildUnits(files, decisions, {
			maxSkillsPerUnit: 4,
			promptBudget: 32000,
			fixedTokens: 4000,
			skillTokens: (s) => catalog.get(s)?.tokens ?? 0,
			alwaysOn: ["godot-code-review"],
		});
		const all = units.flatMap((u) => u.hunkIds).sort();
		assert.deepStrictEqual(all, files.flatMap((f) => f.hunks.map((h) => h.id)).sort());;
		assert.strictEqual(new Set(all).size, all.length);;
		for (const u of units) {
			assert.ok((u.skills.length) <= 4);;
			assert.ok((u.tokens.hunks) <= u.tokens.budget);;
			assert.strictEqual(u.advertised.some((a) => u.skills.includes(a)), false);;
		}
		const shaderUnit = units.find((u) => u.files.includes("game/shaders/glow.gdshader"))!;
		assert.deepStrictEqual(shaderUnit.skills, ["shader-basics"]);;
	});
});

describe("unit splitting", () => {
	it("splits a file that is larger than the budget by hunk", () => {
		const big: FileDiff = parseUnifiedDiff(
			["diff --git a/x.gd b/x.gd", "--- a/x.gd", "+++ b/x.gd", ...Array.from({ length: 6 }, (_, i) => [`@@ -${i * 10 + 1},1 +${i * 10 + 1},1 @@`, `-a${i}`, `+b${i}`]).flat()].join("\n"),
		)[0];
		for (const h of big.hunks) h.tokens = 3000;
		const units = buildUnits([big], [{ file: "x.gd", hunkIds: big.hunks.map((h) => h.id), selected: [{ skill: "godot-code-review", score: 100, source: "always" }], candidates: [] }], {
			maxSkillsPerUnit: 4,
			promptBudget: 20000,
			fixedTokens: 4000,
			skillTokens: () => 4000,
			alwaysOn: ["godot-code-review"],
		});
		// hunk budget: 20000 - 4000 fixed - 4000 skill = 12000, so four 3000-token hunks per unit
		assert.deepStrictEqual(units.map((u) => u.hunkIds.length), [4, 2]);;
		for (const u of units) assert.ok((u.tokens.hunks) <= u.tokens.budget);;
	});
});

describe("classifier questions", () => {
	it("gives every skill a valid, unique id and its own question", () => {
		const skills = catalog.all();
		const ids = skills.map((s) => questionId(s.name));
		assert.strictEqual(ids.every((id) => /^[A-Za-z0-9_]+$/.test(id)), true);
		assert.strictEqual(new Set(ids).size, skills.length);
		const questions = skills.map((s) => questionFor(s).instructions);
		assert.strictEqual(new Set(questions).size, skills.length);
		assert.ok(questionFor(catalog.get("event-bus")!).instructions.includes("event-bus"));
	});
});
