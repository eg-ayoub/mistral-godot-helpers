// ping and status: health checks for the plugin inside a Godot repository.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { agentDir, dataRoot, requireGodot, skillRoots, skillSource, skillsStore, type SessionContext } from "../context.ts";
import { dataDir } from "../core/config.ts";
import { probeSandbox } from "../core/security/sandbox.ts";
import { SkillCatalog } from "../core/skills/catalog.ts";
import { type ToolDef, bool, json, num, str, text } from "./util.ts";

export const pingTool: ToolDef = {
	name: "ping",
	description: "Health check for the godot-helpers plugin: replies pong and reports the plugin data directory.",
	inputSchema: { type: "object", properties: {} },
	async run() {
		return text(`pong (pluginData: ${dataRoot()})`);
	},
};

export const statusTool: ToolDef = {
	name: "status",
	description:
		"Show what godot-helpers sees at `cwd`: whether it is a Godot repository, the sandbox, the downloaded skills, the classifier config and the memory. Call this first when unsure the plugin is active.",
	inputSchema: {
		type: "object",
		properties: {
			cwd: { type: "string", description: "The session's current working directory." },
		},
		required: ["cwd"],
	},
	async run(args, ctx: SessionContext) {
		void str(args, "cwd");
		const lines: string[] = ["godot-helpers (Vibe plugin)"];
		if (!ctx.repo) {
			lines.push("repository: none (not inside a git work tree): the plugin is inactive");
			return json({ active: false, lines });
		}
		lines.push(`repository: ${ctx.repo.toplevel}`);
		lines.push(
			ctx.active
				? `godot project: ${ctx.repo.godotProjects.map((p) => p || ".").join(", ")}: guarded`
				: "godot project: none (no project.godot): the plugin is inactive here",
		);
		lines.push(`repository id: ${ctx.repo.id}${ctx.repo.originUrl ? ` (origin ${ctx.repo.originUrl})` : ""}`);
		const global = join(dataDir(agentDir()), "config.json");
		lines.push(`config: ${existsSync(global) ? global : "defaults"}${ctx.configError ? ` (error: ${ctx.configError}; defaults in use)` : ""}`);
		const probe = probeSandbox(ctx.config.sandbox.bwrapPath, true);
		lines.push(probe.ok ? `sandbox: ok (${probe.bwrap})` : `sandbox: UNAVAILABLE: ${probe.reason}. The bash tool is blocked in this repository.`);
		const src = skillSource().current();
		const configured = ctx.config.skills.path;
		if (configured) lines.push(`skills: configured folder ${configured}`);
		else if (src) lines.push(`skills: GodotPrompter ${src.tag} (${src.commit.slice(0, 10)}), fetched ${src.fetchedAt}`);
		else lines.push(`skills: none downloaded yet (${join(skillsStore(), "GodotPrompter")}); reviews route by rules only until the first update`);
		const catalog = SkillCatalog.load(skillRoots(ctx));
		lines.push(`skills catalog: ${catalog.size} skill(s) from ${skillRoots(ctx).length} root(s)`);
		lines.push(
			`classifier: ${ctx.config.classifier.enabled ? `enabled (${ctx.config.classifier.hfRepo}, threshold ${ctx.config.classifier.threshold})` : "disabled"}; model path: ${ctx.config.classifier.modelPath ?? "download on first use"}`,
		);
		if (ctx.memory) {
			const s = ctx.memory.stats();
			lines.push(`memory: ${s.notes} file note(s), ${s.facts} fact(s), ${s.raised} raised item(s), ${s.reviews} review(s) in ${ctx.memory.dir}`);
		}
		void num(args, "unused");
		void bool(args, "unused");
		return json({ active: ctx.active, lines });
	},
};

export function requireActive(ctx: SessionContext): SessionContext {
	requireGodot(ctx);
	return ctx;
}
