import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { arrayContaining, any, stringMatching, matchObject } from "../helpers/expectx.ts";
import { parseTargetJson, parseTargetText, resolveTarget } from "../../server/core/review/target.ts";
import { makeGodotFixture } from "../helpers/fixture.ts";

const cases: [string, unknown, boolean?][] = [
	["review the unstaged changes", { kind: "unstaged" }],
	["unstaged", { kind: "unstaged" }],
	["the changes I haven't staged", { kind: "unstaged" }],
	["review the staged changes", { kind: "staged" }],
	["what I staged", { kind: "staged" }],
	["review my uncommitted changes", { kind: "uncommitted" }],
	["all my changes", { kind: "uncommitted" }],
	["local changes", { kind: "uncommitted" }],
	["review this branch against develop", { kind: "range", base: "develop", head: "HEAD", mergeBase: true }],
	["this branch vs main", { kind: "range", base: "main", head: "HEAD", mergeBase: true }],
	["review feature/player against develop", { kind: "range", base: "develop", head: "feature/player", mergeBase: true }],
	["review branch feature/x compared to develop", { kind: "range", base: "develop", head: "feature/x", mergeBase: true }],
	["compare feature/x versus release/1.0", { kind: "range", base: "release/1.0", head: "feature/x", mergeBase: true }],
	["review my branch relative to develop", { kind: "range", base: "develop", head: "HEAD", mergeBase: true }],
	["everything since develop", { kind: "range", base: "develop", head: "HEAD", mergeBase: true }],
	["review against origin/develop", { kind: "range", base: "origin/develop", head: "HEAD", mergeBase: true }],
	["develop..feature/x", { kind: "range", base: "develop", head: "feature/x", mergeBase: false }],
	["review develop...HEAD", { kind: "range", base: "develop", head: "HEAD", mergeBase: true }],
	["review this branch", { kind: "range", base: "develop", head: "HEAD", mergeBase: true }],
	["review the PR", { kind: "range", base: "develop", head: "HEAD", mergeBase: true }],
	["review the last commit", { kind: "commit", sha: "HEAD" }],
	["the latest commit", { kind: "commit", sha: "HEAD" }],
	["review the last 3 commits", { kind: "lastN", n: 3 }],
	["last three commits", { kind: "lastN", n: 3 }],
	["review commit abc1234", { kind: "commit", sha: "abc1234" }],
	["", { kind: "range", base: "develop", head: "HEAD", mergeBase: true }, false],
	["feature/x", { kind: "range", base: "develop", head: "feature/x", mergeBase: true }, false],
	["a1b2c3d4", { kind: "commit", sha: "a1b2c3d4" }, false],
];

describe("parseTargetText", () => {
	for (const __row of cases) it(`case ${__row[0]}`, () => {
		const [text, expected, exact = true] = __row as [string, unknown, boolean?];
		const r = parseTargetText(text, "develop");
		assert.deepStrictEqual(r?.target, expected);
		assert.strictEqual(r?.exact, exact);
	});

	it("gives up on text it cannot read", () => {
		assert.strictEqual(parseTargetText("please look at what Bob did yesterday afternoon", "develop"), undefined);;
	});
});

describe("parseTargetJson", () => {
	it("reads the model's JSON", () => {
		assert.deepStrictEqual(parseTargetJson('```json\n{"kind":"range","base":"develop"}\n```'), { kind: "range", base: "develop", head: "HEAD", mergeBase: true });;
		assert.deepStrictEqual(parseTargetJson('{"kind":"lastN","n":2}'), { kind: "lastN", n: 2 });;
		assert.strictEqual(parseTargetJson('{"kind":"nope"}'), undefined);;
		assert.strictEqual(parseTargetJson("no json"), undefined);;
	});
});

describe("resolveTarget against a repository", () => {
	it("resolves ranges to the merge base, commits to their parent, and checks refs", async () => {
		const fx = makeGodotFixture();
		const develop = fx.git("rev-parse", "develop").trim();
		const head = fx.git("rev-parse", "HEAD").trim();
		const range = await resolveTarget(parseTargetText("this branch against develop", "develop")!, "x", fx.root, "develop");
		assert.deepStrictEqual(range.gitArgs, [develop, head]);;
		assert.deepStrictEqual(range.newSide, { kind: "rev", rev: head });;
		const commit = await resolveTarget(parseTargetText("the last commit", "develop")!, "x", fx.root, "develop");
		assert.deepStrictEqual(commit.gitArgs, [develop, head]);;
		const unstaged = await resolveTarget(parseTargetText("unstaged", "develop")!, "x", fx.root, "develop");
		assert.strictEqual(unstaged.includeUntracked, true);;
		await await assert.rejects(resolveTarget(parseTargetText("this branch against nope", "develop")!, "x", fx.root, "develop"), /no branch or commit named nope/);;
	});

	it("falls back to main/master when the default base is missing, with a warning", async () => {
		const fx = makeGodotFixture();
		fx.git("branch", "-m", "develop", "main");
		const r = await resolveTarget(parseTargetText("review this branch", "develop")!, "x", fx.root, "develop");
		assert.match(String(r.warnings.join(" ")), /no develop branch; comparing against main/);;
	});
});
