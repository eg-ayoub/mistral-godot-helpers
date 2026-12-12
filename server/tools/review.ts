// Review tools. review_prepare does everything that does not need an LLM: resolve the target from plain
// words, collect the diff, run the project checks in the sandbox, route skills by rules, group hunks into
// units, and persist the review skeleton (review.json + units/). The per-unit review itself runs in Vibe
// subagents (see ai.mistral.vibe/agents) which read the persisted files and report back through review_comment.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { agentDir, requireGodot, sandboxOptions, skillRoots, type SessionContext } from "../context.ts";
import { repoDataDir } from "../core/config.ts";
import { git } from "../core/repo.ts";
import { runChecks } from "../core/review/checks.ts";
import { collectDiff, renderHunk, reviewable } from "../core/review/diff.ts";
import { commentsFromChecks, countBySeverity, dedupe, fromRaw, type RawComment } from "../core/review/aggregate.ts";
import { docPassMessage } from "../core/review/docpass.ts";
import { renderMarkdown } from "../core/review/report-md.ts";
import { buildSummary } from "../core/review/summary.ts";
import { parseTargetText, resolveTarget, describeTarget, TARGET_PROMPT, TargetError } from "../core/review/target.ts";
import { buildUnits } from "../core/review/units.ts";
import type { ReviewRecord, WorkerSummary } from "../core/review/record.ts";
import type { ReviewComment } from "../core/review/types.ts";
import { routeByRules } from "../core/skills/router.ts";
import { SkillCatalog } from "../core/skills/catalog.ts";
import { probeSandbox } from "../core/security/sandbox.ts";
import { ViewerServer, openInBrowser } from "../core/viewer/server.ts";
import { CWD_SCHEMA, type ToolDef, err, json, num, str } from "./util.ts";

function cwdProps(extra: Record<string, unknown>): Record<string, unknown> {
	return { ...CWD_SCHEMA, properties: { ...CWD_SCHEMA.properties, ...extra } };
}

let viewer: ViewerServer | undefined;

export const reviewPrepareTool: ToolDef = {
	name: "review_prepare",
	description:
		"Prepare a code review of a change in this Godot repository. `text` describes the change in plain words (\"this branch against develop\", \"staged\", \"unstaged\", \"the last 3 commits\", a commit or range). Resolves the target, collects the diff, runs the project checks in the sandbox, routes skills, groups the change into review units and persists everything under the review directory. Returns the review id and a summary. If the words are not understood, the result asks you to interpret them into a git range (see TARGET_PROMPT) and call again.",
	inputSchema: cwdProps({
		text: { type: "string", description: "What to review, in plain words." },
		checks: { type: "boolean", description: "Run the configured project checks (default true)." },
	}),
	async run(args, ctx: SessionContext) {
		const { repo, memory } = requireGodot(ctx);
		if (!ctx.reviewsDir) return err("no reviews directory");
		const text_ = str(args, "text");
		const base = ctx.config.baseBranch;
		const parsed = parseTargetText(text_, base);
		if (!parsed) {
			return json({
				needsInterpretation: true,
				message: `Could not parse "${text_}" into a git change. Turn the words into a git range (base..head, a commit, or a target like staged/unstaged) — ask the user to confirm — then call review_prepare again with it.`,
				targetPrompt: TARGET_PROMPT,
			});
		}
		let resolved;
		try {
			resolved = await resolveTarget(parsed, text_, repo.toplevel, base, "parser");
		} catch (error) {
			if (error instanceof TargetError) return err(error.message);
			throw error;
		}
		const started = Date.now();
		const files = reviewable(await collectDiff(resolved, repo.toplevel));
		const catalog = SkillCatalog.load(skillRoots(ctx));
		const decisions = routeByRules(files, catalog, { alwaysOn: ctx.config.skills.alwaysOn });
		const units = buildUnits(files, decisions, {
			maxSkillsPerUnit: ctx.config.skills.maxPerUnit,
			promptBudget: Math.floor(ctx.config.worker.defaultContextWindow * ctx.config.worker.unitPromptFraction),
			fixedTokens: 4000,
			skillTokens: (s) => catalog.get(s)?.tokens ?? 500,
			alwaysOn: ctx.config.skills.alwaysOn,
		});
		let checkResults: Awaited<ReturnType<typeof runChecks>>["results"] = [];
		let checksNote: string | undefined;
		if (args.checks !== false) {
			const probe = probeSandbox(ctx.config.sandbox.bwrapPath);
			if (probe.ok) {
				try {
					const r = await runChecks(ctx.config.checks, files, resolved, sandboxOptions(ctx), {
						repoRoot: repo.toplevel,
						timeoutSeconds: ctx.config.sandbox.timeoutSeconds,
					});
					checkResults = r.results;
					checksNote = r.note;
				} catch (error) {
					checksNote = `checks failed to run: ${(error as Error).message}`;
				}
			} else {
				checksNote = `checks skipped: the sandbox is unavailable (${probe.reason})`;
				checkResults = ctx.config.checks.filter((c) => c.enabled).map((c) => ({ name: c.name, command: c.command, status: "skipped" as const, reason: checksNote, output: "", findings: [] }));
			}
		}
		const id = new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomBytes(3).toString("hex");
		const dir = join(ctx.reviewsDir, id);
		mkdirSync(join(dir, "units"), { recursive: true });
		const record: ReviewRecord = {
			version: 1,
			id,
			createdAt: new Date().toISOString(),
			durationMs: Date.now() - started,
			repo: { toplevel: repo.toplevel, id: repo.id },
			target: { label: text_, description: describeTarget(resolved), resolved },
			files,
			comments: [],
			checks: checkResults,
			checksNote,
			routing: { decisions, units },
			workers: [],
			warnings: [...resolved.warnings],
			status: "complete",
		};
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
		void memory;
		return json({
			reviewId: id,
			dir,
			target: record.target.description,
			warnings: resolved.warnings,
			files: files.map((f) => ({ path: f.path, status: f.status, added: f.added, removed: f.removed, skipped: f.skipped, summary: f.summary ? f.summary.slice(0, 200) : undefined })),
			checks: checkResults.map((c) => ({ name: c.name, status: c.status, reason: c.reason, findings: c.findings.length })),
			checksNote,
			routing: decisions.map((d) => ({ file: d.file, selected: d.selected.map((s) => s.skill), candidates: d.candidates })),
			units: units.map((u) => ({ id: u.id, files: u.files, skills: u.skills, advertised: u.advertised })),
			skillsAvailable: catalog.size,
		});
	},
};

