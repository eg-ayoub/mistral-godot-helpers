// Memory tools: the model's long-term memory of one Godot repository, stored under PLUGIN_DATA.
// Mirrors the pi extension's memory_* tools; the /godot-helpers:memory skill drives these.
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { requireGodot, type SessionContext } from "../context.ts";
import { jaccard, notePathKey, type FactCategory, type FileNote, type Provenance } from "../core/memory/store.ts";
import { CWD_SCHEMA, type ToolDef, err, json, num, str, strArray, text } from "./util.ts";

function provenance(): Provenance {
	return { kind: "user", at: new Date().toISOString() };
}

function renderNote(n: FileNote, fresh: boolean): string {
	const sym = n.symbols;
	const symText = sym
		? [sym.className && `class ${sym.className}`, sym.extends && `extends ${sym.extends}`, sym.signals?.length && `signals: ${sym.signals.join(", ")}`].filter(Boolean).join("; ")
		: "";
	return [`### ${n.path}${fresh ? "" : " (STALE: the file changed since this note; recheck before relying on it)"}`, symText, n.summary, ...(n.pitfalls ?? []).map((p) => `- pitfall: ${p}`)]
		.filter(Boolean)
		.join("\n");
}

const CATEGORIES = ["architecture", "convention", "decision", "pitfall", "workflow", "other"] as const;

function cwdProps(extra: Record<string, unknown>): Record<string, unknown> {
	return { ...CWD_SCHEMA, properties: { ...CWD_SCHEMA.properties, ...extra } };
}

