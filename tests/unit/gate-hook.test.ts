import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mapBuiltin } from "../../hooks/gate.ts";
import { checkWrite, type GateContext } from "../../server/core/security/gate.ts";

// Vibe's built-in edit tool sends file_path + old_string/new_string; the older search_replace
// shape sends path + edits[]. The gate must normalize both, or every edit is denied with
// "a path is required" even during a doc pass.
describe("mapBuiltin", () => {
	it("maps Vibe's edit tool (file_path + old_string/new_string) to an edit with a path", () => {
		const m = mapBuiltin("file_system.edit", { file_path: "AGENTS.md", old_string: "a", new_string: "b" });
		assert.equal(m?.gate, "edit");
		assert.equal(m?.input.path, "AGENTS.md");
		assert.deepEqual(m?.input.edits, [{ oldText: "a", newText: "b" }]);
	});

	it("maps the search_replace shape (path + edits)", () => {
		const m = mapBuiltin("search_replace", { path: "AGENTS.md", edits: [{ oldText: "a", newText: "b" }] });
		assert.equal(m?.gate, "edit");
		assert.equal(m?.input.path, "AGENTS.md");
	});

	it("maps read_file and write_file with either path argument", () => {
		assert.equal(mapBuiltin("read_file", { file_path: "x.gd" })?.input.path, "x.gd");
		assert.equal(mapBuiltin("file_system.read_file", { path: "x.gd" })?.input.path, "x.gd");
		const w = mapBuiltin("write_file", { path: "AGENTS.md", content: "c" });
		assert.equal(w?.gate, "write");
		assert.equal(w?.input.path, "AGENTS.md");
	});

	it("an edit on AGENTS.md passes checkWrite during the doc pass", () => {
		const ctx: GateContext = {
			mode: "review-docs",
			repoRoot: "/repo",
			docs: ["DESIGN.md", "AGENTS.md"],
			readRoots: [],
			docsEditableIn: ["review-docs"],
			maxDocEditChars: 2000,
			extraAllowedTools: [],
			ownTools: {},
		};
		const m = mapBuiltin("edit", { file_path: "/repo/AGENTS.md", old_string: "a", new_string: "b" })!;
		assert.equal(checkWrite("edit", m.input, "/repo", ctx), undefined);
	});

	it("an edit on another file is still denied during the doc pass", () => {
		const ctx: GateContext = {
			mode: "review-docs",
			repoRoot: "/repo",
			docs: ["DESIGN.md", "AGENTS.md"],
			readRoots: [],
			docsEditableIn: ["review-docs"],
			maxDocEditChars: 2000,
			extraAllowedTools: [],
			ownTools: {},
		};
		const m = mapBuiltin("edit", { file_path: "/repo/game/player.gd", old_string: "a", new_string: "b" })!;
		assert.match(checkWrite("edit", m.input, "/repo", ctx) ?? "", /Only DESIGN\.md and AGENTS\.md/);
	});
});