export const reviewListTool: ToolDef = {
	name: "review_list",
	description: "List past reviews of this repository, newest first.",
	inputSchema: { ...CWD_SCHEMA },
	async run(_args, ctx: SessionContext) {
		requireGodot(ctx);
		if (!ctx.reviewsDir || !existsSync(ctx.reviewsDir)) return json([]);
		const out = [];
		for (const id of readdirSync(ctx.reviewsDir).sort().reverse()) {
			const file = join(ctx.reviewsDir, id, "review.json");
			if (!existsSync(file)) continue;
			try {
				const r = JSON.parse(readFileSync(file, "utf8")) as ReviewRecord;
				out.push({ id: r.id, createdAt: r.createdAt, target: r.target.description, findings: r.comments.length, status: r.status });
			} catch {
				// a review being written
			}
		}
		return json(out);
	},
};

export const reviewOpenTool: ToolDef = {
	name: "review_open",
	description:
		"Open a review (the newest, or `id`) in the browser: brings up the local viewer server if it is down and returns its URL. The URL is stable across sessions — the token is kept in a file and a preferred port is used — so bookmarking it works.",
	inputSchema: cwdProps({ id: { type: "string" } }),
	async run(args, ctx: SessionContext) {
		requireGodot(ctx);
		if (!ctx.reviewsDir) return err("no reviews directory");
		if (!viewer) {
			viewer = new ViewerServer(ctx.reviewsDir, {
				tokenFile: join(agentDir(), "viewer-token"),
				preferredPort: ctx.config.viewer.port,
			});
		}
		viewer.setReviewsDir(ctx.reviewsDir);
		await viewer.start();
		const id = str(args, "id") || undefined;
		const url = viewer.url(id);
		if (ctx.config.viewer.open) openInBrowser(url, ctx.config.viewer.browserCommand);
		return json({ url, opened: ctx.config.viewer.open });
	},
};

const ID = /^[0-9A-Za-z-]+$/;

function reviewDir(ctx: SessionContext, reviewId: string): string {
	if (!ctx.reviewsDir) throw new Error("no reviews directory");
	if (!ID.test(reviewId)) throw new Error(`bad review id: ${reviewId}`);
	const dir = join(ctx.reviewsDir, reviewId);
	if (!existsSync(join(dir, "review.json"))) throw new Error(`no such review: ${reviewId}`);
	return dir;
}

function loadRecord(dir: string): ReviewRecord {
	return JSON.parse(readFileSync(join(dir, "review.json"), "utf8")) as ReviewRecord;
}

