import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { arrayContaining, any, stringMatching, matchObject } from "../helpers/expectx.ts";
import { collectDiff, enclosingSource, gdscriptFunctions, parseUnifiedDiff, renderHunk, summarizeSceneDiff, unquotePath } from "../../server/core/review/diff.ts";
import { parseTargetText, resolveTarget } from "../../server/core/review/target.ts";
import { makeGodotFixture } from "../helpers/fixture.ts";

const SAMPLE = `diff --git a/game/a.gd b/game/a.gd
index 1111111..2222222 100644
--- a/game/a.gd
+++ b/game/a.gd
@@ -1,4 +1,5 @@ extends Node
 extends Node
-var x = 1
+var x := 1
+var y := 2

 func f():
\\ No newline at end of file
diff --git a/new.gd b/new.gd
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/new.gd
@@ -0,0 +1,2 @@
+extends Node
+func g(): pass
diff --git a/old.gd b/renamed.gd
similarity index 90%
rename from old.gd
rename to renamed.gd
diff --git a/img.png b/img.png
index 1..2 100644
Binary files a/img.png and b/img.png differ
diff --git a/gone.gd b/gone.gd
deleted file mode 100644
--- a/gone.gd
+++ /dev/null
@@ -1 +0,0 @@
-extends Node
`;

describe("parseUnifiedDiff", () => {
	const files = parseUnifiedDiff(SAMPLE);
	it("reads files, statuses and line numbers", () => {
		assert.deepStrictEqual(files.map((f) => [f.path, f.status, f.binary]), [
			["game/a.gd", "M", false],
			["new.gd", "A", false],
			["renamed.gd", "R", false],
			["img.png", "M", true],
			["gone.gd", "D", false],
		]);;
		const h = files[0].hunks[0];
		assert.strictEqual(h.header, "extends Node");;
		assert.deepStrictEqual(h.lines.filter((l) => l.k === "+").map((l) => l.n), [2, 3]);;
		assert.deepStrictEqual(h.lines.filter((l) => l.k === "-").map((l) => l.o), [2]);;
		assert.strictEqual(files[0].added, 2);;
		assert.strictEqual(files[0].removed, 1);;
		assert.strictEqual(files[2].oldPath, "old.gd");;
		assert.deepStrictEqual(files[4].hunks[0].lines[0], { k: "-", o: 1, t: "extends Node" });;
	});
	it("renders hunks with both line numbers", () => {
		assert.ok(renderHunk(files[0].hunks[0]).includes("      2     +var x := 1".replace("      2     ", "          2 ")), `renderHunk(files[0].hunks[0]) does not contain "      2     +var x := 1".replace("      2     ", "          2 ")`);;
	});
});

describe("GDScript helpers", () => {
	const src = `extends Node

## Doc.
func a() -> void:
\tvar x = 1
\tif x:
\t\tprint(x)

static func b(v: int) -> int:
\treturn v * 2
var after := 1
`;
	it("finds functions by indentation", () => {
		assert.deepStrictEqual(gdscriptFunctions(src).map((f) => [f.signature, f.start, f.end]), [
			["func a() -> void:", 4, 7],
			["static func b(v: int) -> int:", 9, 10],
		]);;
	});
	it("returns the enclosing source with line numbers", () => {
		const out = enclosingSource(src, [6], "x.gd (new)");
		assert.ok(out.includes("x.gd (new) lines 4-7"), `out does not contain "x.gd (new) lines 4-7"`);;
		assert.ok(out.includes("    6  \tif x:"), `out does not contain "    6  \tif x:"`);;
		assert.ok(!(out).includes("static func b"));;
	});
	it("unquotes git paths", () => {
		assert.strictEqual(unquotePath('"a/caf\\303\\251.gd"'), "a/café.gd");;
	});
});

describe("scene summaries", () => {
	it("lists nodes, connections and resources", () => {
		const [file] = parseUnifiedDiff(`diff --git a/ui.tscn b/ui.tscn
--- a/ui.tscn
+++ b/ui.tscn
@@ -1,3 +1,6 @@
 [gd_scene format=3]
+[ext_resource type="Script" path="res://game/ui/hud.gd" id="1"]
+[node name="Score" type="Label" parent="."]
+text = "0"
+[connection signal="pressed" from="Button" to="." method="_on_pressed"]
-[node name="Old" type="Panel" parent="."]
`);
		const s = summarizeSceneDiff(file);
		assert.ok(s.includes("added node Score (Label)"), `s does not contain "added node Score (Label)"`);;
		assert.ok(s.includes("added connection Button.pressed -> .."), `s does not contain "added connection Button.pressed -> .."`);;
		assert.ok(s.includes("removed node Old (Panel)"), `s does not contain "removed node Old (Panel)"`);;
		assert.ok(s.includes("added ext_resource Script res://game/ui/hud.gd"), `s does not contain "added ext_resource Script res://game/ui/hud.gd"`);;
		assert.ok(s.includes("1 property line(s) changed"), `s does not contain "1 property line(s) changed"`);;
	});
});

describe("collectDiff on the fixture", () => {
	it("collects a branch review with function context from the head commit", async () => {
		const fx = makeGodotFixture();
		const target = await resolveTarget(parseTargetText("this branch against develop", "develop")!, "x", fx.root, "develop");
		const files = await collectDiff(target, fx.root);
		const paths = files.map((f) => f.path).sort();
		assert.deepStrictEqual(paths, ["game/items/card.gd", "game/player.gd", "game/shaders/glow.gdshader", "game/ui/hud.gd"]);;
		const card = files.find((f) => f.path === "game/items/card.gd")!;
		assert.ok(card.headerLines.includes("class_name Card"), `card.headerLines does not contain "class_name Card"`);;
		const discount = card.hunks.find((h) => h.lines.some((l) => l.t.includes("identity.cost -= 1")))!;
		assert.ok(discount.enclosing.includes("func discount() -> void:"), `discount.enclosing does not contain "func discount() -> void:"`);;
		const glow = files.find((f) => f.path.endsWith(".gdshader"))!;
		assert.strictEqual(glow.lang, "shader");;
	});

	it("includes untracked files for working-tree reviews and reads the working tree", async () => {
		const fx = makeGodotFixture();
		fx.write("game/new_thing.gd", "extends Node\n\nfunc _ready() -> void:\n\tpass\n");
		const target = await resolveTarget(parseTargetText("unstaged", "develop")!, "x", fx.root, "develop");
		const files = await collectDiff(target, fx.root);
		assert.deepStrictEqual(files.map((f) => f.path).sort(), ["game/game_manager.gd", "game/new_thing.gd"]);;
		const fresh = files.find((f) => f.path === "game/new_thing.gd")!;
		assert.strictEqual(fresh.status, "A");;
		assert.ok(fresh.hunks[0].enclosing.includes("func _ready()"), `fresh.hunks[0].enclosing does not contain "func _ready()"`);;
	});

	it("staged review sees only the index", async () => {
		const fx = makeGodotFixture();
		const target = await resolveTarget(parseTargetText("staged", "develop")!, "x", fx.root, "develop");
		const files = await collectDiff(target, fx.root);
		assert.deepStrictEqual(files.map((f) => f.path), ["game/resources/card_identity.gd"]);;
	});
});
