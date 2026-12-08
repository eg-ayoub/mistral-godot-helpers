// Skills source management (GodotPrompter auto-update) and classifier-based routing tools.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classifierHost, requireGodot, skillRoots, skillSource, type SessionContext } from "../context.ts";
import { SkillCatalog } from "../core/skills/catalog.ts";
import { refineWithClassifier, rankSkillsForText } from "../core/skills/classifier.ts";
import { routeByRules } from "../core/skills/router.ts";
import { buildUnits } from "../core/review/units.ts";
import { renderHunk, reviewable } from "../core/review/diff.ts";
import type { ReviewRecord } from "../core/review/record.ts";
import { CWD_SCHEMA, type ToolDef, err, json, num, str } from "./util.ts";

function cwdProps(extra: Record<string, unknown>): Record<string, unknown> {
	return { ...CWD_SCHEMA, properties: { ...CWD_SCHEMA.properties, ...extra } };
}

export const skillsUpdateTool: ToolDef = {
	name: "skills_update",
	description:
		"Check for a newer GodotPrompter release and install it (the skills the review routes to). Uses the configured skills.source; does nothing when skills.path points at your own folder or autoUpdate is off. Safe to call often: an unchanged release is a no-op.",
	inputSchema: { ...CWD_SCHEMA },
	async run(_args, ctx: SessionContext) {
		requireGodot(ctx);
		if (ctx.config.skills.path) return json({ status: "configured", path: ctx.config.skills.path, note: "skills.path is set: nothing is downloaded" });
		if (!ctx.config.skills.source.autoUpdate) return json({ status: "disabled", note: "skills.source.autoUpdate is false" });
		const src = skillSource();
		const result = await src.update(ctx.config.skills.source);
		const catalog = SkillCatalog.load(skillRoots(ctx));
		return json({ ...result, catalogSize: catalog.size });
	},
};

export const routeClassifyTool: ToolDef = {
	name: "route_classify",
	description:
		"Refine a prepared review's rule-based skill routing with the local decision model (llama-server): one yes/no question per candidate skill per file, kept when p >= threshold. Updates the review's routing and units in place. Falls back to the rule decisions (and says so) when the classifier is unavailable.",
	inputSchema: cwdProps({ reviewId: { type: "string" } }),
	async run(args, ctx: SessionContext) {
		requireGodot(ctx);
		if (!ctx.reviewsDir) return err("no reviews directory");
		if (!ctx.config.classifier.enabled) return err("the classifier is disabled in the config");
		const reviewId = str(args, "reviewId");
		const dir = join(ctx.reviewsDir, reviewId);
		if (!existsSync(join(dir, "review.json"))) return err(`no such review: ${reviewId}`);
		const record = JSON.parse(readFileSync(join(dir, "review.json"), "utf8")) as ReviewRecord;
		const catalog = SkillCatalog.load(skillRoots(ctx));
		const host = classifierHost(() => ctx.config.classifier);
		const problem = await host.ensure();
		if (problem) {
			await host.release();
			return err(`the classifier is unavailable (${problem.split("\n")[0]}); the rule-based routing stands. Set classifier.modelPath or install llama.cpp.`);
		}
		const files = reviewable(record.files);
		const decisions = await refineWithClassifier(
			host,
			files,
			record.routing.decisions,
			catalog,
			{ threshold: ctx.config.classifier.threshold, alwaysOn: ctx.config.skills.alwaysOn, scope: ctx.config.classifier.candidates },
		);
		await host.release();
		const units = buildUnits(files, decisions, {
			maxSkillsPerUnit: ctx.config.skills.maxPerUnit,
			promptBudget: Math.floor(ctx.config.worker.defaultContextWindow * ctx.config.worker.unitPromptFraction),
			fixedTokens: 4000,
			skillTokens: (s) => catalog.get(s)?.tokens ?? 500,
			alwaysOn: ctx.config.skills.alwaysOn,
		});
		record.routing = { decisions, units, classifier: "local-llama-server" };
		writeFileSync(join(dir, "review.json"), JSON.stringify(record, null, 1));
		writeFileSync(
			join(dir, "units", "units.json"),
			JSON.stringify(
				units.map((u) => ({
					...u,
					hunks: files.filter((f) => u.files.includes(f.path)).map((f) => ({ file: f.path, status: f.status, summary: f.summary, hunks: f.hunks.map((h) => renderHunk(h)) })),
				})),
				null,
				1,
			),
		);
		return json({
			reviewId,
			routing: decisions.map((d) => ({ file: d.file, selected: d.selected.map((s) => `${s.skill}(${s.source})`), candidates: d.candidates, classifierOk: d.classifier?.ok })),
			units: units.map((u) => ({ id: u.id, files: u.files, skills: u.skills })),
		});
	},
};

export const adviseRouteTool: ToolDef = {
	name: "advise_route",
	description:
		"Ask the local decision model which GodotPrompter skills fit a free-text design question (one yes/no question per skill, kept when p >= threshold). Returns the ranked skills, or an empty list when the classifier is unavailable — then pick the skills yourself from the catalog in advise_prepare.",
	inputSchema: cwdProps({
		question: { type: "string" },
		topK: { type: "integer", minimum: 1, maximum: 10 },
	}),
	async run(args, ctx: SessionContext) {
		requireGodot(ctx);
		if (!ctx.config.classifier.enabled) return json({ skills: [], note: "classifier disabled in config" });
		const catalog = SkillCatalog.load(skillRoots(ctx));
		const host = classifierHost(() => ctx.config.classifier);
		const problem = await host.ensure();
		if (problem) {
			await host.release();
			return json({ skills: [], note: `classifier unavailable (${problem.split("\n")[0]}); pick skills from the advise_prepare catalog` });
		}
		const ranked = await rankSkillsForText(host, str(args, "question"), catalog.all(), {
			threshold: ctx.config.classifier.threshold,
			topK: num(args, "topK") ?? ctx.config.classifier.advisorSkills,
		});
		await host.release();
		return json({ skills: ranked.map((r) => ({ ...r, file: catalog.get(r.skill)?.file })) });
	},
};