export const reviewCommentTool: ToolDef = {
	name: "review_comment",
	description:
		"Report one review finding for a unit of a review. The comment is anchored to the nearest changed line of the file (new-side line numbers; side \"old\" for removed lines). Call once per problem; finish the unit with review_done.",
	inputSchema: cwdProps({
		reviewId: { type: "string" },
		unitId: { type: "string" },
		file: { type: "string", description: "Repository-relative path of the file the finding is about." },
		side: { type: "string", enum: ["new", "old"] },
		line: { type: "integer", description: "Line number (null/absent for a file-level comment)." },
		endLine: { type: "integer" },
		severity: { type: "string", enum: ["critical", "important", "minor", "nit"] },
		discipline: { type: "string", description: "Skill name, \"project\" for AGENTS.md/DESIGN.md invariants, or \"general\"." },
		title: { type: "string" },
		body: { type: "string", description: "Why it is a problem in this code; cite file:line." },
		suggestion: { type: "string" },
	}),
	async run(args, ctx: SessionContext) {
		const { memory } = requireGodot(ctx);
		void memory;
		const dir = reviewDir(ctx, str(args, "reviewId"));
		const record = loadRecord(dir);
		const raw: RawComment = {
			file: str(args, "file"),
			line: num(args, "line") ?? null,
			end_line: num(args, "endLine"),
			side: str(args, "side") === "old" ? "old" : "new",
			severity: str(args, "severity", "minor"),
			discipline: str(args, "discipline", "general"),
			title: str(args, "title"),
			body: str(args, "body"),
			suggestion: str(args, "suggestion") || undefined,
			unitId: str(args, "unitId"),
		};
		if (!raw.file || !raw.title) return err("file and title are required");
		const comment = fromRaw(raw, record.files, "worker");
		appendFileSync(join(dir, "comments.jsonl"), JSON.stringify(comment) + "\n");
		return json(comment);
	},
};

export const reviewDoneTool: ToolDef = {
	name: "review_done",
	description: "Mark one unit of a review as finished, with a 2-4 sentence summary of the risk and main themes (or that nothing was found).",
	inputSchema: cwdProps({
		reviewId: { type: "string" },
		unitId: { type: "string" },
		summary: { type: "string" },
	}),
	async run(args, ctx: SessionContext) {
		requireGodot(ctx);
		const dir = reviewDir(ctx, str(args, "reviewId"));
		const record = loadRecord(dir);
		const unit = record.routing.units.find((u) => u.id === str(args, "unitId"));
		const summary: WorkerSummary = {
			unitId: str(args, "unitId"),
			files: unit?.files ?? [],
			skills: unit?.skills ?? [],
			summary: str(args, "summary"),
			comments: 0,
			usage: { input: 0, output: 0, cost: 0 },
		};
		appendFileSync(join(dir, "workers.jsonl"), JSON.stringify(summary) + "\n");
		return json({ done: summary.unitId });
	},
};

export const reviewFinalizeTool: ToolDef = {
	name: "review_finalize",
	description:
		"Finish a review: merge the workers' comments (comments.jsonl) with the check findings, dedupe, mark findings earlier reviews already raised, persist review.json + review.md, and record raised items in memory. Returns the summary.",
	inputSchema: cwdProps({
		reviewId: { type: "string" },
		summary: {
			type: "string",
			description:
				"Optional 2-3 sentence summary of what the change does and how (e.g. \"this change does X and Y by implementing Z\"). Do not restate file/finding counts — those are already in the report header. The key-findings paragraph is added automatically.",
		},
	}),
	async run(args, ctx: SessionContext) {
		const { memory } = requireGodot(ctx);
		const dir = reviewDir(ctx, str(args, "reviewId"));
		const record = loadRecord(dir);
		const workerComments: ReviewComment[] = [];
		const commentsFile = join(dir, "comments.jsonl");
		if (existsSync(commentsFile)) {
			for (const line of readFileSync(commentsFile, "utf8").split("\n")) {
				if (!line.trim()) continue;
				try {
					workerComments.push(JSON.parse(line) as ReviewComment);
				} catch {
					// partial line from an interrupted worker
				}
			}
		}
		const checkComments = commentsFromChecks(record.checks, record.files);
		const all = dedupe([...workerComments, ...checkComments]);
		const raised = memory.raised();
		for (const c of all) {
			const r = raised.get(c.fingerprint);
			if (r) c.alreadyRaised = { reviewId: r.firstReviewId, occurrences: r.occurrences };
		}
		const workers: WorkerSummary[] = [];
		const workersFile = join(dir, "workers.jsonl");
		if (existsSync(workersFile)) {
			for (const line of readFileSync(workersFile, "utf8").split("\n")) {
				if (!line.trim()) continue;
				try {
					const w = JSON.parse(line) as WorkerSummary;
					w.comments = workerComments.filter((c) => c.unitId === w.unitId).length;
					workers.push(w);
				} catch {
					// partial line
				}
			}
		}
		record.comments = all;
		record.workers = workers;
		record.status = "complete";
		const built = buildSummary(record);
		const given = str(args, "summary");
		if (given) built.changeset = given;
		record.summary = built;
		writeFileSync(join(dir, "review.json"), JSON.stringify(record, null, 1));
		writeFileSync(join(dir, "review.md"), renderMarkdown(record));
		memory.recordRaised(
			all.filter((c) => c.source === "worker" && c.file).map((c) => ({ fingerprint: c.fingerprint, file: c.file, discipline: c.discipline, title: c.title, severity: c.severity })),
			record.id,
		);
		return json({
			id: record.id,
			dir,
			report: join(dir, "review.md"),
			findings: all.length,
			bySeverity: countBySeverity(all),
			workers: workers.length,
			alreadyRaised: all.filter((c) => c.alreadyRaised).length,
		});
	},
};

