// Advisor preparation: the context package for a design-advisor conversation — the project brief,
// the top remembered facts, and the available skills so the model can pick the relevant ones itself
// (the local classifier that pre-routes skills lands in a later phase).
import { requireGodot, skillRoots, type SessionContext } from "../context.ts";
import { structuralBrief, topFacts, renderFacts } from "../core/memory/brief.ts";
import { SkillCatalog } from "../core/skills/catalog.ts";
import { CWD_SCHEMA, type ToolDef, json, str } from "./util.ts";

export const advisePrepareTool: ToolDef = {
	name: "advise_prepare",
	description:
		"Prepare the design advisor for a question about this Godot repository: returns the project brief (from project.godot, the class_name index and the folders), the most relevant remembered facts, and the list of available GodotPrompter skills with their descriptions, so the advisor can load the fitting ones.",
	inputSchema: {
		...CWD_SCHEMA,
		properties: {
			...CWD_SCHEMA.properties,
			question: { type: "string", description: "The user's design question (used to rank facts)." },
		},
	},
	async run(args, ctx: SessionContext) {
		const { repo, memory } = requireGodot(ctx);
		const catalog = SkillCatalog.load(skillRoots(ctx));
		const brief = await structuralBrief(memory, repo.godotProjects);
		const facts = topFacts(memory.facts());
		return json({
			brief,
			facts: renderFacts(facts),
			skills: catalog.all().map((s) => ({ name: s.name, title: s.title, description: s.description, file: s.file })),
			question: str(args, "question"),
		});
	},
};
