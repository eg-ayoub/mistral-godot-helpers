import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { arrayContaining, any, stringMatching, matchObject } from "../helpers/expectx.ts";
import { decideToolCall, docForPath, resolveToolPath, type GateContext, type Mode } from "../../server/core/security/gate.ts";

function setup() {
	const repo = realpathSync(mkdtempSync(join(tmpdir(), "pgh-gate-")));
	writeFileSync(join(repo, "DESIGN.md"), "# design\n");
	writeFileSync(join(repo, "AGENTS.md"), "# agents\n");
	mkdirSync(join(repo, "game"));
	writeFileSync(join(repo, "game", "player.gd"), "extends Node\n");
	writeFileSync(join(repo, "project.godot"), "");
	const skills = realpathSync(mkdtempSync(join(tmpdir(), "pgh-skills-")));
	const outside = realpathSync(mkdtempSync(join(tmpdir(), "pgh-outside-")));
	writeFileSync(join(outside, "secret.txt"), "secret");
	return { repo, skills, outside };
}

function ctx(repo: string, mode: Mode, extra: Partial<GateContext> = {}): GateContext {
	return {
		mode,
		repoRoot: repo,
		docs: ["DESIGN.md", "AGENTS.md"],
		readRoots: [],
		docsEditableIn: ["review-docs"],
		maxDocEditChars: 2000,
		extraAllowedTools: [],
		ownTools: { memory_search: ["advisor", "review", "review-docs", "worker"], review_comment: ["worker"] },
		...extra,
	};
}

const edit = (path: string, newText = "x") => ({ path, edits: [{ oldText: "# design", newText }] });

describe("resolveToolPath", () => {
	it("strips @, expands ~ and resolves against cwd", () => {
		assert.strictEqual(resolveToolPath("@DESIGN.md", "/r"), "/r/DESIGN.md");;
		assert.strictEqual(resolveToolPath("~/x", "/r"), join(homedir(), "x"));;
		assert.strictEqual(resolveToolPath("a/../DESIGN.md", "/r"), "/r/DESIGN.md");;
		assert.strictEqual(resolveToolPath("/abs/p", "/r"), "/abs/p");;
		assert.strictEqual(resolveToolPath("DESIGN x.md", "/r"), "/r/DESIGN x.md");;
	});
});

describe("gate: edits and writes", () => {
	it("blocks every edit outside the doc pass", () => {
		const { repo } = setup();
		for (const mode of ["off", "advisor", "review", "worker"] as Mode[]) {
			assert.match(String(decideToolCall("edit", edit("DESIGN.md"), repo, ctx(repo, mode))?.reason), /not allowed/);;
		}
	});

	it("allows edits of the two docs during the doc pass", () => {
		const { repo } = setup();
		const c = ctx(repo, "review-docs");
		assert.strictEqual(decideToolCall("edit", edit("DESIGN.md"), repo, c), undefined);;
		assert.strictEqual(decideToolCall("edit", edit("AGENTS.md"), repo, c), undefined);;
		assert.strictEqual(decideToolCall("edit", edit("@AGENTS.md"), repo, c), undefined);;
		assert.strictEqual(decideToolCall("edit", edit(join(repo, "DESIGN.md")), repo, c), undefined);;
		assert.strictEqual(decideToolCall("edit", edit("../DESIGN.md"), join(repo, "game"), c), undefined);;
	});

	it("blocks other files, other casings, nested docs and traversal", () => {
		const { repo, outside } = setup();
		const c = ctx(repo, "review-docs");
		for (const p of ["project.godot", "game/player.gd", "design.md", "Design.md", "game/DESIGN.md", "../DESIGN.md", join(outside, "DESIGN.md"), "DESIGN.md.bak", ".git/config", "README.md"]) {
			assert.match(String(decideToolCall("edit", edit(p), repo, c)?.reason, p), /Only DESIGN.md and AGENTS.md/);;
		}
	});

	it("blocks a doc that is a symlink; an alias path to the real doc is the same file", () => {
		const { repo, outside } = setup();
		writeFileSync(join(outside, "target.md"), "x");
		const repo2 = realpathSync(mkdtempSync(join(tmpdir(), "pgh-gate2-")));
		symlinkSync(join(outside, "target.md"), join(repo2, "AGENTS.md"));
		writeFileSync(join(repo2, "DESIGN.md"), "# design\n");
		const c2 = ctx(repo2, "review-docs");
		assert.notStrictEqual(decideToolCall("edit", edit("AGENTS.md"), repo2, c2), undefined);;
		assert.strictEqual(docForPath(join(repo2, "AGENTS.md"), c2), undefined);;
		// a symlinked directory pointing at the repo reaches the real DESIGN.md: the same, allowed file
		symlinkSync(repo, join(outside, "link-to-repo"));
		assert.strictEqual(decideToolCall("edit", edit(join(outside, "link-to-repo", "DESIGN.md")), repo, ctx(repo, "review-docs")), undefined);;
		// but a symlinked directory cannot make another file look like a doc
		mkdirSync(join(outside, "fake"));
		writeFileSync(join(outside, "fake", "DESIGN.md"), "x");
		assert.notStrictEqual(decideToolCall("edit", edit(join(outside, "fake", "DESIGN.md")), repo, ctx(repo, "review-docs")), undefined);;
	});

	it("caps the size of doc edits", () => {
		const { repo } = setup();
		const c = ctx(repo, "review-docs", { maxDocEditChars: 100 });
		assert.strictEqual(decideToolCall("edit", edit("DESIGN.md", "y".repeat(50)), repo, c), undefined);;
		assert.match(String(decideToolCall("edit", edit("DESIGN.md", "y".repeat(500)), repo, c)?.reason), /limit is 100/);;
	});

	it("write may only create a missing doc", () => {
		const { repo } = setup();
		const c = ctx(repo, "review-docs");
		assert.match(String(decideToolCall("write", { path: "DESIGN.md", content: "new" }, repo, c)?.reason), /exists/);;
		const repo2 = realpathSync(mkdtempSync(join(tmpdir(), "pgh-gate3-")));
		assert.strictEqual(decideToolCall("write", { path: "DESIGN.md", content: "new" }, repo2, ctx(repo2, "review-docs")), undefined);;
		assert.notStrictEqual(decideToolCall("write", { path: "notes.md", content: "new" }, repo2, ctx(repo2, "review-docs")), undefined);;
	});
});