export const docpassStartTool: ToolDef = {
	name: "docpass_start",
	description:
		"Start the review's documentation pass: writes the doc-pass marker that lets the gate allow small edits on DESIGN.md/AGENTS.md at the repo root for `minutes` (default 15), snapshots the current docs into the review directory, and returns the doc-pass message. Call docpass_finish when done.",
	inputSchema: cwdProps({ reviewId: { type: "string" }, minutes: { type: "integer", minimum: 1, maximum: 120 } }),
	async run(args, ctx: SessionContext) {
		const { repo } = requireGodot(ctx);
		const dir = reviewDir(ctx, str(args, "reviewId"));
		const record = loadRecord(dir);
		const minutes = num(args, "minutes") ?? 15;
		const until = new Date(Date.now() + minutes * 60_000).toISOString();
		const repoDir = repoDataDir(agentDir(), repo.id);
		mkdirSync(repoDir, { recursive: true });
		writeFileSync(join(repoDir, "docpass.json"), JSON.stringify({ until, reviewId: record.id }));
		mkdirSync(join(dir, "docs-before"), { recursive: true });
		for (const doc of ctx.config.docs) {
			const p = join(repo.toplevel, doc);
			if (existsSync(p)) writeFileSync(join(dir, "docs-before", doc), readFileSync(p, "utf8"));
		}
		return json({ active: true, until, message: docPassMessage({ targetLabel: record.target.description, files: record.files, comments: record.comments }, ctx.config.docs) });
	},
};

export const docpassFinishTool: ToolDef = {
	name: "docpass_finish",
	description:
		"Finish the documentation pass: clears the doc-pass marker and saves the git diff of DESIGN.md/AGENTS.md into the review record (review.json docPass). Call after the doc edits are done.",
	inputSchema: cwdProps({ reviewId: { type: "string" } }),
	async run(args, ctx: SessionContext) {
		const { repo } = requireGodot(ctx);
		const dir = reviewDir(ctx, str(args, "reviewId"));
		const record = loadRecord(dir);
		const repoDir = repoDataDir(agentDir(), repo.id);
		rmSync(join(repoDir, "docpass.json"), { force: true });
		const patches: { file: string; patch: string }[] = [];
		for (const doc of ctx.config.docs) {
			// tracked doc: plain diff; new/untracked doc: diff against the snapshot (or /dev/null)
			const r = await git(["diff", "--no-ext-diff", "--no-color", "--", doc], repo.toplevel);
			let patch = r.code === 0 ? r.stdout.trim() : "";
			const after = join(repo.toplevel, doc);
			if (!patch && existsSync(after)) {
				const before = join(dir, "docs-before", doc);
				const r2 = await git(["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-color", "--no-index", "--", existsSync(before) ? before : "/dev/null", after], repo.toplevel);
				if (r2.stdout.trim()) patch = r2.stdout;
			}
			if (patch) patches.push({ file: doc, patch });
		}
		record.docPass = { patches };
		writeFileSync(join(dir, "review.json"), JSON.stringify(record, null, 1));
		return json({ cleared: true, patches: patches.map((p) => ({ file: p.file, lines: p.patch.split("\n").length })) });
	},
};
