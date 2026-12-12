// The changeset-level summary shown at the top of review.md and the viewer: a few sentences
// about what was reviewed, plus the most important findings (critical/important only).
// Built deterministically at finalize time so every review gets one.
import { countBySeverity } from "./aggregate.ts";
import type { ReviewRecord } from "./record.ts";

export interface KeyFinding {
	id: string;
	title: string;
	file: string;
	line: number | null;
	severity: string;
}

export interface ReviewSummary {
	changeset: string;
	keyFindings: KeyFinding[];
}

export function buildSummary(r: ReviewRecord): ReviewSummary {
	const reviewed = r.files.filter((f) => !f.skipped);
	const added = reviewed.reduce((s, f) => s + (f.added ?? 0), 0);
	const removed = reviewed.reduce((s, f) => s + (f.removed ?? 0), 0);
	const counts = countBySeverity(r.comments);
	const sentences = [`Reviewed ${r.target.description}: ${reviewed.length} file(s) changed, +${added}/-${removed}.`];
	if (r.checks.length) {
		const by = (st: string) => r.checks.filter((c) => c.status === st).length;
		sentences.push(`Checks: ${by("passed")} passed, ${by("failed")} failed${r.checks.some((c) => c.status === "skipped") ? `, ${by("skipped")} skipped` : ""}.`);
	}
	sentences.push(`${r.comments.length} finding(s): ${counts.critical} critical, ${counts.important} important, ${counts.minor} minor, ${counts.nit} nit.`);
	const byFile = new Map<string, number>();
	for (const c of r.comments) byFile.set(c.file || "(project)", (byFile.get(c.file || "(project)") ?? 0) + 1);
	const top = [...byFile.entries()].sort((a, b) => b[1] - a[1])[0];
	if (top && r.comments.length) sentences.push(`Most findings are in \`${top[0]}\` (${top[1]}).`);
	const keyFindings = r.comments
		.filter((c) => c.severity === "critical" || c.severity === "important")
		.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "critical" ? -1 : 1))
		.slice(0, 5)
		.map((c) => ({ id: c.id, title: c.title || "(untitled)", file: c.file, line: c.line ?? null, severity: c.severity }));
	return { changeset: sentences.join(" "), keyFindings };
}