describe("gate: reads and other tools", () => {
	it("allows reads inside the repo and configured roots only", () => {
		const { repo, skills, outside } = setup();
		const c = ctx(repo, "advisor", { readRoots: [skills] });
		assert.strictEqual(decideToolCall("read", { path: "game/player.gd" }, repo, c), undefined);;
		assert.strictEqual(decideToolCall("ls", {}, repo, c), undefined);;
		assert.strictEqual(decideToolCall("grep", { pattern: "x" }, repo, c), undefined);;
		assert.strictEqual(decideToolCall("find", { pattern: "*.gd", path: "game" }, repo, c), undefined);;
		assert.strictEqual(decideToolCall("read", { path: join(skills, "x/SKILL.md") }, repo, c), undefined);;
		assert.match(String(decideToolCall("read", { path: join(outside, "secret.txt") }, repo, c)?.reason), /outside the repository/);;
		assert.match(String(decideToolCall("read", { path: "~/.ssh/id_ed25519" }, repo, c)?.reason), /outside/);;
		assert.match(String(decideToolCall("read", { path: "../../etc/passwd" }, repo, c)?.reason), /outside/);;
		assert.match(String(decideToolCall("grep", { pattern: "x", path: "/" }, repo, c)?.reason), /outside/);;
	});

	it("blocks reads through a symlink that leaves the repo", () => {
		const { repo, outside } = setup();
		symlinkSync(join(outside, "secret.txt"), join(repo, "innocent.txt"));
		assert.match(String(decideToolCall("read", { path: "innocent.txt" }, repo, ctx(repo, "advisor"))?.reason), /outside/);;
	});

	it("lets bash through to the guarded operations, gates own tools by mode, denies the rest", () => {
		const { repo } = setup();
		assert.strictEqual(decideToolCall("bash", { command: "rm -rf /" }, repo, ctx(repo, "advisor")), undefined);;
		assert.strictEqual(decideToolCall("memory_search", { query: "x" }, repo, ctx(repo, "advisor")), undefined);;
		assert.match(String(decideToolCall("review_comment", {}, repo, ctx(repo, "advisor"))?.reason), /not available/);;
		assert.strictEqual(decideToolCall("review_comment", {}, repo, ctx(repo, "worker")), undefined);;
		assert.match(String(decideToolCall("powershell", { command: "x" }, repo, ctx(repo, "advisor"))?.reason), /not allowed/);;
		assert.match(String(decideToolCall("codemode", { code: "x" }, repo, ctx(repo, "advisor"))?.reason), /not allowed/);;
		assert.match(String(decideToolCall("mcp__x__y", {}, repo, ctx(repo, "advisor"))?.reason), /not allowed/);;
		assert.strictEqual(decideToolCall("codemode", {}, repo, ctx(repo, "advisor", { extraAllowedTools: ["codemode"] })), undefined);;
	});
});