export const memoryTools: ToolDef[] = [
	{
		name: "memory_search",
		description:
			"Search what earlier sessions learned about this repository (per-file notes and project facts) before exploring code again. Notes marked STALE describe an older version of the file.",
		inputSchema: cwdProps({
			query: { type: "string", description: "What to look up (a file, a subsystem, a convention)." },
			limit: { type: "integer", minimum: 1, maximum: 20 },
		}),
		async run(args, ctx) {
			const { memory } = requireGodot(ctx);
			const hits = memory.search(str(args, "query"), num(args, "limit") ?? 8);
			if (hits.length === 0) return text("Nothing remembered matches.");
			const parts: string[] = [];
			const used: string[] = [];
			for (const h of hits) {
				if (h.note) {
					const fresh = (await memory.currentBlob(h.note.path)) === h.note.blobSha;
					parts.push(renderNote(h.note, fresh));
				} else if (h.fact) {
					parts.push(`- fact ${h.fact.id} (${h.fact.category}): ${h.fact.text}`);
					used.push(h.fact.id);
				}
			}
			memory.touchFacts(used);
			return text(parts.join("\n\n"));
		},
	},
	{
		name: "memory_get",
		description: "Get the remembered notes for specific files (repository-relative paths).",
		inputSchema: cwdProps({
			paths: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 20 },
		}),
		async run(args, ctx) {
			const { memory } = requireGodot(ctx);
			const paths = strArray(args, "paths") ?? [];
			const parts: string[] = [];
			for (const p of paths) {
				const r = await memory.noteWithFreshness(p.replace(/^\.\//, ""));
				parts.push(r ? renderNote(r.note, r.fresh) : `### ${p}\n(no note)`);
			}
			return text(parts.join("\n\n"));
		},
	},
	{
		name: "memory_list",
		description: "List what is remembered about this repository: facts, file notes, or raised review items.",
		inputSchema: cwdProps({
			kind: { type: "string", enum: ["facts", "notes", "raised", "stats"], description: "What to list (default: stats plus the first facts)." },
		}),
		async run(args, ctx) {
			const { memory } = requireGodot(ctx);
			const kind = str(args, "kind", "stats");
			const s = memory.stats();
			if (kind === "stats") {
				return json({ dir: memory.dir, ...s, recentFacts: memory.facts().filter((f) => f.status === "active").slice(0, 15).map((f) => `${f.id} (${f.category}, used ${f.hits}x): ${f.text}`) });
			}
			if (kind === "facts") {
				return json(memory.facts().map((f) => ({ id: f.id, category: f.category, status: f.status, hits: f.hits, text: f.text, files: f.files })));
			}
			if (kind === "notes") {
				const notes = [];
				for (const n of memory.allNotes()) {
					const fresh = (await memory.currentBlob(n.path)) === n.blobSha;
					notes.push({ path: n.path, fresh, summary: n.summary.slice(0, 200) });
				}
				return json(notes);
			}
			if (kind === "raised") {
				return json([...memory.raised().values()]);
			}
			return err(`unknown kind: ${kind}`);
		},
	},
	{
		name: "memory_note_file",
		description:
			"Remember what you learned about one file after reading it: its role, how it is used, and pitfalls. Later sessions read this instead of re-reading the file while the file is unchanged. Keep it factual and short.",
		inputSchema: cwdProps({
			path: { type: "string", description: "Repository-relative path" },
			summary: { type: "string", description: "Role of the file, key types/functions, how other code uses it (at most ~1500 characters)" },
			pitfalls: { type: "array", items: { type: "string" }, maxItems: 10 },
		}),
		async run(args, ctx) {
			const { repo, memory } = requireGodot(ctx);
			const path = str(args, "path").replace(/^\.\//, "");
			if (!path) return err("a path is required");
			if (!existsSync(join(repo.toplevel, path))) return err(`${path} does not exist in the repository`);
			await memory.putNote(path, str(args, "summary"), strArray(args, "pitfalls"), provenance(), ctx.config.memory.noteMaxChars);
			return text(`Noted ${path}.`);
		},
	},
	{
		name: "memory_add_fact",
		description:
			"Remember a durable fact about this project (an architectural rule, a convention, a decision and its reason, a pitfall). Not for transient details of the current task. One fact per call, one or two sentences.",
		inputSchema: cwdProps({
			text: { type: "string" },
			category: { type: "string", enum: [...CATEGORIES] },
			files: { type: "array", items: { type: "string" }, maxItems: 10 },
		}),
		async run(args, ctx) {
			const { memory } = requireGodot(ctx);
			const category = str(args, "category", "other") as FactCategory;
			const r = memory.addFact({ text: str(args, "text"), category, files: strArray(args, "files") }, provenance(), ctx.config.memory);
			const msg = r.outcome === "rejected" ? `Not remembered: ${r.reason}` : r.outcome === "merged" ? `Already known (${r.fact?.id}); merged.` : `Remembered as ${r.fact?.id}.`;
			return text(msg);
		},
	},
	{
		name: "memory_forget",
		description: "Forget (supersede) a remembered fact by id.",
		inputSchema: cwdProps({ id: { type: "string" } }),
		async run(args, ctx) {
			const { memory } = requireGodot(ctx);
			const id = str(args, "id");
			const facts = memory.facts();
			const f = facts.find((x) => x.id === id);
			if (!f) return err(`No fact ${id}.`);
			f.status = "superseded";
			memory.saveFacts(facts);
			return text(`Forgot ${id}.`);
		},
	},
	{
		name: "memory_consolidate",
		description:
			"Clean up memory: merge near-duplicate facts and drop notes of deleted files. Without apply=true it only reports what would change; the skill asks the user before applying.",
		inputSchema: cwdProps({ apply: { type: "boolean", description: "Actually apply the changes (the user confirmed)." } }),
		async run(args, ctx) {
			const { repo, memory } = requireGodot(ctx);
			const facts = memory.facts();
			const active = facts.filter((f) => f.status === "active");
			const merges: [string, string][] = [];
			for (let i = 0; i < active.length; i++) {
				for (let j = i + 1; j < active.length; j++) {
					const a = active[i];
					const b = active[j];
					if (a.status !== "active" || b.status !== "active") continue;
					if (jaccard(a.text, b.text) >= 0.6) merges.push([b.id, a.id]);
				}
			}
			const orphans = memory.allNotes().filter((n) => !existsSync(join(repo.toplevel, n.path)));
			const summary = { merges: merges.map(([dup, keep]) => ({ drop: dup, keep })), orphanNotes: orphans.map((n) => n.path) };
			if (merges.length === 0 && orphans.length === 0) return text("Memory is already tidy.");
			if (!args.apply) return json({ wouldChange: summary, apply: "call again with apply=true after the user confirms" });
			for (const [dup, keep] of merges) {
				const d = facts.find((f) => f.id === dup);
				const k = facts.find((f) => f.id === keep);
				if (!d || !k) continue;
				d.status = "superseded";
				d.supersededBy = keep;
				k.provenance.push(...d.provenance);
				k.hits += d.hits;
			}
			memory.saveFacts(facts);
			for (const n of orphans) rmSync(join(memory.dir, "notes", `${notePathKey(n.path)}.json`), { force: true });
			return text(`Consolidated: ${merges.length} near-duplicate fact(s) merged, ${orphans.length} note(s) of deleted files dropped.`);
		},
	},
];
